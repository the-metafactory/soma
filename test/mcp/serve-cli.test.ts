import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { parseMcpArgs } from "../../src/cli/mcp";
import { createFixtureHome, type FixtureHome } from "./fixture";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");

let home: FixtureHome;

beforeEach(async () => {
  home = await createFixtureHome();
});

afterEach(async () => {
  await home.cleanup();
});

function line(id: number, method: string, params: unknown = {}): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
}

test("soma mcp serve answers newline-delimited JSON-RPC over stdio and stops at end of input", async () => {
  const child = Bun.spawn(["bun", CLI, "mcp", "serve", "--soma-home", home.somaHome, "--substrate", "claude-code"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await child.stdin.write(
    line(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }) +
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n` +
      line(2, "tools/list") +
      line(3, "tools/call", { name: "soma_identity_context", arguments: {} }),
  );
  await child.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  const replies = stdout.split("\n").filter((entry) => entry.trim() !== "").map((entry) => JSON.parse(entry));
  expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3]);
  expect(replies[1].result.tools.length).toBe(10);
  expect(JSON.parse(replies[2].result.content[0].text)).toMatchObject({ substrate: "claude-code", assistant: { name: "fixture-assistant" } });
});

test("soma mcp serve refuses a missing Soma home and unknown flags", async () => {
  const child = Bun.spawn(["bun", CLI, "mcp", "serve", "--soma-home", join(home.root, "absent")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(exitCode).toBe(1);
  expect(stderr).toContain("Soma home not found");
  expect(() => parseMcpArgs(["mcp", "serve", "--verbose"])).toThrow("Unknown option: --verbose");
  expect(() => parseMcpArgs(["mcp", "serve", "--substrate", "nope"])).toThrow("--substrate must be one of");
  expect(parseMcpArgs(["mcp", "serve"])).toEqual({ command: "mcp", action: "serve", substrate: "custom" });
});
