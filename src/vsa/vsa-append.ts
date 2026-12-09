import { getCriteria } from "./vsa-accessors";
import type { VerificationStateArtifact } from "./types";
import type { VsaUpdateSection } from "./vsa";

export const VSA_APPEND_KINDS = ["decision", "changelog", "verification"] as const;
export type VsaAppendKind = (typeof VSA_APPEND_KINDS)[number];

/** The fields each entry kind needs, in the order the rendered entry shows them. */
export const VSA_APPEND_FIELDS = {
  decision: ["text"],
  changelog: ["conjectured", "refuted-by", "learned", "criterion-now"],
  verification: ["criterion", "probe", "evidence"],
} as const satisfies Record<VsaAppendKind, readonly string[]>;

export type VsaAppendField = (typeof VSA_APPEND_FIELDS)[VsaAppendKind][number];

const SECTION_FOR_KIND: Record<VsaAppendKind, VsaUpdateSection> = {
  decision: "decisions",
  changelog: "changelog",
  verification: "verification",
};

export interface VsaAppendEntry {
  section: VsaUpdateSection;
  text: string;
}

export function isVsaAppendKind(value: string): value is VsaAppendKind {
  return (VSA_APPEND_KINDS as readonly string[]).includes(value);
}

/**
 * Validates one append entry against the VSA it goes into and renders its log
 * text. A changelog entry needs all four conjecture, refutation, learning and
 * criterion fields; a verification entry must name a criterion the VSA has.
 * Throws an error that names every missing or invalid field.
 */
export function buildVsaAppendEntry(
  isa: VerificationStateArtifact,
  kind: VsaAppendKind,
  fields: Partial<Record<VsaAppendField, string>>,
): VsaAppendEntry {
  const required: readonly VsaAppendField[] = VSA_APPEND_FIELDS[kind];
  const values = required.map((name) => (fields[name] ?? "").trim());
  const missing = required.filter((_, index) => values[index].length === 0);
  if (missing.length > 0) {
    throw new Error(`Invalid ${kind} entry: missing ${missing.map((name) => `--${name}`).join(", ")}.`);
  }
  const multiline = required.filter((_, index) => values[index].includes("\n"));
  if (multiline.length > 0) {
    throw new Error(`Invalid ${kind} entry: ${multiline.map((name) => `--${name}`).join(", ")} must be a single line.`);
  }
  return { section: SECTION_FOR_KIND[kind], text: renderEntryText(isa, kind, values) };
}

function renderEntryText(isa: VerificationStateArtifact, kind: VsaAppendKind, values: readonly string[]): string {
  switch (kind) {
    case "decision":
      return values[0];
    case "changelog": {
      const [conjectured, refutedBy, learned, criterionNow] = values;
      return `conjectured: ${conjectured} | refuted by: ${refutedBy} | learned: ${learned} | criterion now: ${criterionNow}`;
    }
    case "verification": {
      const [criterion, probe, evidence] = values;
      if (!getCriteria(isa).some((item) => item.id === criterion)) {
        throw new Error(`Invalid verification entry: criterion ${criterion} is not in ${isa.slug}.`);
      }
      return `${criterion} (${probe}): ${evidence}`;
    }
  }
}
