// Standalone Antigravity tool-call normalizer (zero TypeScript/repo imports).
// Maps both observed Antigravity tool naming families and PascalCase argument
// keys onto Soma's canonical policy-guard and tool-nudge shapes.

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function firstString(...values) {
  let fallback;
  for (const value of values) {
    if (typeof value === "string") {
      if (value.length > 0) return value;
      if (fallback === undefined) fallback = value;
    }
  }
  return fallback ?? "";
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
  if (!isRecord(entry)) return { old_string: "", new_string: "" };
  return {
    old_string: firstString(entry.Target, entry.TargetContent, entry.old_string),
    new_string: firstString(entry.Replacement, entry.ReplacementContent, entry.new_string),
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

export function normalizeAntigravityToolCall(toolCall) {
  if (!isRecord(toolCall)) {
    throw new Error("hook payload is missing a toolCall object");
  }
  const rawName = firstString(toolCall.name, toolCall.toolName, toolCall.tool_name).trim();
  if (rawName.length === 0) {
    throw new Error("toolCall is missing a tool name");
  }
  const args = parseToolArgs(toolCall.arguments ?? toolCall.args ?? toolCall.input ?? toolCall.toolInput);

  switch (rawName) {
    case "run_command":
      return {
        toolName: "Bash",
        toolInput: {
          command: firstString(args.CommandLine, args.command),
        },
      };
    case "read_file":
    case "view_file":
      return {
        toolName: "Read",
        toolInput: {
          file_path: firstString(args.Path, args.AbsolutePath, args.TargetFile, args.file_path),
        },
      };
    case "write_file":
    case "write_to_file":
      return {
        toolName: "Write",
        toolInput: {
          file_path: firstString(args.Path, args.TargetFile, args.file_path),
          content: firstString(args.Content, args.CodeContent, args.content),
        },
      };
    case "edit_file":
    case "replace_file_content": {
      const chunks = Array.isArray(args.Edits)
        ? args.Edits
        : Array.isArray(args.ReplacementChunks)
          ? args.ReplacementChunks
          : undefined;
      if (chunks !== undefined) {
        return {
          toolName: "MultiEdit",
          toolInput: {
            file_path: firstString(args.Path, args.TargetFile, args.file_path),
            edits: chunks.map(normalizeEditChunk),
          },
        };
      }
      return {
        toolName: "Edit",
        toolInput: {
          file_path: firstString(args.Path, args.TargetFile, args.file_path),
          old_string: firstString(args.Target, args.TargetContent, args.old_string),
          new_string: firstString(args.Replacement, args.ReplacementContent, args.new_string),
        },
      };
    }
    case "multi_replace_file_content": {
      const chunks = Array.isArray(args.ReplacementChunks)
        ? args.ReplacementChunks
        : Array.isArray(args.edits)
          ? args.edits
          : [];
      return {
        toolName: "MultiEdit",
        toolInput: {
          file_path: firstString(args.TargetFile, args.Path, args.file_path),
          edits: chunks.map(normalizeEditChunk),
        },
      };
    }
    case "grep_search":
      return {
        toolName: "Grep",
        toolInput: {
          pattern: firstString(args.Query, args.pattern),
          path: firstString(args.SearchPath, args.path),
          glob: normalizeGlob(args.Includes ?? args.glob),
          output_mode: typeof args.output_mode === "string" && args.output_mode.length > 0 ? args.output_mode : "content",
        },
      };
    case "invoke_subagent":
      return {
        toolName: "Agent",
        toolInput: { ...args },
      };
    case "notebook_edit":
      return {
        toolName: "NotebookEdit",
        toolInput: {
          file_path: firstString(args.Path, args.NotebookPath, args.TargetFile, args.notebook_path, args.file_path),
          notebook_path: firstString(args.NotebookPath, args.Path, args.TargetFile, args.notebook_path, args.file_path),
          new_source: firstString(args.NewSource, args.new_source, args.Content, args.content),
        },
      };
    default:
      return {
        toolName: rawName,
        toolInput: { ...args },
      };
  }
}
