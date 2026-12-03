#!/usr/bin/env node
// The `blueping-mcp` command: Blueping's hosted MCP server, https://blueping.dev/mcp, over stdio, for MCP clients
// that start local servers. Every tool and rule is the hosted server's own: this process only carries the messages.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bridgeUrlProblem, runBridge } from "./bridge.ts";
import { VERSION } from "./version.ts";

const HELP = `blueping-mcp ${VERSION}

Email inboxes for AI agents, over MCP. This command carries Blueping's hosted
MCP server, https://blueping.dev/mcp, over stdin and stdout, for MCP clients
that start local servers: the agent creates inboxes, reads mail, waits for
verification codes, sends and replies. You add it to a client's configuration
instead of running it in a terminal.

Environment:
  BLUEPING_API_KEY   Your API key (bp_live_...). Without it, the key saved by
                     npx blueping login or npx blueping signup is used.
  BLUEPING_BASE_URL  Optional. The API address, https://blueping.dev by default.

Claude Code, hosted (nothing to install, signs in through the browser):
  claude mcp add --transport http blueping https://blueping.dev/mcp
  claude mcp login blueping

Claude Code, this package:
  claude mcp add --scope user --env BLUEPING_API_KEY=$BLUEPING_API_KEY --transport stdio blueping -- npx -y blueping-mcp

Every client: https://blueping.dev/agents
`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

// stdout carries the protocol, so logs go to stderr. Arguments are not echoed: someone may have pasted their key there.
const log = (line: string) => process.stderr.write(`[blueping-mcp] ${line}\n`);
if (args.length > 0) log("Ignoring command line arguments. Configure the server with environment variables.");

/** The key and server `npx blueping login` saved: $XDG_CONFIG_HOME/blueping/config.json or ~/.config/blueping/config.json. */
function savedLogin(): { apiKey?: string; baseUrl?: string } {
  const home = process.env.XDG_CONFIG_HOME?.trim() || join(process.env.HOME?.trim() || homedir(), ".config");
  try {
    const saved = JSON.parse(readFileSync(join(home, "blueping", "config.json"), "utf8")) as { api_key?: unknown; base_url?: unknown };
    return {
      ...(typeof saved.api_key === "string" && saved.api_key.trim() ? { apiKey: saved.api_key.trim() } : {}),
      ...(typeof saved.base_url === "string" && saved.base_url ? { baseUrl: saved.base_url } : {}),
    };
  } catch {
    return {};
  }
}

// BLUEPING_API_KEY first; a saved key only goes to the server it was saved with.
const fromEnv = process.env.BLUEPING_API_KEY?.trim();
const saved = fromEnv ? {} : savedLogin();
const apiKey = fromEnv || saved.apiKey || "";
const baseUrl = (process.env.BLUEPING_BASE_URL?.trim() || saved.baseUrl || "https://blueping.dev").replace(/\/+$/, "");
const url = `${baseUrl}/mcp`;
const problem = bridgeUrlProblem(url);
if (problem) {
  log(problem);
  process.exit(1);
}
if (!apiKey) log("BLUEPING_API_KEY is not set and no key is saved: tools/list answers, every other call says how to get a key (https://blueping.dev/signup).");
if (process.stdin.isTTY) log("This is an MCP server: it waits for an MCP client on stdin. Run blueping-mcp --help to see how to add it to one.");

const shutdown = () => process.exit(0);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// The client closed its end: nothing more can reach it.
process.stdout.on("error", shutdown);

await runBridge({
  url,
  apiKey,
  input: process.stdin,
  write: (line) => process.stdout.write(`${line}\n`),
  log,
  userAgent: `blueping-mcp/${VERSION}`,
});
