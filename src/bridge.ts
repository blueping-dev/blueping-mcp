// A stdio bridge to Blueping's hosted MCP server: newline-delimited JSON-RPC on stdin and stdout, each message posted
// to https://blueping.dev/mcp over Streamable HTTP with the agent's API key. The tools, their descriptions and every
// rule are the hosted server's own, so a client that only starts local servers gets exactly what a remote client gets.
//
// This file has no import: packages/blueping-js (src/cli/mcp-bridge.ts, `blueping mcp`) and packages/blueping-mcp
// (src/bridge.ts, `blueping-mcp`) carry the same file, and a test in blueping-mcp keeps them equal. Change both.

export interface BridgeOptions {
  /** The hosted server's address, such as https://blueping.dev/mcp. */
  url: string;
  /** Sent as Authorization: Bearer, only to url. Empty: no Authorization header. */
  apiKey: string;
  /** stdin: newline-delimited JSON-RPC from the MCP client. */
  input: AsyncIterable<string | Uint8Array>;
  /** Writes one line to stdout. Nothing but JSON-RPC ever goes there. */
  write(line: string): void;
  /** Writes one line to stderr. */
  log(line: string): void;
  userAgent: string;
  fetch?: typeof fetch;
  /** How long one request may take, in milliseconds: the longest tool waits a minute on Blueping's side. */
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
type Id = string | number | null;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
// Room for wait_for_code and list_messages with wait, which hold the call up to 60 seconds on the server.
const DEFAULT_TIMEOUT_MS = 150_000;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isRequest = (message: Json) => typeof message.method === "string" && message.id !== undefined && message.id !== null;

/** Where the key may go: https, or plain http to this computer for a local server. */
export function bridgeUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${url} isn't a URL.`;
  }
  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return null;
  return `The key only goes over https:// (plain http to localhost for a local server), not to ${parsed.protocol}//${parsed.host}.`;
}

/** A header value in plain ASCII; anything else as =?base64?...?=, as the MCP spec writes Mcp-Name. */
function headerSafe(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `=?base64?${btoa(binary)}?=`;
}

/** Every JSON-RPC message of an event-stream body, in order. */
function eventMessages(body: string): unknown[] {
  const messages: unknown[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data.trim()) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // A comment or a keep-alive: nothing to pass on.
    }
  }
  return messages;
}

/** What a refusal over HTTP says, as a JSON-RPC error for the request it answers. */
function httpError(id: Id, status: number, body: unknown): Json {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const said = typeof error?.message === "string" ? error.message : "";
  const message =
    status === 401
      ? "Blueping refused the API key: it is wrong or was revoked. Set BLUEPING_API_KEY to a key from https://blueping.dev/dashboard, or run npx blueping login."
      : status === 429
        ? `Too many requests to Blueping right now.${said ? ` ${said}` : ""}`
        : said || `Blueping answered HTTP ${status}.`;
  return { jsonrpc: "2.0", id, error: { code: status === 401 ? -32001 : status === 429 ? -32002 : -32603, message, data: { http_status: status, ...(error ? { error } : {}) } } };
}

/**
 * Runs the bridge until stdin ends and every request still in flight is answered. Each request gets its own HTTP
 * call, so a long wait never holds up the others; notifications/cancelled stops the call it names.
 */
export async function runBridge(options: BridgeOptions): Promise<void> {
  const send = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const inFlight = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();
  let sessionId: string | undefined;
  // The version initialize settled on, which every later request names (MCP 2025-06-18 and after).
  let negotiated: string | undefined;
  // While initialize is on its way, what follows waits for it: a client that sends ahead still names the version.
  let initializing: Promise<void> | null = null;

  const emit = (message: unknown) => options.write(JSON.stringify(message));

  async function forward(payload: Json | Json[], requests: Json[]): Promise<void> {
    const first = Array.isArray(payload) ? undefined : payload;
    const headers: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "user-agent": options.userAgent,
    };
    // Without a key, tools/list still answers and everything else says where to get one.
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    if (sessionId) headers["mcp-session-id"] = sessionId;
    // The current revision says its version in _meta and in headers a gateway can route on; older ones say the
    // version initialize settled on.
    const meta = isRecord(first?.params) && isRecord(first.params._meta) ? first.params._meta : undefined;
    const metaVersion = typeof meta?.[META_VERSION] === "string" ? (meta[META_VERSION] as string) : undefined;
    if (metaVersion && first) {
      headers["mcp-protocol-version"] = metaVersion;
      headers["mcp-method"] = String(first.method);
      const params = isRecord(first.params) ? first.params : {};
      // The calls that name what they act on: a tool, a prompt, a resource, or an event (the events extension).
      const named = ["tools/call", "prompts/get", "events/poll", "events/subscribe", "events/unsubscribe"].includes(String(first.method));
      const name = first.method === "resources/read" ? params.uri : named ? params.name : undefined;
      if (typeof name === "string") headers["mcp-name"] = headerSafe(name);
    } else if (negotiated && first?.method !== "initialize") {
      headers["mcp-protocol-version"] = negotiated;
    }

    const controller = new AbortController();
    const keys = requests.map((request) => String(request.id));
    for (const key of keys) inFlight.set(key, controller);
    const timer = setTimeout(() => controller.abort(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
    const failAll = (make: (id: Id) => Json) => {
      for (const request of requests) emit(make(request.id as Id));
    };
    try {
      let response: Response;
      let text: string;
      try {
        response = await send(options.url, { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal });
        text = await response.text();
      } catch (cause) {
        // Cancelled by the client: it expects no answer.
        if (controller.signal.reason === "cancelled") return;
        const reason = controller.signal.aborted ? String((controller.signal.reason as Error)?.message ?? controller.signal.reason) : cause instanceof Error ? cause.message : String(cause);
        options.log(`Could not reach ${options.url}: ${reason}`);
        failAll((id) => ({ jsonrpc: "2.0", id, error: { code: -32603, message: `Could not reach Blueping: ${reason}. Try again.` } }));
        return;
      }
      const session = response.headers.get("mcp-session-id");
      if (session) sessionId = session;
      const type = response.headers.get("content-type") ?? "";
      const messages = type.includes("text/event-stream") ? eventMessages(text) : text.trim() ? [safeParse(text)] : [];
      if (!response.ok) {
        // A JSON-RPC error over a 400 or a 404 is the server's own answer: it goes to the client as it is.
        const rpc = messages.find((message) => isRecord(message) && message.jsonrpc === "2.0");
        if (rpc && requests.length) emit(rpc);
        else if (requests.length) failAll((id) => httpError(id, response.status, messages[0]));
        else options.log(`Blueping answered HTTP ${response.status} to a notification.`);
        if (response.status === 404 && sessionId) sessionId = undefined;
        return;
      }
      let answered = 0;
      for (const message of messages) {
        if (message === undefined) continue;
        if (isRecord(message) && isRecord(message.result) && typeof message.result.protocolVersion === "string" && first?.method === "initialize") {
          negotiated = message.result.protocolVersion;
        }
        emit(message);
        answered += Array.isArray(message) ? message.length : 1;
      }
      if (requests.length && !answered) failAll((id) => ({ jsonrpc: "2.0", id, error: { code: -32603, message: "Blueping took the request without answering it." } }));
    } finally {
      clearTimeout(timer);
      for (const key of keys) if (inFlight.get(key) === controller) inFlight.delete(key);
    }
  }

  function handleLine(line: string): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      emit({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: each line must be one JSON-RPC message." } });
      return;
    }
    const messages = Array.isArray(parsed) ? parsed.filter(isRecord) : isRecord(parsed) ? [parsed] : [];
    if (!messages.length) {
      emit({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request: expected a JSON-RPC 2.0 message." } });
      return;
    }
    // A cancellation stops the call it names here: the hosted server keeps no state to cancel.
    const rest = messages.filter((message) => {
      if (message.method !== "notifications/cancelled") return true;
      const target = isRecord(message.params) ? message.params.requestId : undefined;
      if (target !== undefined) inFlight.get(String(target))?.abort("cancelled");
      return false;
    });
    if (!rest.length) return;
    const payload = Array.isArray(parsed) ? rest : (rest[0] as Json);
    const go = () => forward(payload, rest.filter(isRequest));
    const task = (initializing ? initializing.then(go) : go()).catch((error) => options.log(`Bridge error: ${error instanceof Error ? error.message : String(error)}`));
    if (rest.some((message) => message.method === "initialize")) {
      const done = task.then(() => undefined);
      initializing = done;
      void done.finally(() => {
        if (initializing === done) initializing = null;
      });
    }
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }

  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of options.input) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      handleLine(buffer.slice(0, newline).replace(/\r$/, ""));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer.replace(/\r$/, ""));
  // stdin ended: answer what is still in flight, then stop.
  while (pending.size) await Promise.allSettled([...pending]);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
