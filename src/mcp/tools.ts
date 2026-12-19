import { existsSync } from "node:fs";
import { relative, sep } from "node:path";
import { classifyAlgorithmPrompt, classifyPlaybookCard } from "../algorithm/algorithm-classifier";
import { isEnoent } from "../core/index";
import type { EvidenceKind, SubstrateId } from "../core/types";
import { loadSomaProfile } from "../home/index";
import { memoryNotePath, recallMemory, searchSomaMemory, WRITABLE_NOTE_TYPES } from "../memory/index";
import { getActiveVsa, getCriteria, getGoal, readVsa, verificationGateViolation } from "../vsa/index";
import { clip, McpToolError, pageList, readCursor, readLimit, readScopedTextPage, type ScopePredicate } from "./scope";
import { loadSkillFile, readSkillIndex, routeSkills } from "./skills";

/** The read-only default manifest (docs/mcp-server.md, Schema Budget). */
export const MCP_READ_TOOL_NAMES = [
  "soma_identity_context",
  "soma_skill_registry",
  "soma_skill_route",
  "soma_skill_load",
  "soma_vsa_active",
  "soma_vsa_check",
  "soma_algorithm_classify",
  "soma_memory_recall",
  "soma_memory_search",
  "soma_memory_read",
] as const;
export type McpReadToolName = (typeof MCP_READ_TOOL_NAMES)[number];

/** Mutating tools reserved behind the two-step confirmation protocol; this server writes nothing. */
export const MCP_DEFERRED_TOOL_NAMES = [
  "soma_memory_promote",
  "soma_vsa_scaffold",
  "soma_algorithm_new",
  "soma_algorithm_advance",
] as const;
export type McpDeferredToolName = (typeof MCP_DEFERRED_TOOL_NAMES)[number];

/** Pre-rename `isa` names (soma#329) answer as their `vsa` tool. */
export const MCP_TOOL_ALIASES: Readonly<Record<string, McpReadToolName | McpDeferredToolName>> = {
  soma_isa_active: "soma_vsa_active",
  soma_isa_check: "soma_vsa_check",
  soma_isa_scaffold: "soma_vsa_scaffold",
};

export interface McpToolContext {
  somaHome: string;
  substrate: SubstrateId;
}

type ToolArgs = Readonly<Record<string, unknown>>;

interface PropertySchema {
  type: "string" | "integer";
  description: string;
  enum?: readonly string[];
}

export interface McpToolDefinition {
  name: McpReadToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Readonly<Record<string, PropertySchema>>;
    required?: readonly string[];
    additionalProperties: false;
  };
  run: (context: McpToolContext, args: ToolArgs) => Promise<unknown>;
}

const MAX_TEXT_INPUT = 20_000;
const EVIDENCE_KIND_VALUES: readonly EvidenceKind[] = ["specified", "probed", "tested"];
const NOTE_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const MEMORY_DENIED_DIRS = new Set(["STATE", "SECURITY"]);

const limitProperty = (max: number): PropertySchema => ({ type: "integer", description: `Results per page, 1 to ${max}.` });
const cursorProperty: PropertySchema = { type: "string", description: "nextCursor from the previous page." };

function readString(args: ToolArgs, key: string, required: true): string;
function readString(args: ToolArgs, key: string, required: false): string | undefined;
function readString(args: ToolArgs, key: string, required: boolean): string | undefined {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.trim() === "") throw new McpToolError(`${key} must be a non-empty string.`);
  if (value.length > MAX_TEXT_INPUT) throw new McpToolError(`${key} is longer than ${MAX_TEXT_INPUT} characters.`);
  return value;
}

/** The leading items that fit one page, and how many of the first `limit` the byte budget left out. */
function boundedList<T>(items: readonly T[], limit = items.length): { items: T[]; omitted: number } {
  const page = pageList(items, 0, limit).items;
  return { items: page, omitted: Math.min(limit, items.length) - page.length };
}

function homeRelative(somaHome: string, path: string): string {
  return relative(somaHome, path).split(sep).join("/");
}

/**
 * Memory reads reach `memory/` (minus bookkeeping and security traces), `profile/` and `identity/`.
 * The exclusion ignores case: on a case-insensitive filesystem `memory/state` opens `memory/STATE`.
 */
const memoryReadScope: ScopePredicate = (segments) => {
  const [top, store] = segments;
  if (top === "profile" || top === "identity") return true;
  return top === "memory" && segments.length > 1 && !MEMORY_DENIED_DIRS.has(store.toUpperCase());
};

function noteFileForId(somaHome: string, id: string): string {
  if (!NOTE_ID.test(id)) throw new McpToolError("id must be a memory note id (lowercase kebab slug).");
  const path = WRITABLE_NOTE_TYPES.map((type) => memoryNotePath(somaHome, type, id)).find((candidate) => existsSync(candidate));
  if (path === undefined) throw new McpToolError(`No memory note with id ${id}.`);
  return homeRelative(somaHome, path);
}

async function readActiveVsa(context: McpToolContext) {
  const state = await getActiveVsa({ somaHome: context.somaHome });
  if (state?.activeSlug == null) return undefined;
  try {
    return { state, vsa: await readVsa(state.activeSlug, { somaHome: context.somaHome }) };
  } catch (error) {
    if (isEnoent(error)) throw new McpToolError(`The active VSA ${state.activeSlug} has no file.`, { cause: error });
    throw error;
  }
}

export const MCP_READ_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "soma_identity_context",
    description: "Bounded assistant and principal identity, mission and missions for the current substrate.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (context) => {
      const profile = await loadSomaProfile(context.somaHome, { onGoalWarning: () => undefined });
      return {
        substrate: context.substrate,
        assistant: { name: profile.assistant.name, displayName: profile.assistant.displayName },
        principal: { name: profile.principal.name, preferredName: profile.principal.preferredName },
        mission: clip(profile.purpose.mission ?? "", 600),
        missions: profile.purpose.missions.slice(0, 12).map((mission) => clip(mission, 300)),
      };
    },
  },
  {
    name: "soma_skill_registry",
    description: "List installed skills: id, name, summary and token estimate. Never returns skill bodies.",
    inputSchema: { type: "object", properties: { limit: limitProperty(100), cursor: cursorProperty }, additionalProperties: false },
    run: async (context, args) => {
      const start = readCursor(args.cursor);
      const limit = readLimit(args.limit, 40, 100);
      const skills = await readSkillIndex(context.somaHome);
      const page = pageList(skills, start, limit);
      return { total: skills.length, skills: page.items, nextCursor: page.nextCursor };
    },
  },
  {
    name: "soma_skill_route",
    description: "Rank installed skills for a task description by name and summary terms, without loading bodies.",
    inputSchema: {
      type: "object",
      properties: { task: { type: "string", description: "The task to route." }, limit: limitProperty(20) },
      required: ["task"],
      additionalProperties: false,
    },
    run: async (context, args) => {
      const task = readString(args, "task", true);
      const limit = readLimit(args.limit, 5, 20);
      const { items, omitted } = boundedList(routeSkills(await readSkillIndex(context.somaHome), task), limit);
      return { matches: items, omitted };
    },
  },
  {
    name: "soma_skill_load",
    description: "Load one page of a skill's SKILL.md or of a file inside that skill's directory.",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string", description: "Skill id or name from the registry." },
        file: { type: "string", description: "Path relative to the skill directory; defaults to SKILL.md." },
        cursor: cursorProperty,
      },
      required: ["skill"],
      additionalProperties: false,
    },
    run: (context, args) =>
      loadSkillFile(context.somaHome, readString(args, "skill", true), readString(args, "file", false), readCursor(args.cursor)),
  },
  {
    name: "soma_vsa_active",
    description: "Summarize the active VSA: task, phase, progress, goal and one page of criteria with their status.",
    inputSchema: { type: "object", properties: { limit: limitProperty(50), cursor: cursorProperty }, additionalProperties: false },
    run: async (context, args) => {
      const start = readCursor(args.cursor);
      const limit = readLimit(args.limit, 25, 50);
      const active = await readActiveVsa(context);
      if (active === undefined) return { active: false };
      const { frontmatter } = active.vsa;
      const criteria = getCriteria(active.vsa).map((criterion) => ({
        id: criterion.id,
        status: criterion.status,
        text: clip(criterion.text, 300),
        evidenceKind: criterion.evidenceKind,
      }));
      const page = pageList(criteria, start, limit);
      return {
        active: true,
        slug: active.vsa.slug,
        runId: active.state.runId,
        task: clip(frontmatter.task, 300),
        effort: frontmatter.effort,
        phase: frontmatter.phase,
        progress: frontmatter.progress,
        verified: frontmatter.verified,
        goal: clip(getGoal(active.vsa) ?? "", 800),
        criteria: page.items,
        nextCursor: page.nextCursor,
      };
    },
  },
  {
    name: "soma_vsa_check",
    description: "Check whether evidence would pass one active VSA criterion's verification gate. Records nothing.",
    inputSchema: {
      type: "object",
      properties: {
        criterionId: { type: "string", description: "Criterion id, for example C1." },
        evidence: { type: "string", description: "What was observed: command and output, file:line, probe result." },
        evidenceKind: { type: "string", description: "How the evidence was produced.", enum: EVIDENCE_KIND_VALUES },
      },
      required: ["criterionId", "evidence"],
      additionalProperties: false,
    },
    run: async (context, args) => {
      const criterionId = readString(args, "criterionId", true);
      const evidence = readString(args, "evidence", true);
      const kind = readString(args, "evidenceKind", false);
      const evidenceKind = EVIDENCE_KIND_VALUES.find((candidate) => candidate === kind);
      if (kind !== undefined && evidenceKind === undefined) {
        throw new McpToolError(`evidenceKind must be one of ${EVIDENCE_KIND_VALUES.join(", ")}.`);
      }
      const active = await readActiveVsa(context);
      if (active === undefined) throw new McpToolError("No VSA is active.");
      const criterion = getCriteria(active.vsa).find((candidate) => candidate.id === criterionId);
      if (criterion === undefined) return { slug: active.vsa.slug, criterionId: clip(criterionId, 40), found: false };
      const violation = verificationGateViolation("passed", evidence, evidenceKind);
      return {
        slug: active.vsa.slug,
        criterionId: criterion.id,
        found: true,
        currentStatus: criterion.status,
        wouldPass: violation === null,
        ...(violation === null ? {} : { reason: violation.reason, message: violation.message }),
      };
    },
  },
  {
    name: "soma_algorithm_classify",
    description: "Classify a prompt as MINIMAL, NATIVE or ALGORITHM with its effort tier and playbook card. Records nothing.",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string", description: "The prompt to classify." } },
      required: ["prompt"],
      additionalProperties: false,
    },
    run: (_context, args) => {
      const prompt = readString(args, "prompt", true);
      return Promise.resolve({ ...classifyAlgorithmPrompt(prompt), card: classifyPlaybookCard(prompt) });
    },
  },
  {
    name: "soma_memory_recall",
    description: "Recall durable memory notes for a query, each with its verification banner and a short excerpt.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "What to recall." }, limit: limitProperty(10) },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (context, args) => {
      const result = await recallMemory({
        somaHome: context.somaHome,
        query: readString(args, "query", true),
        limit: readLimit(args.limit, 3, 10),
        substrate: context.substrate,
      });
      const notes = result.matches.map((match) => ({
        id: match.id,
        type: match.type,
        path: homeRelative(context.somaHome, match.path),
        via: match.via,
        linkedFrom: match.linkedFrom,
        quarantined: match.quarantined,
        banner: clip(match.banner, 400),
        excerpt: clip(match.note.body.trim(), 500),
      }));
      const { items, omitted } = boundedList(notes);
      return { notes: items, omitted, unresolvedLinks: result.unresolvedLinks.length, unreadable: result.unreadable.length };
    },
  },
  {
    name: "soma_memory_search",
    description: "Search memory, profile and identity files for query terms; returns ranked line snippets with paths.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Terms to search for." }, limit: limitProperty(25) },
      required: ["query"],
      additionalProperties: false,
    },
    run: async (context, args) => {
      const result = await searchSomaMemory({
        somaHome: context.somaHome,
        query: readString(args, "query", true),
        limit: readLimit(args.limit, 8, 25),
        substrate: context.substrate,
      });
      const matches = result.matches.map((match) => ({
        path: homeRelative(context.somaHome, match.path),
        line: match.line,
        score: match.score,
        sourceClass: match.sourceClass,
        snippet: clip(match.snippet, 240),
      }));
      const { items, omitted } = boundedList(matches);
      return { matches: items, omitted };
    },
  },
  {
    name: "soma_memory_read",
    description: "Read one page of a memory note by id, or of a memory, profile or identity file by relative path.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Durable note id." },
        path: { type: "string", description: "Path relative to the Soma home, as search returns it." },
        cursor: cursorProperty,
      },
      additionalProperties: false,
    },
    run: async (context, args) => {
      const id = readString(args, "id", false);
      const requested = readString(args, "path", false);
      if ((id === undefined) === (requested === undefined)) throw new McpToolError("Give exactly one of id or path.");
      const relativePath = id === undefined ? (requested ?? "") : noteFileForId(context.somaHome, id);
      return { path: relativePath, ...(await readScopedTextPage(context.somaHome, relativePath, memoryReadScope, readCursor(args.cursor))) };
    },
  },
];
