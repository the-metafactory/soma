import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { z } from "zod";
import type { CatalogDirectory } from "./catalog-directory";
import { catalogGoals, readCatalog } from "./goal-catalog";

export const maxBytes = 1024 * 1024;
const unavailable = JSON.stringify({ version: 1, coverage: { projects: "unavailable" }, projects: [] });
const projectId = z.string().regex(/^P[A-Za-z0-9_-]{1,127}$/);
const goalId = z.string().regex(/^G\d{1,127}$/);
const sortedIds = (id: z.ZodString) => z.array(id).max(1024)
  .refine(ids => new Set(ids).size === ids.length).transform(ids => ids.sort());
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const requestId = z.uuid().transform(id => id.toLowerCase());
const receipt = z.strictObject({
  requestId, projectId, previousRevision: digest, revision: digest, appliedAt: z.iso.datetime(), requestHash: digest, stateHash: digest,
});
export type Receipt = z.infer<typeof receipt>;

export function hash(input: unknown) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function receiptRevision(event: Omit<Receipt, "revision">, previous?: Receipt) {
  return hash([previous?.revision, event.stateHash, event.requestHash, event.requestId,
    event.projectId, event.previousRevision, event.appliedAt]);
}

const weight = z.number().positive();
export const editableProject = z.strictObject({
  id: projectId,
  title: z.string().regex(/^[^\r\n]+$/).trim().min(1).max(512),
  lifecycle: z.enum(["draft", "active", "paused", "completed", "archived"]),
  parent: projectId.nullable(),
  contributesTo: sortedIds(projectId),
  addGoals: sortedIds(goalId),
  excludeGoals: sortedIds(goalId),
  mode: z.enum(["activity", "equal", "weighted"]).optional(),
  directWeight: weight.optional(),
  weights: z.record(projectId, weight).transform(map => Object.fromEntries(Object.keys(map).sort().map(id => [id, map[id]]))).optional(),
});
const storedProject = editableProject.extend({
  parent: editableProject.shape.parent.default(null),
  contributesTo: editableProject.shape.contributesTo.default([]),
  addGoals: editableProject.shape.addGoals.default([]),
  excludeGoals: editableProject.shape.excludeGoals.default([]),
});
export const projectDocumentV1 = z.strictObject({
  version: z.literal(1),
  projects: z.array(storedProject.omit({ mode: true, directWeight: true, weights: true })).max(1024),
});
const document = z.discriminatedUnion("version", [
  projectDocumentV1,
  z.strictObject({
    version: z.literal(2),
    receiptHead: digest,
    projects: z.array(storedProject).max(1024),
    receipts: z.array(receipt).min(1).max(2048).refine(entries => new Set(entries.map(r => r.requestId)).size === entries.length),
  }),
]);

type Project = z.infer<typeof editableProject>;

export function resolveProjects(projects: Project[], goals: Set<string>) {
  const projectIds = new Set(projects.map(row => row.id));
  if (projectIds.size !== projects.length) throw new Error("Duplicate project");

  interface Dependency { row: Project; pending: number }
  const dependents = new Map<string, Dependency[]>();
  const ready: Project[] = [];
  for (const row of projects) {
    const targets = row.parent ? [...row.contributesTo, row.parent] : row.contributesTo;
    const allowedWeights = new Set(targets);
    if (row.weights && Object.keys(row.weights).some(id => !allowedWeights.has(id))) throw new Error("Unknown weight target");
    if (row.parent && row.contributesTo.includes(row.parent)) throw new Error("Duplicate parent");
    const additions = new Set(row.addGoals);
    if (row.addGoals.some(id => !goals.has(id)) ||
        row.excludeGoals.some(id => !goals.has(id) || additions.has(id))) {
      throw new Error("Invalid goal override");
    }
    const child = { row, pending: targets.length };
    for (const target of targets) {
      if (!projectIds.has(target)) throw new Error("Missing project");
      const list = dependents.get(target) ?? [];
      list.push(child);
      dependents.set(target, list);
    }
    if (!targets.length) ready.push(row);
  }
  const effective = new Map<string, string[]>();
  const resolved = [];
  let remainingGoalBytes = maxBytes;
  for (const row of ready) {
    const inherited = new Set(row.parent ? effective.get(row.parent) : []);
    for (const id of row.excludeGoals) inherited.delete(id);
    for (const id of row.addGoals) inherited.add(id);
    const ids = [...inherited].sort();
    remainingGoalBytes -= Buffer.byteLength(JSON.stringify(ids));
    if (remainingGoalBytes <= 0) throw new Error("Oversized goal expansion");
    effective.set(row.id, ids);
    resolved.push({ ...row, effectiveGoals: ids });
    for (const child of dependents.get(row.id) ?? []) {
      child.pending -= 1;
      if (child.pending === 0) ready.push(child.row);
    }
  }
  if (effective.size !== projects.length) throw new Error("Cyclic contributions");
  return resolved.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function parseProjects(text: string) {
  const doc = parseDocument(text, { logLevel: "error", prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw new Error("Invalid project file");
  const data = document.parse(doc.toJS({ maxAliasCount: 0 }));
  const receipts: Receipt[] = data.version === 2 ? data.receipts : [];
  if (data.version === 2 && data.receiptHead !== receipts.at(-1)?.revision) throw new Error("Missing receipt tail");
  for (const [index, event] of receipts.entries()) {
    if (receiptRevision(event, receipts[index - 1]) !== event.revision) throw new Error("Invalid receipt history");
  }
  return { doc, version: data.version, projects: data.projects, receipts };
}

function projectText(profile: CatalogDirectory) {
  const names = profile.names().filter(name => name.toLowerCase() === "projects.yaml");
  if (names.length && (names.length !== 1 || names[0] !== "projects.yaml")) throw new Error("Ambiguous project file");
  return names.length ? profile.read("projects.yaml") : null;
}

export async function projectSource(profile: CatalogDirectory, text = projectText(profile)) {
  const { records } = await profile.child("goals", catalogGoals);
  const goals = new Set(records.map(row => row.id));
  return { identity: profile.identity(), text, goals };
}

export async function loadProjects(profile: CatalogDirectory, text = projectText(profile)) {
  const parsed = parseProjects(text ?? "version: 1\nprojects: []\n");
  const source = await projectSource(profile, text);
  const resolved = resolveProjects(parsed.projects, source.goals);
  return { ...parsed, ...source, resolved };
}

async function readProjects(profile: CatalogDirectory) {
  const text = projectText(profile);
  if (text === null) return unavailable;
  const { resolved } = await loadProjects(profile, text);
  const output = JSON.stringify({ version: 1, coverage: { projects: "ready" }, projects: resolved });
  if (Buffer.byteLength(output) >= maxBytes) throw new Error("Oversized project catalog");
  return output;
}

export function projectCatalog(home: string) {
  return readCatalog(home, readProjects, unavailable);
}
