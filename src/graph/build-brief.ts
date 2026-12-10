import { selectMarkdownSections } from "../core/index";
import { normalizeKind } from "./work-graph";

export const LIVE_PROBE = "Live probe";
const NEEDS_CLARIFICATION = "[NEEDS CLARIFICATION]";

/** Structural readiness only; callers decide whether to report or refuse work. */
export function buildBriefMissing(body = ""): string[] {
  const missing: string[] = [];
  if (!/^## Deliverable[\t ]*\r?$/m.test(body)) missing.push("## Deliverable");
  if (!/^## Acceptance criteria[\t ]*\r?$/m.test(body)) missing.push("## Acceptance criteria");
  if (body.includes(NEEDS_CLARIFICATION)) missing.push(NEEDS_CLARIFICATION);
  const criteria = selectMarkdownSections(body, ["Acceptance criteria"]).sections;
  if (!criteria.some((section) => /^Live probe:[\t ]*\S/m.test(section.markdown))) missing.push(LIVE_PROBE);
  return missing;
}

/**
 * What the verbs that file a node refuse on. Only a build node is a brief; the
 * clarification marker is refused for every kind. Live probe readiness is
 * reported by audit, not enforced at filing.
 */
export function filingBriefMissing(kind: unknown, body = ""): string[] {
  const build = normalizeKind(kind) === "build";
  return buildBriefMissing(body).filter((entry) => entry !== LIVE_PROBE && (build || entry === NEEDS_CLARIFICATION));
}
