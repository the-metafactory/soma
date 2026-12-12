import { isDeepStrictEqual } from "node:util";
import { readSync } from "node:fs";
import { parseDocument } from "yaml";
import { z } from "zod";
import { digest, editableProject, hash, loadProjects, maxBytes, parseProjects, type Receipt, receiptRevision, requestId, resolveProjects } from "./project-catalog";

const request = z.union([
  z.strictObject({ version: z.literal(1), op: z.literal("read") }),
  z.strictObject({
    version: z.literal(1), requestId, upgradeFrom: z.literal(1).optional(), expectedRevision: digest, confirmed: z.literal(true), project: editableProject,
  }),
]);
type Request = z.infer<typeof request>;
type Write = Exclude<Request, { op: "read" }>;
type Snapshot = Awaited<ReturnType<typeof loadProjects>>;

function stateDigest({ identity, goals }: Snapshot, exists: boolean, projects: Snapshot["projects"]) {
  return hash([identity, exists, projects, [...goals].sort()]);
}

function snapshotRevision(state: Snapshot) {
  const current = stateDigest(state, state.text !== null, state.projects);
  const latest = state.receipts.at(-1);
  return latest?.stateHash === current ? latest.revision : hash([current, latest?.revision]);
}

function readRequest() {
  const bytes = Buffer.alloc(256 * 1024 + 1);
  let size = 0;
  while (size < bytes.length) {
    const count = readSync(0, bytes, size, bytes.length - size, null);
    if (count === 0) break;
    size += count;
  }
  if (size === bytes.length) throw new Error("Oversized request");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  const payload: unknown = JSON.parse(text);
  const doc = parseDocument(text, { logLevel: "error", prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw new Error("Ambiguous JSON");
  return request.parse(payload);
}

function response(status: "missing" | "ready" | "replayed" | "applied", revision: string, projects: Snapshot["resolved"], event?: Receipt, requiresUpgrade?: 1) {
  const receipt = event && {
    requestId: event.requestId, projectId: event.projectId, previousRevision: event.previousRevision,
    revision: event.revision, appliedAt: event.appliedAt,
  };
  const output = JSON.stringify({ version: 1, status, revision, projects, receipt, requiresUpgrade });
  if (Buffer.byteLength(output) >= maxBytes) throw new Error("Oversized project snapshot");
  return output;
}

function prepare(state: Snapshot, change: Write, requestHash: string) {
  const { doc, goals } = state;
  const projects = [...state.projects];
  const existing = projects.findIndex(row => row.id === change.project.id);
  const index = existing < 0 ? projects.length : existing;
  projects[index] = change.project;
  const resolved = resolveProjects(projects, goals);
  const event = {
    requestId: change.requestId, previousRevision: change.expectedRevision, projectId: change.project.id,
    requestHash, appliedAt: new Date().toISOString(), stateHash: stateDigest(state, true, projects), revision: "",
  };
  const receipts = [...state.receipts, event];
  event.revision = receiptRevision(event, state.receipts.at(-1));
  doc.set("version", 2);
  doc.set("receiptHead", event.revision);
  doc.setIn(["projects", index], doc.createNode(change.project));
  if (doc.has("receipts")) doc.addIn(["receipts"], doc.createNode(event));
  else doc.set("receipts", doc.createNode([event]));
  const text = doc.toString({ lineWidth: 0 });
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Oversized project file");
  const check = parseProjects(text);
  if (!isDeepStrictEqual([check.projects, check.receipts], [projects, receipts])) throw new Error("Project serialization changed data");
  return { text, output: response("applied", event.revision, resolved, event) };
}

const failure = (status: "invalid" | "conflict" | "unavailable") => JSON.stringify({ version: 1, status });

export async function editProjects(home: string) {
  if (!["linux", "darwin"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) return failure("unavailable");
  let input: Request;
  try {
    input = readRequest();
  } catch (error) {
    if (error instanceof Error) return failure("invalid");
    throw error;
  }
  try {
    const { withCatalogProfile } = await import("./catalog-directory");
    const state = await withCatalogProfile(home, loadProjects);
    const current = snapshotRevision(state);
    const requiresUpgrade = state.text !== null && state.version === 1 ? 1 : undefined;
    if ("op" in input) return response(state.text === null ? "missing" : "ready", current, state.resolved, undefined, requiresUpgrade);
    const requestHash = hash(input);
    const previous = state.receipts.find(entry => entry.requestId === input.requestId);
    if (previous) {
      return previous.requestHash === requestHash ? response("replayed", current, state.resolved, previous) : failure("conflict");
    }
    if (input.expectedRevision !== current) return failure("conflict");
    if (input.upgradeFrom !== requiresUpgrade) return failure("invalid");
    let prepared;
    try {
      prepared = prepare(state, input, requestHash);
    } catch (error) {
      if (error instanceof Error) return failure("invalid");
      throw error;
    }
    const { publishProjects } = await import("./project-store");
    return await publishProjects(home, state, prepared.text) ? prepared.output : failure("conflict");
  } catch (error) {
    if (error instanceof Error) return failure("unavailable");
    throw error;
  }
}
