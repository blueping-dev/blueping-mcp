// Runs the built command the way an MCP client does, as a child process over stdio, with the official MCP SDK's
// client on one side and a stand-in for https://blueping.dev/mcp on the other.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = new URL("../", import.meta.url);
const entry = fileURLToPath(new URL("dist/index.js", root));
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { version: string; name: string; mcpName: string; dependencies?: Record<string, string> };
const KEY = "bp_live_bridge0123456789abcdefghijkl";

interface Seen {
  headers: IncomingHttpHeaders;
  body: { method?: string; id?: unknown; params?: { name?: string; protocolVersion?: string } } | undefined;
}

/** A stand-in for the hosted server: stateless JSON answers, 202 for notifications, 401 without the key. */
async function hosted() {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ headers: req.headers, body });
    const reply = (status: number, value?: unknown) => {
      res.writeHead(status, value === undefined ? {} : { "content-type": "application/json" });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    if (req.url !== "/mcp" || req.method !== "POST") return reply(404, { error: { code: "not_found" } });
    if (req.headers.authorization !== `Bearer ${KEY}` && body?.method !== "tools/list") return reply(401, { error: { code: "unauthorized", message: "Connect with OAuth, or send your Blueping API key." } });
    if (body?.id === undefined) return reply(202);
    if (body.method === "initialize") return reply(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "blueping", version: "1.0.0" }, instructions: "Blueping gives the user's agent its own email inboxes." } });
    if (body.method === "tools/list") return reply(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "create_inbox", description: "Make an inbox.", inputSchema: { type: "object", properties: {} } }, { name: "wait_for_code", description: "Wait for a code.", inputSchema: { type: "object", properties: {} } }] } });
    if (body.method === "tools/call") return reply(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `called ${body.params?.name}` }], isError: false } });
    return reply(200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found." } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** The built command as a child process, without blocking this one: the stand-in server answers from here. */
function runChild(env: Record<string, string | undefined>, input: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], { env: { PATH: process.env.PATH, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

const sandboxes: string[] = [];
after(() => sandboxes.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const emptyHome = () => {
  const dir = mkdtempSync(join(tmpdir(), "blueping-mcp-"));
  sandboxes.push(dir);
  return dir;
};

test("an MCP client lists and calls the hosted tools through the bridge, with the key on every request", async () => {
  const api = await hosted();
  const home = emptyHome();
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env: { BLUEPING_API_KEY: KEY, BLUEPING_BASE_URL: api.url, HOME: home, XDG_CONFIG_HOME: join(home, "config") }, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const client = new Client({ name: "bridge-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions() ?? "", /email inboxes/, "the hosted server's instructions reach the client");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["create_inbox", "wait_for_code"]);
    const called = await client.callTool({ name: "wait_for_code", arguments: { inbox_id: "inb_1" } });
    assert.deepEqual(called.content, [{ type: "text", text: "called wait_for_code" }]);
  } finally {
    await client.close();
    await api.close();
  }
  const posts = api.seen.filter((request) => request.body);
  assert.ok(posts.every((request) => request.headers.authorization === `Bearer ${KEY}`));
  const version = posts[0]?.body?.params?.protocolVersion;
  assert.ok(version, "the client said its version at initialize");
  assert.ok(posts.slice(1).every((request) => request.headers["mcp-protocol-version"] === version), "later requests name the version initialize settled on");
  assert.match(posts[0]?.headers["user-agent"] ?? "", new RegExp(`^blueping-mcp/${pkg.version.replace(/\./g, "\\.")}$`));
  assert.ok(!stderr.includes(KEY), "the API key never reaches the logs");
});

test("without a key it says so on stderr, still lists the tools, and ends when the client closes stdin", async () => {
  const api = await hosted();
  const home = emptyHome();
  try {
    const run = await runChild(
      { HOME: home, XDG_CONFIG_HOME: join(home, "config"), BLUEPING_BASE_URL: api.url },
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`,
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /BLUEPING_API_KEY is not set and no key is saved/);
    const answers = run.stdout.trim().split("\n").map((line) => JSON.parse(line) as { id: number; result?: { tools: unknown[] }; error?: { code: number; message: string } });
    assert.equal(answers.find((answer) => answer.id === 1)?.result?.tools.length, 2);
    const refused = answers.find((answer) => answer.id === 2);
    assert.equal(refused?.error?.code, -32001);
    assert.match(refused?.error?.message ?? "", /BLUEPING_API_KEY/);
  } finally {
    await api.close();
  }
});

test("uses the key npx blueping login saved, with its server, when BLUEPING_API_KEY is unset", async () => {
  const api = await hosted();
  const home = emptyHome();
  mkdirSync(join(home, "config", "blueping"), { recursive: true });
  writeFileSync(join(home, "config", "blueping", "config.json"), JSON.stringify({ api_key: KEY, base_url: api.url }), { mode: 0o600 });
  try {
    const run = await runChild({ HOME: home, XDG_CONFIG_HOME: join(home, "config") }, `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_inbox", arguments: {} } })}\n`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).result.content[0].text, "called create_inbox");
  } finally {
    await api.close();
  }
});

test("a request of the current revision names its tool or its event in Mcp-Name, events/poll included", async () => {
  const api = await hosted();
  const home = emptyHome();
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } } };
  try {
    const run = await runChild(
      { HOME: home, XDG_CONFIG_HOME: join(home, "config"), BLUEPING_API_KEY: KEY, BLUEPING_BASE_URL: api.url },
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/poll", params: { name: "email.received", cursor: null, _meta: meta } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_inbox", arguments: {}, _meta: meta } })}\n`,
    );
    assert.equal(run.status, 0, run.stderr);
    const poll = api.seen.find((item) => item.body?.method === "events/poll");
    assert.equal(poll?.headers["mcp-name"], "email.received");
    assert.equal(poll?.headers["mcp-method"], "events/poll");
    assert.equal(api.seen.find((item) => item.body?.method === "tools/call")?.headers["mcp-name"], "create_inbox");
  } finally {
    await api.close();
  }
});

test("never sends the key over plain http to another computer", () => {
  const run = spawnSync(process.execPath, [entry], { input: "", env: { PATH: process.env.PATH, BLUEPING_API_KEY: KEY, BLUEPING_BASE_URL: "http://api.example.com" }, encoding: "utf8", timeout: 10_000 });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "", "stdout is reserved for the protocol");
  assert.match(run.stderr, /only goes over https:\/\//);
});

test("--help gives the Claude Code line, and --version the package's", () => {
  const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /claude mcp add --scope user --env BLUEPING_API_KEY=\$BLUEPING_API_KEY --transport stdio blueping -- npx -y blueping-mcp/);
  assert.doesNotMatch(help.stdout, /iMessage|SMS|RCS|keyword|phone|Slack|Telegram/i);
  assert.equal(spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8" }).stdout.trim(), pkg.version);
});

test("the package has no runtime dependency, and agrees with the registry's server.json", () => {
  assert.equal(pkg.dependencies, undefined, "the bridge needs nothing but Node");
  const registry = new URL("../../server.json", root);
  if (!existsSync(registry)) return;
  const server = JSON.parse(readFileSync(registry, "utf8")) as { name: string; version: string };
  assert.equal(pkg.mcpName, server.name);
  assert.equal(pkg.version, server.version);
});

test("the bridge is the same file as the blueping CLI's (blueping mcp)", () => {
  const twin = new URL("../../blueping-js/src/cli/mcp-bridge.ts", root);
  if (!existsSync(twin)) return;
  assert.equal(readFileSync(new URL("src/bridge.ts", root), "utf8"), readFileSync(twin, "utf8"), "change packages/blueping-js/src/cli/mcp-bridge.ts and this file together");
});
