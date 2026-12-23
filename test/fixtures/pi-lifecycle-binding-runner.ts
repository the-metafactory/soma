// Run generated extensions in a separate process so host-package mocks never
// leak into the rest of the test suite. Lifecycle subprocesses remain real.
// Usage: <extension path> <JSON array of FakePiCall>. The last stdout line is a
// JSON array with one return value per call. test/fixtures/fake-pi.ts drives it.
import { mock } from "bun:test";
import type { FakePiCall } from "./fake-pi";

void mock.module("@mariozechner/pi-ai", () => ({ StringEnum: () => ({}) }));
void mock.module("@sinclair/typebox", () => ({
  Type: {
    Object: () => ({}),
    Optional: () => ({}),
    String: () => ({}),
    Number: () => ({}),
  },
}));

type Handler = (event: unknown, context: unknown) => unknown;
interface Tool {
  name: string;
  execute: (toolCallId: string, params: unknown) => unknown;
}

const handlers = new Map<string, Handler>();
const tools = new Map<string, Tool>();
const extension = await import(process.argv[2]);
extension.default({
  on: (event: string, handler: Handler) => handlers.set(event, handler),
  registerTool: (tool: Tool) => tools.set(tool.name, tool),
  registerCommand: () => undefined,
});

const results: unknown[] = [];
for (const call of JSON.parse(process.argv[3]) as FakePiCall[]) {
  if ("event" in call) {
    const handler = handlers.get(call.event);
    if (!handler) throw new Error(`Extension did not register ${call.event}`);
    results.push((await handler(call.payload ?? {}, {})) ?? null);
  } else {
    const tool = tools.get(call.tool);
    if (!tool) throw new Error(`Extension did not register the tool ${call.tool}`);
    results.push((await tool.execute("fake-pi-call", call.params)) ?? null);
  }
}
console.log(JSON.stringify(results));
// Bun keeps the execFile callback alive until the recorder child finishes.
