import { ALGORITHM_CLASSIFIER_CONTRACT } from "../../../algorithm/algorithm-classifier";

/**
 * Renders the Soma prompt classifier as standalone source for projection into a
 * generated substrate extension (soma#475).
 *
 * Why this exists: classifyAlgorithmPrompt is pure and synchronous — no I/O, no
 * async. Shelling out to `soma algorithm classify` to run a regex match cost
 * 1-3s of bun cold-start on every message and was the larger half of the pi-dev
 * freeze. Projecting the logic makes classification ~0ms and, critically, lets
 * it stay correct for the CURRENT prompt rather than being deferred a turn.
 *
 * Drift control follows renderFeedbackHookHelper (./feedback-helper.ts:23):
 * the pattern set is NOT retyped here — it is serialised from the single source
 * of truth, ALGORITHM_CLASSIFIER_CONTRACT. Only the branching logic is emitted
 * as text, and test/pi-dev-classifier-projection.test.ts asserts the projected
 * copy and the runtime function agree across a prompt corpus.
 */
export function renderAlgorithmClassifierSource(): string {
  const contract = ALGORITHM_CLASSIFIER_CONTRACT;

  return [
    "// ── Soma prompt classifier (projected from src/algorithm/algorithm-classifier.ts) ──",
    "// Pure and synchronous: no subprocess, no I/O. Patterns are serialised from",
    "// ALGORITHM_CLASSIFIER_CONTRACT so they cannot drift from the Soma runtime.",
    `const SOMA_NOTIFICATION = new RegExp(${JSON.stringify(contract.notificationPattern)}, "gi");`,
    `const SOMA_NOTIFICATION_START = new RegExp(${JSON.stringify(contract.notificationStartPattern)}, "i");`,
    `const SOMA_RANGER_ESCALATION = new RegExp(${JSON.stringify(contract.rangerEscalationPattern)}, "i");`,
    `const SOMA_EXPLICIT_EFFORT = new RegExp(${JSON.stringify(contract.explicitEffortPattern)}, "i");`,
    `const SOMA_MINIMAL_PROMPTS = new Set(${JSON.stringify(contract.minimalPrompts)});`,
    "",
    "function somaExplicitEffort(prompt: string): string | undefined {",
    "\tconst match = SOMA_EXPLICIT_EFFORT.exec(prompt);",
    "\tif (!match) return undefined;",
    "\treturn `E${match[1]}`;",
    "}",
    "",
    "function somaIsMinimal(prompt: string): boolean {",
    "\tconst normalized = prompt",
    "\t\t.toLowerCase()",
    '\t\t.replace(/[.!?,\'"]/g, "")',
    '\t\t.replace(/\\s+/g, " ")',
    "\t\t.trim();",
    "\treturn SOMA_MINIMAL_PROMPTS.has(normalized);",
    "}",
    "",
    "function classifyAlgorithmPrompt(prompt: string): { mode: string; effort?: string; source: string; reason: string } {",
    '\tconst text = prompt.replace(SOMA_NOTIFICATION, "").trim();',
    '\tif (text.length === 0 || SOMA_NOTIFICATION_START.test(text) || SOMA_RANGER_ESCALATION.test(text)) {',
    "\t\treturn {",
    '\t\t\tmode: "native",',
    '\t\t\tsource: "auto",',
    '\t\t\treason: "Harness notification, ranger escalation, or absent user text; continue natively.",',
    "\t\t};",
    "\t}",
    "",
    "\tconst override = somaExplicitEffort(text);",
    "\tif (override) {",
    "\t\treturn {",
    '\t\t\tmode: "algorithm",',
    "\t\t\teffort: override,",
    '\t\t\tsource: "explicit",',
    "\t\t\treason: `Explicit ${override} override in prompt.`,",
    "\t\t};",
    "\t}",
    "",
    '\tif (somaIsMinimal(text)) return { mode: "minimal", source: "auto", reason: "Prompt is a minimal acknowledgement." };',
    "",
    '\treturn { mode: "native", source: "auto", reason: "No explicit effort token; process depth is the executor\'s choice." };',
    "}",
  ].join("\n");
}
