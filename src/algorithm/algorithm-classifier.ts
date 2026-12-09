import type { AlgorithmEffortTier } from "../core/types";
import type { AlgorithmPromptClassification } from "./types";

/**
 * Serialisable classification contract.
 *
 * Held as pattern *sources* rather than RegExp literals so substrate adapters can
 * project the classifier into generated extension code without duplicating the
 * pattern set. Same idiom as SOMA_FEEDBACK_AUTOMATIC_HOOK_TRIGGER_PATTERN_SOURCE
 * in src/events/feedback-contract.ts: share the data, generate only the logic.
 *
 * Consumed by src/substrates/adapters/shared/algorithm-classifier-source.ts (soma#475).
 * Behavioural equivalence between this module and the projected copy is enforced
 * by test/pi-dev-classifier-projection.test.ts.
 */
export const ALGORITHM_CLASSIFIER_CONTRACT = {
  /** Harness payloads are not principal instructions, even when they quote effort tokens. */
  notificationPattern: "<(task-notification|system-notification|system-reminder)(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1\\s*>",
  notificationStartPattern: "^<(?:task-notification|system-notification|system-reminder)(?:\\s|>)",
  rangerEscalationPattern: "^Node\\s+#[0-9]+\\s+on\\s+[\\s\\S]*?\\bstopped and needs me\\s*\\(ranger[’']s reason:",

  /** Applied to the raw prompt, case-insensitive. Capture group 1 is the tier digit. */
  explicitEffortPattern: "(?:^|\\s)(?:\\/e|e)([1-5])(?:\\s|$)",

  /** Compared against the punctuation-stripped, whitespace-collapsed, lowercased prompt. */
  minimalPrompts: [
    "ok",
    "okay",
    "yes",
    "no",
    "thanks",
    "thank you",
    "ok thanks",
    "okay thanks",
    "works",
    "worked",
    "working",
    "great",
    "great works",
    "great that works",
    "great that works nicely",
    "nice",
    "excellent",
    "cool",
    "perfect",
    "looks good",
    "sounds good",
    "that works",
    "that worked",
    "go for it",
    "do it",
  ],
} as const;

const EXPLICIT_EFFORT = new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.explicitEffortPattern, "i");

const MINIMAL_PROMPTS = new Set<string>(ALGORITHM_CLASSIFIER_CONTRACT.minimalPrompts);

function explicitEffort(prompt: string): AlgorithmEffortTier | undefined {
  const match = EXPLICIT_EFFORT.exec(prompt);
  if (!match) return undefined;

  return `E${match[1]}` as AlgorithmEffortTier;
}

function isMinimal(prompt: string): boolean {
  const normalized = prompt
    .toLowerCase()
    .replace(/[.!?,'"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return MINIMAL_PROMPTS.has(normalized);
}

export function classifyAlgorithmPrompt(prompt: string): AlgorithmPromptClassification {
  const text = prompt.replace(new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.notificationPattern, "gi"), "").trim();
  const event = new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.notificationStartPattern, "i").test(text)
    || new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.rangerEscalationPattern, "i").test(text);
  if (text.length === 0 || event) {
    return {
      mode: "native",
      source: "auto",
      reason: "Harness notification, ranger escalation, or absent user text; continue natively.",
    };
  }

  const override = explicitEffort(text);
  if (override) {
    return {
      mode: "algorithm",
      effort: override,
      source: "explicit",
      reason: `Explicit ${override} override in prompt.`,
    };
  }

  if (isMinimal(text)) {
    return { mode: "minimal", source: "auto", reason: "Prompt is a minimal acknowledgement." };
  }

  // Process depth is the executor's choice unless the principal sets it with
  // an explicit effort token, so no word in the prompt picks a mode or a tier.
  return { mode: "native", source: "auto", reason: "No explicit effort token; process depth is the executor's choice." };
}

/**
 * Playbook card hint, ordered: first match wins. Applied to the trimmed
 * prompt, case-insensitive. Only the two shapes prompt text names reliably;
 * every other card is still the model's match against the index. Kept out of
 * ALGORITHM_CLASSIFIER_CONTRACT so the mode classifier's projected copy and
 * its ledger version stay as they are.
 */
export const PLAYBOOK_CARD_RULES = [
  {
    card: "bug-fix",
    pattern: "\\b(bug|broken|breaks|regress(?:ed|ion)?|crash(?:es|ed)?|throws|fail|failing|fails|stopped working|(?:does|is)n'?t working|no longer works)\\b",
  },
  {
    card: "investigation",
    pattern: "^(?:how|why)\\b|\\b(?:how (?:is|are|does|do)|why (?:is|are|does|do|did)|should (?:we|i)|what do you think|which (?:one )?(?:is|would be) better)\\b",
  },
] as const;

export type PlaybookCardHint = (typeof PLAYBOOK_CARD_RULES)[number]["card"];

const CARD_RULES = PLAYBOOK_CARD_RULES.map((rule) => ({ card: rule.card, pattern: new RegExp(rule.pattern, "i") }));

/** The card a prompt's text names, or `undefined`; harness events and minimal prompts name none. */
export function classifyPlaybookCard(prompt: string): PlaybookCardHint | undefined {
  if (classifyAlgorithmPrompt(prompt).mode === "minimal") return undefined;
  const text = prompt.replace(new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.notificationPattern, "gi"), "").trim();
  if (text.length === 0 || new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.notificationStartPattern, "i").test(text)) return undefined;
  if (new RegExp(ALGORITHM_CLASSIFIER_CONTRACT.rangerEscalationPattern, "i").test(text)) return undefined;
  return CARD_RULES.find((rule) => rule.pattern.test(text))?.card;
}
