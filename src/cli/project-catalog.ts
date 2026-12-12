import { parseDocument } from "yaml";
import { z } from "zod";
import type { CatalogDirectory } from "./catalog-directory";
import { catalogGoals, readCatalog } from "./goal-catalog";

const maxBytes = 1024 * 1024;
const unavailable = JSON.stringify({ version: 1, coverage: { projects: "unavailable" }, projects: [] });
const projectId = z.string().regex(/^P[A-Za-z0-9_-]{1,127}$/);
const goalId = z.string().regex(/^G\d{1,127}$/);
const sortedIds = (id: z.ZodString) => z.array(id).max(1024)
  .refine(ids => new Set(ids).size === ids.length).default([]).transform(ids => ids.sort());
const document = z.strictObject({
  version: z.literal(1),
  projects: z.array(z.strictObject({
    id: projectId,
    title: z.string().regex(/^[^\r\n]+$/).trim().min(1).max(512),
    lifecycle: z.enum(["draft", "active", "paused", "completed", "archived"]),
    parent: projectId.nullable().default(null),
    contributesTo: sortedIds(projectId),
    addGoals: sortedIds(goalId),
    excludeGoals: sortedIds(goalId),
  })).max(1024),
});

type Project = z.infer<typeof document>["projects"][number];

function resolveProjects(projects: Project[], goals: Set<string>) {
  const projectIds = new Set(projects.map(row => row.id));
  if (projectIds.size !== projects.length) throw new Error("Duplicate project");

  interface Dependency { row: Project; pending: number }
  const dependents = new Map<string, Dependency[]>();
  const ready: Project[] = [];
  for (const row of projects) {
    const targets = row.parent ? [...row.contributesTo, row.parent] : row.contributesTo;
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

async function readProjects(profile: CatalogDirectory) {
  const names = profile.names().filter(name => name.toLowerCase() === "projects.yaml");
  if (names.length !== 1 || names[0] !== "projects.yaml") throw new Error("Missing or ambiguous project file");
  const doc = parseDocument(profile.read("projects.yaml"), { logLevel: "error", prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw new Error("Invalid project file");
  const { projects } = document.parse(doc.toJS({ maxAliasCount: 0 }));
  const { records } = await profile.child("goals", catalogGoals);
  const resolved = resolveProjects(projects, new Set(records.map(row => row.id)));
  const output = JSON.stringify({ version: 1, coverage: { projects: "ready" }, projects: resolved });
  if (Buffer.byteLength(output) >= maxBytes) throw new Error("Oversized project catalog");
  return output;
}

export function projectCatalog(home: string) {
  return readCatalog(home, readProjects, unavailable);
}
