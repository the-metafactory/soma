// Standalone Antigravity tool-call normalizer (zero TypeScript/repo imports).
// Maps both observed Antigravity tool naming families and PascalCase argument
// keys onto Soma's canonical policy-guard and tool-nudge shapes.

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const PATH_KEYS = ["Path", "AbsolutePath", "TargetFile", "NotebookPath", "target_file", "file_path", "notebook_path"];
const COMMAND_KEYS = ["CommandLine", "command"];
const CONTENT_KEYS = ["Content", "CodeContent", "content"];
const OLD_TEXT_KEYS = ["Target", "TargetContent", "old_string"];
const NEW_TEXT_KEYS = ["Replacement", "ReplacementContent", "new_string"];
const CHUNK_KEYS = ["Edits", "ReplacementChunks", "edits"];

function presentKeys(record, keys) {
  return keys.filter((key) => record[key] !== undefined && record[key] !== null);
}

// The guard inspects one value per field, while Antigravity picks the key it
// executes. Aliases that disagree would let a decoy be inspected in place of
// the real value, so they throw, and PreToolUse turns a throw into a deny.
function optionalString(record, keys) {
  const present = presentKeys(record, keys);
  for (const key of present) {
    if (typeof record[key] !== "string") throw new Error(`toolCall argument ${key} must be a string`);
  }
  const values = new Set(present.map((key) => record[key]));
  if (values.size > 1) throw new Error(`toolCall arguments ${present.join(", ")} conflict`);
  return present.length === 0 ? "" : record[present[0]];
}

function requiredString(record, keys) {
  const value = optionalString(record, keys);
  if (value.trim().length === 0) throw new Error(`toolCall is missing a value for ${keys.join(" or ")}`);
  return value;
}

function optionalChunks(args) {
  const present = presentKeys(args, CHUNK_KEYS);
  if (present.length === 0) return undefined;
  if (present.length > 1) throw new Error(`toolCall arguments ${present.join(", ")} conflict`);
  const chunks = args[present[0]];
  if (!Array.isArray(chunks)) throw new Error(`toolCall argument ${present[0]} must be an array`);
  return chunks.map(normalizeEditChunk);
}

function parseToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs === "string") {
    if (rawArgs.trim().length === 0) return {};
    const parsed = JSON.parse(rawArgs);
    if (!isRecord(parsed)) {
      throw new Error("toolCall arguments JSON must decode to an object");
    }
    return parsed;
  }
  if (isRecord(rawArgs)) return rawArgs;
  throw new Error("toolCall arguments must be an object or JSON string");
}

function normalizeEditChunk(entry) {
  if (!isRecord(entry)) throw new Error("toolCall edit must be an object");
  return {
    old_string: optionalString(entry, OLD_TEXT_KEYS),
    new_string: optionalString(entry, NEW_TEXT_KEYS),
  };
}

function normalizeGlob(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.filter((item) => typeof item === "string" && item.length > 0);
    if (parts.length === 1) return parts[0];
    if (parts.length > 1) return parts.join(",");
  }
  return "";
}

/** The text `sed_file` can add: its expressions and the blocks that `r` appends. */
function sedText(args) {
  const { expressions, file_content: blocks = {} } = args;
  if (!Array.isArray(expressions)) throw new Error("toolCall argument expressions must be an array");
  if (!isRecord(blocks)) throw new Error("toolCall argument file_content must be an object");
  const texts = [...expressions, ...Object.values(blocks)];
  if (!texts.every((text) => typeof text === "string")) throw new Error("toolCall sed text must be strings");
  return texts.join("\n");
}

export function normalizeAntigravityToolCall(toolCall) {
  if (!isRecord(toolCall)) {
    throw new Error("hook payload is missing a toolCall object");
  }
  const rawName = optionalString(toolCall, ["name", "toolName", "tool_name"]).trim();
  if (rawName.length === 0) {
    throw new Error("toolCall is missing a tool name");
  }
  const args = parseToolArgs(toolCall.arguments ?? toolCall.args ?? toolCall.input ?? toolCall.toolInput);

  switch (rawName) {
    case "run_command":
      return {
        toolName: "Bash",
        toolInput: {
          command: requiredString(args, COMMAND_KEYS),
        },
      };
    case "read_file":
    case "view_file":
      return {
        toolName: "Read",
        toolInput: {
          file_path: requiredString(args, PATH_KEYS),
        },
      };
    case "write_file":
    case "write_to_file":
      return {
        toolName: "Write",
        toolInput: {
          file_path: requiredString(args, PATH_KEYS),
          content: optionalString(args, CONTENT_KEYS),
        },
      };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const filePath = requiredString(args, PATH_KEYS);
      const edits = optionalChunks(args);
      const edit = normalizeEditChunk(args);
      if (edits !== undefined) {
        if (edit.old_string !== "" || edit.new_string !== "") {
          throw new Error("toolCall carries both an edit list and a single edit");
        }
        return { toolName: "MultiEdit", toolInput: { file_path: filePath, edits } };
      }
      return { toolName: "Edit", toolInput: { file_path: filePath, ...edit } };
    }
    case "sed_file":
      return {
        toolName: "Edit",
        toolInput: { file_path: requiredString(args, PATH_KEYS), old_string: "", new_string: sedText(args) },
      };
    case "grep_search":
      if (presentKeys(args, ["Includes", "glob"]).length > 1) {
        throw new Error("toolCall arguments Includes, glob conflict");
      }
      return {
        toolName: "Grep",
        toolInput: {
          pattern: optionalString(args, ["Query", "pattern"]),
          path: optionalString(args, ["SearchPath", "path"]),
          glob: normalizeGlob(args.Includes ?? args.glob),
          output_mode: typeof args.output_mode === "string" && args.output_mode.length > 0 ? args.output_mode : "content",
        },
      };
    case "invoke_subagent":
      return {
        toolName: "Agent",
        toolInput: { ...args },
      };
    case "notebook_edit": {
      const notebookPath = requiredString(args, PATH_KEYS);
      return {
        toolName: "NotebookEdit",
        toolInput: {
          file_path: notebookPath,
          notebook_path: notebookPath,
          new_source: optionalString(args, ["NewSource", "new_source", ...CONTENT_KEYS]),
        },
      };
    }
    default:
      return {
        toolName: rawName,
        toolInput: { ...args },
      };
  }
}
