import { parseDocument } from "yaml";
import { splitGoalFile, validateGoalRecords } from "../goal-records";
import { purposeMissions } from "../home/index";
import type { CatalogDirectory } from "./catalog-directory";

const maxRecords = 1024;
const unavailable = JSON.stringify({
  version: 1, coverage: { missions: "unavailable", goals: "unavailable" }, records: [], links: [],
});

function missions(profile: CatalogDirectory) {
  const names = profile.names();
  if (names.some(name => /^(purpose|telos)\.md$/i.test(name) && name !== name.toLowerCase())) {
    throw new Error("Ambiguous profile name");
  }
  const text = profile.read(names.includes("purpose.md") ? "purpose.md" : "telos.md");
  const seen = new Set<string>();
  const rows = [];
  for (const line of purposeMissions(text, true)) {
    const match = /^(M\d{1,127})[:\s–—-]+([^:\s–—-].*)$/.exec(line);
    const id = match?.[1];
    const title = match?.[2]?.trim();
    if (!id || !title || title.includes("\r") || seen.has(id) || rows.length >= maxRecords) throw new Error("Invalid mission");
    seen.add(id);
    rows.push({ id, title, lifecycle: "unknown", kind: "mission", source: "soma" });
  }
  return rows;
}

export async function catalogGoals(directory: CatalogDirectory) {
  const files = directory.names().filter(name => /^G\d+\.md$/.test(name)).sort();
  if (files.length > maxRecords) throw new Error("Too many goals");
  let remainingSupports = 16384;
  const reads = files.map(file => {
    const content = directory.read(file);
    const parts = splitGoalFile(content);
    if (!parts || parts.frontmatter.length > 16384) throw new Error("Invalid goal");
    // Reject duplicate keys and aliases before the native parser can collapse
    // ambiguous fields or expand references. Never print parser diagnostics.
    const doc = parseDocument(parts.frontmatter, { logLevel: "silent", prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) throw new Error("Ambiguous goal");
    const fields: unknown = doc.toJS({ maxAliasCount: 0 });
    if (fields && typeof fields === "object" && "supports" in fields && Array.isArray(fields.supports)) {
      remainingSupports -= fields.supports.length;
      if (remainingSupports < 0) throw new Error("Too many supports");
    }
    return { file, content };
  });
  const { goals } = await validateGoalRecords(reads, []);
  if (goals.length !== files.length) throw new Error("Incomplete goal collection");
  const goalRows = goals.map(({ id, wording, status, supports }) => {
    if (id.length > 128 || /[\r\n]/.test(wording) || supports.some(code => !/^M\d{1,127}$/.test(code))) {
      throw new Error("Invalid goal fields");
    }
    return { row: { id, title: wording, lifecycle: status, kind: "goal", source: "soma" }, supports };
  });
  const records = goalRows.map(record => record.row);
  // Charge every potential link before resolving it so mission availability
  // cannot change goal coverage.
  const links = goalRows.flatMap(({ row, supports }) =>
    [...new Set(supports)].map(to => ({ from: row.id, to })));
  if (!fits({ records, links })) throw new Error("Oversized goal collection");
  return { records, links };
}

// Reserve half the response per collection so one oversized source never
// hides the other. The remaining bytes cover the envelope and final newline.
function fits(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value)) <= 512 * 1024 - 128;
}

async function project(directory: CatalogDirectory) {
  const [mission, goal] = await Promise.allSettled([
    Promise.resolve().then(() => missions(directory)),
    directory.child("goals", catalogGoals),
  ]);
  const rows = mission.status === "fulfilled" && fits(mission.value) ? mission.value : undefined;
  const known = new Set(rows?.map(row => row.id));
  return JSON.stringify({
    version: 1,
    coverage: { missions: rows ? "ready" : "unavailable", goals: goal.status === "fulfilled" ? "ready" : "unavailable" },
    records: [...(rows ?? []), ...(goal.status === "fulfilled" ? goal.value.records : [])],
    links: goal.status === "fulfilled" ? goal.value.links.filter(({ to }) => known.has(to)) : [],
  });
}

export async function readCatalog(
  home: string,
  read: (profile: CatalogDirectory) => Promise<string>,
  unavailable: string,
  platform = process.platform,
  arch = process.arch,
) {
  if ((platform !== "darwin" && platform !== "linux") || (arch !== "arm64" && arch !== "x64")) return unavailable;
  const { withCatalogProfile } = await import("./catalog-directory");
  const [profile] = await Promise.allSettled([withCatalogProfile(home, read)]);
  return profile.status === "fulfilled" ? profile.value : unavailable;
}

export function goalCatalog(home: string, platform = process.platform, arch = process.arch) {
  return readCatalog(home, project, unavailable, platform, arch);
}
