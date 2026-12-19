import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { SOMA_VERSION } from "../core/index";
import { MCP_RESPONSE_BYTE_BUDGET, McpToolError } from "./scope";
import {
  MCP_DEFERRED_TOOL_NAMES,
  MCP_READ_TOOLS,
  MCP_TOOL_ALIASES,
  type McpDeferredToolName,
  type McpToolContext,
  type McpToolDefinition,
} from "./tools";

/** Newest first; an unknown requested version gets the newest. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** A request line longer than this is refused before it is parsed. */
export const MCP_REQUEST_BYTE_LIMIT = 262_144;

const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  notInitialized: -32002,
} as const;

/**
 * One stdio client connection. The server is bound at start to one Soma home,
 * whose owner is the principal, and to one substrate; it answers tool calls
 * only after this session's `initialize`.
 */
export interface McpSession extends McpToolContext {
  initialized: boolean;
}

type JsonRpcId = string | number;
type Reply = { result: unknown } | { error: { code: number; message: string } };

const toolsByName = new Map<string, McpToolDefinition>(MCP_READ_TOOLS.map((tool) => [tool.name, tool]));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeferredTool(name: string): name is McpDeferredToolName {
  return MCP_DEFERRED_TOOL_NAMES.some((candidate) => candidate === name);
}

function failure(code: number, message: string): Reply {
  return { error: { code, message } };
}

function textResult(payload: unknown, isError = false): Reply {
  return { result: { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }], isError } };
}

export function createMcpSession(context: McpToolContext): McpSession {
  return { ...context, initialized: false };
}

/** The `tools/list` manifest: read tools only, without their handlers. */
export function mcpToolManifest(): { name: string; description: string; inputSchema: McpToolDefinition["inputSchema"] }[] {
  return MCP_READ_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

function unknownArgument(tool: McpToolDefinition, args: Record<string, unknown>): string | undefined {
  return Object.keys(args).find((key) => !Object.hasOwn(tool.inputSchema.properties, key));
}

async function callTool(session: McpSession, params: Record<string, unknown>): Promise<Reply> {
  const requested = params.name;
  if (typeof requested !== "string") return failure(JSON_RPC_ERRORS.invalidParams, "tools/call needs a tool name.");
  const name = Object.hasOwn(MCP_TOOL_ALIASES, requested) ? MCP_TOOL_ALIASES[requested] : requested;
  const args = params.arguments ?? {};
  if (!isRecord(args)) return failure(JSON_RPC_ERRORS.invalidParams, "tools/call arguments must be an object.");
  if (isDeferredTool(name)) {
    return textResult({
      status: "requires_confirmation",
      tool: name,
      confirmation: "unavailable",
      message: "Writes through MCP need the two-step confirmation protocol, which this server does not implement. Nothing was written.",
    });
  }
  const tool = toolsByName.get(name);
  if (tool === undefined) return failure(JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${name.slice(0, 80)}`);
  const extra = unknownArgument(tool, args);
  if (extra !== undefined) return textResult(`Unknown argument for ${tool.name}: ${extra.slice(0, 80)}`, true);

  let payload: unknown;
  try {
    payload = await tool.run(session, args);
  } catch (error) {
    if (error instanceof McpToolError) return textResult(error.message, true);
    const code = isRecord(error) && typeof error.code === "string" ? ` (${error.code})` : "";
    return textResult(`${tool.name} failed${code}.`, true);
  }
  const reply = textResult(payload);
  if (Buffer.byteLength(JSON.stringify(reply)) > MCP_RESPONSE_BYTE_BUDGET) {
    return textResult(`${tool.name} result exceeds the ${MCP_RESPONSE_BYTE_BUDGET}-byte budget; narrow the selector or lower the limit.`, true);
  }
  return reply;
}

async function dispatch(session: McpSession, method: string, params: Record<string, unknown>): Promise<Reply> {
  if (method === "initialize") {
    session.initialized = true;
    const requested = params.protocolVersion;
    return {
      result: {
        protocolVersion: MCP_PROTOCOL_VERSIONS.find((version) => version === requested) ?? MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "soma", version: SOMA_VERSION },
        instructions: "Read-only Soma access. Start with soma_skill_registry or soma_memory_recall; load bodies only on demand.",
      },
    };
  }
  if (method === "ping") return { result: {} };
  if (!session.initialized) return failure(JSON_RPC_ERRORS.notInitialized, "Server not initialized.");
  if (method === "tools/list") return { result: { tools: mcpToolManifest() } };
  if (method === "tools/call") return callTool(session, params);
  return failure(JSON_RPC_ERRORS.methodNotFound, `Method not found: ${method.slice(0, 80)}`);
}

function encode(id: JsonRpcId | null, reply: Reply): string {
  return JSON.stringify({ jsonrpc: "2.0", id, ...reply });
}

/** Answer one newline-delimited JSON-RPC message; `undefined` for a notification or a client response. */
export async function handleMcpLine(session: McpSession, line: string): Promise<string | undefined> {
  if (Buffer.byteLength(line) > MCP_REQUEST_BYTE_LIMIT) return encode(null, failure(JSON_RPC_ERRORS.invalidRequest, "Request too large."));
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return encode(null, failure(JSON_RPC_ERRORS.parse, "Parse error."));
    throw error;
  }
  if (!isRecord(message)) return encode(null, failure(JSON_RPC_ERRORS.invalidRequest, "Invalid Request."));
  const { id, method, params = {} } = message;
  const validId = typeof id === "string" || typeof id === "number" ? id : null;
  if (method === undefined && ("result" in message || "error" in message)) return undefined;
  if (message.jsonrpc !== "2.0" || typeof method !== "string" || !isRecord(params) || (id !== undefined && validId === null)) {
    return encode(validId, failure(JSON_RPC_ERRORS.invalidRequest, "Invalid Request."));
  }
  if (id === undefined) return undefined;
  return encode(validId, await dispatch(session, method, params));
}

/**
 * Split `input` at newlines. A line past the request limit yields `undefined`
 * and is dropped through its newline as it streams, so it is never buffered whole.
 */
export async function* boundedLines(input: AsyncIterable<Buffer | string>): AsyncGenerator<string | undefined> {
  let pending: Buffer[] = [];
  let size = 0;
  let oversized = false;
  for await (const chunk of input) {
    let rest = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (let newline = rest.indexOf(10); newline !== -1; newline = rest.indexOf(10)) {
      const part = rest.subarray(0, newline);
      rest = rest.subarray(newline + 1);
      yield oversized || size + part.length > MCP_REQUEST_BYTE_LIMIT ? undefined : Buffer.concat([...pending, part]).toString("utf8");
      pending = [];
      size = 0;
      oversized = false;
    }
    if (oversized) continue;
    if (size + rest.length > MCP_REQUEST_BYTE_LIMIT) {
      oversized = true;
      pending = [];
      size = 0;
    } else {
      pending.push(rest);
      size += rest.length;
    }
  }
  if (oversized) yield undefined;
  else if (size > 0) yield Buffer.concat(pending).toString("utf8");
}

/** Serve one client over newline-delimited JSON-RPC until `input` ends. Logs nothing. */
export async function serveMcp(options: McpToolContext & { input: Readable; output: Writable }): Promise<void> {
  const session = createMcpSession({ somaHome: options.somaHome, substrate: options.substrate });
  for await (const line of boundedLines(options.input as AsyncIterable<Buffer | string>)) {
    if (line?.trim() === "") continue;
    const reply = line === undefined ? encode(null, failure(JSON_RPC_ERRORS.invalidRequest, "Request too large.")) : await handleMcpLine(session, line);
    if (reply !== undefined && !options.output.write(`${reply}\n`)) await once(options.output, "drain");
  }
}
