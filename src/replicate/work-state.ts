/**
 * Three-way key merge for the session-keyed work-state files (DD-5, DD-6).
 * `work.json` keys its records under `sessions`; `session-names.json` is one
 * flat map. A key changed on one side takes that side; a key changed on both
 * sides to different values is a conflict, never last-writer-wins, unless the
 * principal resolved the file for one side.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = Record<string, Json>;

export interface KeyedMergeResult {
  merged?: string;
  conflictingKeys: string[];
}

export type KeyedMergePreference = "local" | "remote";

const CONFLICT_KEY_LIMIT = 20;

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonical(value: Json | undefined): string | undefined {
  if (value === undefined) return undefined;
  return JSON.stringify(value, (_key, inner: Json) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => compareKeys(a, b)))
      : inner);
}

function parseObject(raw: string | undefined, label: string): JsonObject {
  if (raw === undefined || raw.trim() === "") return {};
  const value = JSON.parse(raw) as Json;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is not a JSON object`);
  return value;
}

function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
}

interface MergeContext {
  conflicts: string[];
  prefer?: KeyedMergePreference;
}

function mergeMaps(base: JsonObject, local: JsonObject, remote: JsonObject, prefix: string, context: MergeContext): JsonObject {
  const merged: JsonObject = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)]);
  for (const key of [...keys].sort(compareKeys)) {
    const value = (side: JsonObject): Json | undefined => (Object.hasOwn(side, key) ? side[key] : undefined);
    const [b, l, r] = [canonical(value(base)), canonical(value(local)), canonical(value(remote))];
    let pick: JsonObject;
    if (l === r || r === b) pick = local;
    else if (l === b) pick = remote;
    else if (context.prefer === "remote") pick = remote;
    else {
      if (context.prefer === undefined) context.conflicts.push(`${prefix}${key}`);
      pick = local;
    }
    const chosen = value(pick);
    if (chosen !== undefined) merged[key] = chosen;
  }
  return merged;
}

/** Merges one work-state file; `undefined` content means the side does not have the file. */
export function mergeKeyedWorkState(
  path: string,
  sides: { base?: string; local?: string; remote?: string },
  prefer?: KeyedMergePreference,
): KeyedMergeResult {
  const b = parseObject(sides.base, `base ${path}`);
  const l = parseObject(sides.local, `local ${path}`);
  const r = parseObject(sides.remote, `remote ${path}`);
  const context: MergeContext = { conflicts: [], prefer };
  let merged: JsonObject;
  if (path.endsWith("/work.json")) {
    // An absent registry is empty; a present one that is not an object is
    // corrupt, and reading it as empty would delete every local session.
    const sessions = (value: JsonObject, label: string): JsonObject => {
      if (!Object.hasOwn(value, "sessions")) return {};
      const inner = value.sessions;
      if (!isObject(inner)) throw new Error(`${label} ${path}: sessions is not a JSON object`);
      return inner;
    };
    const rest = (value: JsonObject): JsonObject => Object.fromEntries(Object.entries(value).filter(([key]) => key !== "sessions"));
    merged = {
      ...mergeMaps(rest(b), rest(l), rest(r), "", context),
      sessions: mergeMaps(sessions(b, "base"), sessions(l, "local"), sessions(r, "remote"), "sessions.", context),
    };
  } else {
    merged = mergeMaps(b, l, r, "", context);
  }
  if (context.conflicts.length > 0) return { conflictingKeys: context.conflicts.slice(0, CONFLICT_KEY_LIMIT) };
  return { merged: `${JSON.stringify(merged, null, 2)}\n`, conflictingKeys: [] };
}
