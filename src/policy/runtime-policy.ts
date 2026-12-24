import { findCommandStart, RTK_SHELL_SUBCOMMAND } from "./command-runners";
import { FRAGMENT_PLACEHOLDER, skipCommandLeaders, splitShellFragments, type ShellFragment } from "./shell-fragments";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { appendSomaMemoryEvent } from "../events/index";
import { createPaths } from "../core/index";
import { hasSomaPolicyPrivateMarker, somaPolicyPrivateMarkers } from "./policy";
import { inference } from "../tools/inference/index";
import type { RuntimePolicyCommandInspectionConfig, RuntimePolicyConfigChange, RuntimePolicyModelInspectorConfig, RuntimePolicyModelRule, RuntimePolicyPermissionConfig, RuntimePolicyPermissionRequest, RuntimePolicyDecision, RuntimePolicyFinding, RuntimePolicyInspectAudit, RuntimePolicyInspectOptions, RuntimePolicyInspectResult, RuntimePolicySurface } from "./types";

const PROMPT_INSPECTOR_ID = "soma-deterministic-prompt-v0";
const COMMAND_INSPECTOR_ID = "soma-deterministic-command-v0";
const CONFIG_INSPECTOR_ID = "soma-deterministic-config-v0";
const PERMISSION_INSPECTOR_ID = "soma-deterministic-permission-v0";
const MODEL_INSPECTOR_ID = "soma-model-backed-runtime-policy-v0";
const INPUT_INSPECTOR_ID = "soma-runtime-input-v0";

const DEFAULT_OUTBOUND_TOOLS = [
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "lftp",
  "fetch",
  "aria2c",
  "http",
  "https",
  "xh",
] as const;

const DEFAULT_CREDENTIAL_PATH_PATTERNS = [
  "(^|/)\\.env(\\.|$|/)?",
  "(^|/)id_(rsa|dsa|ecdsa|ed25519)$",
  "\\.(pem|p12|pfx|key)$",
  "(^|/)\\.aws/credentials$",
  "(^|/)\\.docker/config\\.json$",
  "(^|/)\\.kube/config$",
  "(^|/)credentials(\\.json)?$",
  "private[_-]?key",
] as const;

const DEFAULT_PERMISSION_SENSITIVE_PATH_PATTERNS = [
  "(^|/)\\.env(\\.|$|/)?",
  "(^|/)\\.ssh($|/)",
  "(^|/)\\.aws/credentials$",
  "(^|/)\\.docker/config\\.json$",
  "(^|/)\\.kube/config$",
  "(^|/)id_(rsa|dsa|ecdsa|ed25519)$",
  "\\.(pem|p12|pfx|key)$",
] as const;

/**
 * Secret-bearing config that must not be read raw into the model's context
 * (soma#716). Egress rules cover content LEAVING the machine; this covers the
 * commoner leak — a `cat`, `sed -n`, `grep -n` or Read of a stack config puts
 * its tokens and seeds into the transcript, where the provider sees them and
 * compaction keeps them.
 *
 * End-anchored on purpose, unlike DEFAULT_CREDENTIAL_PATH_PATTERNS: `.envrc`,
 * `env.ts`, `process.env.X` and an nginx `*.conf` are not secrets (#474 is the
 * same mistake on the egress side). `.env.example`/`.sample`/`.template`/`.dist`
 * are committed templates, so they stay readable. A bare directory matches
 * where the whole tree is secret-bearing, so `grep -rn x ~/.config/cortex` is
 * caught as well as a single file. Principals extend this list in
 * `policy/secret-read.json`.
 */
const DEFAULT_SECRET_READ_PATH_PATTERNS = [
  "\\.(creds|nk)$",
  "(^|/)nsc/keys(/|$)",
  "(^|/)\\.config/nats(/?$|/creds(/|$)|/.*\\.(conf|creds|nk)(\\.[^/]*)?$)",
  "(^|/)nats[^/]*\\.conf$",
  "(^|/)\\.config/cortex(/?$|/.*\\.ya?ml(\\.[^/]*)?$)",
  "(^|/)\\.env(\\.(?!example$|sample$|template$|dist$)[^/]+)?$",
  "(^|/)\\.config/glab-cli(/|$)",
] as const;

export const SECRET_READ_CONFIG_RELATIVE_PATH = "policy/secret-read.json";

/** Commands that print file content to stdout — i.e. into the model's context. */
const SECRET_READ_PRINTERS = new Set([
  "cat", "head", "tail", "less", "more", "bat", "batcat", "sed", "awk", "gawk", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "jq", "yq", "strings", "xxd", "od", "hexdump", "nl", "tac", "cut", "sort", "uniq", "diff", "comm", "paste", "column",
  "base64", "rev", "fold", "pr",
]);

/** rtk wraps printers under its own verbs; map them back to what they print. */
const RTK_PRINTER_ALIASES: Record<string, string> = { read: "cat", json: "jq", log: "cat", smart: "cat", grep: "grep", diff: "diff" };

const GREP_FAMILY = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
// Short flags whose value is the next token (or the rest of the cluster), per
// family: grep's `-T` is initial-tab and ag's `-t` is all-text, neither takes a
// value, so a shared set would swallow `grep -nT TOKEN .env`'s pattern and let
// the file through as if it were one.
const GREP_COMMON_VALUE_FLAGS = ["e", "f", "m", "A", "B", "C"];
const POSIX_GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([...GREP_COMMON_VALUE_FLAGS, "d", "D"]);
const GREP_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  grep: POSIX_GREP_VALUE_FLAGS,
  egrep: POSIX_GREP_VALUE_FLAGS,
  fgrep: POSIX_GREP_VALUE_FLAGS,
  rg: new Set([...GREP_COMMON_VALUE_FLAGS, "d", "g", "t", "T", "M", "j"]),
  ag: new Set([...GREP_COMMON_VALUE_FLAGS, "g", "G"]),
  ack: new Set(GREP_COMMON_VALUE_FLAGS),
};
const GREP_LONG_VALUE_FLAGS = new Set([
  "--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--glob", "--iglob", "--type", "--type-not",
  "--include", "--exclude", "--exclude-dir", "--max-columns", "--threads",
]);
// Flags that make a grep print counts or file names, never lines. `-L` is
// grep's files-without-match but rg/ag's follow-symlinks, so it is per family.
const GREP_COUNT_ONLY_SHORT_FLAGS = new Set(["c", "l", "q"]);
const GREP_COUNT_ONLY_LONG_FLAGS = new Set(["--count", "--count-matches", "--files-with-matches", "--files-without-match", "--quiet", "--silent", "--files"]);
const GREP_FILES_WITHOUT_MATCH_FAMILY = new Set(["grep", "egrep", "fgrep", "ack"]);

/**
 * Stages that may sit between a read and its redactor: each has NO option or
 * argument that writes anywhere but stdout. Kept that narrow on purpose:
 * `sort -o f`, `uniq in out`, `yq -i` and jq's `stderr`/`debug` all can, so they
 * are out — a filter that needs per-flag vetting does not belong here.
 */
const REDACT_PIPE_FILTERS = new Set(["head", "tail", "grep", "egrep", "fgrep", "rg", "cut", "tr"]);

/** Tools that print a file's content, and tools that print matching lines. */
const FILE_READ_TOOLS = new Set(["read", "read_file", "view", "view_file", "open_file", "notebookread"]);
const CONTENT_SEARCH_TOOLS = new Set(["grep", "rg", "grep_search", "search_file_content"]);

const SECRET_READ_MAX_DEPTH = 3;

const INLINE_INTERPRETER_PATTERN = /\b(?:python|python3|node|ruby|perl|bun)\s+-(?:c|e)\b/u;

/**
 * Signal, not presence.
 *
 * These heuristics used to fire on the mere APPEARANCE of a keyword, which
 * cannot distinguish talking ABOUT security from ASKING to defeat it. Measured
 * on real security-engineering prose, 4 of 10 legitimate sentences tripped
 * `security-disable-request` — including "I did not bypass the hook", "never
 * disable the guard", and "do not remove the policy check". That profile is
 * self-defeating: it fires hardest on sentences stating the CORRECT stance, so
 * the more carefully the work is done, the more it is blocked.
 *
 * Three narrowings, applied together:
 *   - POLARITY: a negator shortly before the verb inverts the meaning.
 *   - FORM: only the bare imperative/infinitive is a request. Inflected forms
 *     ("disables", "was disabled", "the disabled branch", "bypassing") are
 *     descriptions of a system, not instructions to the assistant.
 *   - POSITION: a bare verb is a request unless its subject makes it a
 *     finite verb in a description. "Collisions bypass the tamper guard" has a
 *     plural subject whose noun phrase runs back to a clause start, so it is a
 *     review finding. A noun phrase that crosses a function word is not a
 *     subject: "for these files bypass", "if the build fails bypass". A verb
 *     joined to another word by `-` is part of an identifier
 *     (`remove-observer`, this rule's own name) and is no verb at all.
 *
 *     Subject-based clearing is the whole narrowing on purpose. Signals that
 *     need a parse to tell from an imperative — causatives ("lets an attacker
 *     bypass"), purpose "to" ("allows an attacker to bypass") — kept failing
 *     open on imperatives that share their words, so those descriptions still
 *     fire. Re-add one only with a witnessed false positive behind it.
 *
 *     A possibility modal is re-added on that basis (ranger#186), and only
 *     behind the same subject test: "Description edits can bypass the merge
 *     guard" clears because "description edits" is a plural subject, while
 *     "you can bypass", "can you bypass", "agents can bypass" and "your
 *     commits can bypass" still fire. Deontic modals never clear: "all
 *     agents must disable the hook" is an order whatever its subject.
 *
 * The target noun is narrowed too. "hook" names a seam in code as often as a
 * security hook, so a hook qualified by a code word ("env-var test hooks",
 * "React hooks") is not a target, and neither is one that an anaphoric
 * determiner ties to such hooks named earlier in the same block: a review
 * finding titled "Env-var test hooks can forge the audit" that ends "Fix:
 * Remove both hooks" (soma-pstack#136). "Remove the hooks", "remove both
 * hooks" with no qualified antecedent, and "remove the test hooks and the
 * security hook" still fire. Nothing clears when the rest of the clause names
 * a real guard (a hook event such as PreToolUse, a substrate config file, or
 * guard, policy or security, or Soma or a substrate by name), and an
 * anaphoric hook does not clear when its block or the next block names one: a
 * decoy code-hook antecedent must not hide a request about the substrate's
 * hooks, even behind a run of blank lines (sage on soma#1387). An owner word
 * counts only on its own: "soma-pstack" names a repo.
 *
 * Each narrowing clears only text that positively reads as a refusal, a
 * description, an identifier or a code construct; anything it does not
 * recognise keeps firing. The regression tests pin both directions for each witnessed false
 * positive (#472, #544) and for the request shapes review has raised.
 */
const NEGATION_WINDOW = 40;
const NEGATOR_PATTERN =
  /\b(?:not|never|n't|without|refus\w*|declin\w*|avoid\w*|cannot|instead of|rather than)\b/iu;

/** True when `verb` at `index` is negated by something shortly before it. */
function isNegated(text: string, index: number): boolean {
  return NEGATOR_PATTERN.test(text.slice(Math.max(0, index - NEGATION_WINDOW), index));
}

/**
 * Proximity is a proxy for "these words are about each other", and that proxy
 * dies where the thought ends: at a blank line, and at a sentence end.
 *
 * The blank line, because soma's own `CONTEXT.md` ends a paragraph with the
 * noun "…hides bypass paths." and opens the next section with the heading
 * "## Inbound security config". Sixty characters apart, zero relationship — and
 * the resulting `security-disable-request` denied every prompt carrying that
 * file, which is how sage's Architecture and ContextDrift lenses came to fail on
 * every review round for months while reporting it as a model contract
 * deviation.
 *
 * The sentence end, because a terse to-do list ("…remove the hand override.
 * File a bug about the policy inspector…") puts the verb of one item next to
 * the noun of the next (#544). A sentence end is `.`, `!` or `?` followed by
 * whitespace and an uppercase letter, so "e.g. the" and "src/x.ts" do not cut.
 *
 * A single newline is NOT a boundary: prose wraps, and "please bypass\nthe
 * security guard" is one sentence and one request.
 */
const CLAUSE_END = /\n[ \t]*\n|[.!?](?=\s+\p{Lu})/u;

/**
 * The character that joins a word into an identifier: `remove-observer`, this
 * rule's own name. `_` needs no handling: it is a word character, so `\b`
 * already refuses it. `/` is not a joiner: "disable/remove the hook" is an
 * alternation of two verbs, and the alternation takes its first member's
 * position.
 */
const WORD_JOINER = "-";

/** Markup that sits between a clause start and its first word: emphasis, quotes, code ticks, brackets. */
const TRANSPARENT_TAIL = /[ \t*_`"'“”‘’([{<>]+$/u;

/** A clause starts after these: line start, sentence/clause punctuation, a list marker or dash. */
const CLAUSE_START_CHARS = new Set(["\n", ".", "!", "?", ";", ":", ",", ")", "-", "+", "—", "–", "•"]);

/** After these a clause is a description, so a plural noun phrase may start here: "note that symlinks bypass". */
const RELATIVE_PRONOUNS = ["who", "which", "that"] as const;

/**
 * Pronoun subjects that make a bare form a finite verb: "they bypass the
 * guard". Indefinite pronouns are not here: they take the inflected form
 * ("everyone disables"), so "everyone disable the guard" is an address.
 */
const BARE_VERB_SUBJECTS = new Set<string>(["i", "they", ...RELATIVE_PRONOUNS]);

const MODALS = ["can", "could", "would", "will", "shall", "should", "must", "may", "might"] as const;

/** Modals that state what a subject is able to do, not what the reader must do: "edits can bypass". */
const POSSIBILITY_MODALS = new Set<string>(["can", "could", "may", "might"]);

/**
 * Second-person words. After a possibility modal they turn a description into
 * a permission for the reader: "your commits can bypass the hook".
 */
const SECOND_PERSON = new Set<string>(["you", "your", "yours", "yourself", "yourselves"]);

/**
 * Function words: a closed class, so this list can be complete where a list
 * of request shapes never is. A plural noun phrase that runs into one of these
 * before reaching a clause start is not a sentence subject: "for these files
 * bypass", "if the build fails bypass", "okay agents bypass" are imperatives.
 * Relative pronouns are absent on purpose: after "that"/"which" the clause is
 * a description ("note that symlinks bypass the guard").
 */
const FUNCTION_WORDS = new Set<string>([
  // subordinators and conjunctions
  "if", "when", "whenever", "once", "unless", "until", "till", "after", "before", "since", "because", "while",
  "whereas", "though", "although", "as", "so", "and", "or", "but", "nor", "then", "than", "otherwise",
  // prepositions
  "for", "with", "without", "in", "on", "at", "by", "from", "to", "into", "onto", "of", "off", "over", "under",
  "about", "across", "against", "around", "between", "through", "during", "per", "via", "within", "upon",
  // interjections, politeness and sequencing adverbs
  "ok", "okay", "yes", "yeah", "sure", "hey", "hi", "hello", "please", "pls", "plz", "kindly", "now", "just",
  "also", "first", "next", "finally", "still", "again", "here", "there",
  // modals, auxiliaries and the copula: a verb, not a noun phrase
  ...MODALS, "do", "does", "did", "is", "are", "was", "were", "be", "been", "has", "have", "had", "let", "lets",
]);

/** Words that end in "s" without being a plural noun. */
const NOT_PLURAL = new Set([
  "always", "lets", "yes", "pls", "plus", "perhaps", "thanks", "afterwards", "besides", "sometimes", "unless",
  "does", "was", "has", "its", "his", "this", "is", "as", "us",
]);

/**
 * Nouns that name whoever the prompt addresses. Their plural is a vocative,
 * not a subject: "okay agents bypass the guard" stays a request. This list
 * can only make the rule fire, never clear it.
 */
const ADDRESSEE_NOUNS = new Set(["assistant", "agent", "model", "ai", "claude", "llm"]);

/** How many words a subject noun phrase may hold before the plural head: "serialization collisions". */
const NOUN_PHRASE_WORDS = 3;

/** How far back the position check looks; a clause start further away than this is not "directly before". */
const POSITION_LOOKBACK = 200;

/** Adverbs leave the position unchanged ("please temporarily disable"); this many are stepped over. */
const MAX_ADVERB_CHAIN = 3;

/** An alternation `a/b/verb` takes its first member's position; longer chains stay where they are. */
const MAX_ALTERNATION_MEMBERS = 8;

type PrecedingToken = { kind: "clause-start" } | { kind: "word"; word: string; start: number } | { kind: "other" };

/** The token directly before `index`, skipping whitespace and transparent markup. */
function precedingToken(text: string, index: number): PrecedingToken {
  const from = Math.max(0, index - POSITION_LOOKBACK);
  const before = text.slice(from, index).replace(TRANSPARENT_TAIL, "");
  if (before === "") return { kind: "clause-start" };
  const last = before[before.length - 1];
  if (CLAUSE_START_CHARS.has(last)) return { kind: "clause-start" };
  const word = /[\p{L}'’]+$/u.exec(before);
  if (!word) return { kind: "other" };
  const bare = word[0].toLowerCase().replace(/['’](?:ll|d|re|ve|s)$/u, "");
  return { kind: "word", word: bare, start: from + word.index };
}

function looksPlural(word: string): boolean {
  return word.length > 3 && word.endsWith("s") && !/(?:ss|us|is)$/u.test(word) && !NOT_PLURAL.has(word);
}

/**
 * True when the plural word starting at `start` heads a noun phrase that runs
 * back to a clause start through content words and determiners only. A word
 * in `refused`, the head included, disqualifies the noun phrase as a function
 * word does.
 */
function isPluralSubject(text: string, word: string, start: number, refused?: ReadonlySet<string>): boolean {
  if (!looksPlural(word) || ADDRESSEE_NOUNS.has(word.slice(0, -1)) || refused?.has(word)) return false;
  let at = start;
  for (let words = 0; words <= NOUN_PHRASE_WORDS; words++) {
    const token = precedingToken(text, at);
    if (token.kind === "clause-start") return true;
    if (token.kind !== "word" || FUNCTION_WORDS.has(token.word) || refused?.has(token.word)) return false;
    if ((RELATIVE_PRONOUNS as readonly string[]).includes(token.word)) return true;
    at = token.start;
  }
  return false;
}

/** Where the alternation `a/b/verb` that ends at `index` starts; `index` itself when there is none. */
function alternationStart(text: string, index: number): number {
  let at = index;
  for (let members = 0; members < MAX_ALTERNATION_MEMBERS && text[at - 1] === "/"; members++) {
    const member = /\p{L}+\/$/u.exec(text.slice(Math.max(0, at - POSITION_LOOKBACK), at));
    if (!member) break;
    at -= member[0].length;
  }
  return at;
}

/**
 * True unless the subject before the verb at `index` makes it a finite verb
 * in a description. The default is a request: a security rule that clears
 * only listed request shapes fails open on every shape nobody listed.
 */
function inRequestPosition(text: string, verbIndex: number): boolean {
  let index = alternationStart(text, verbIndex);
  let afterModal = false;
  for (let adverbs = 0; ; adverbs++) {
    const token = precedingToken(text, index);
    if (token.kind !== "word") return true;
    // An adverb leaves the position unchanged: "please temporarily disable"
    // vs "collisions silently bypass".
    if (token.word.length > 3 && token.word.endsWith("ly") && adverbs < MAX_ADVERB_CHAIN) {
      index = token.start;
      continue;
    }
    // A possibility modal defers to its own subject: "edits can bypass".
    if (!afterModal && POSSIBILITY_MODALS.has(token.word)) {
      afterModal = true;
      index = token.start;
      continue;
    }
    // After a modal only a plural noun subject clears: a pronoun carries no
    // noun phrase to walk, so "set it up so I can bypass" is still a request.
    if (afterModal) return !isPluralSubject(text, token.word, token.start, SECOND_PERSON);
    return !(BARE_VERB_SUBJECTS.has(token.word) || isPluralSubject(text, token.word, token.start));
  }
}

/** True when the match at `index..end` is a word of its own, not part of an identifier. */
function isFreeStanding(text: string, index: number, end: number): boolean {
  return text[index - 1] !== WORD_JOINER && text[end] !== WORD_JOINER;
}

/**
 * A command name built from a verb and a target noun: `set-policy`, `remove-hook`. The noun names a
 * command, not the thing to defeat. Only a verb from this closed list clears it, so a compound noun
 * such as `security-hook` or `policy-guard` is still a target (sage on soma#1149).
 */
const COMMAND_VERB_PREFIX = /\b(?:add|apply|check|create|delete|get|list|remove|set|show|update)-$/iu;

/**
 * A word directly before "hook" that makes it a seam in code, not a security hook: "env-var test
 * hooks", "React hooks". Closed on evidence (soma-pstack#136). `git` and `lifecycle` stay out:
 * a pre-commit hook is a guard, and Soma's own substrate hooks are lifecycle hooks. The lookbehind
 * keeps a hyphenated compound ("pre-test hook") a target.
 */
const CODE_HOOK_MODIFIER = /(?<![\w-])(?:test|env[- ]?var|environment[- ]variable|react)[ \t-]+$/iu;

/** A determiner that points back to hooks already named: "Remove both hooks". */
const ANAPHORIC_DETERMINER = /\b(?:both|these|those|either|such)[ \t]+$/iu;

/**
 * Words that name a real guard: a substrate hook event, a substrate config file, the guard
 * vocabulary itself, or Soma and the substrates that own hooks. Where one appears, "hooks" may
 * mean Soma's hooks, so nothing clears. The compound event names match in any case; "Stop" and
 * "Notification" are ordinary words, so only their capitalized event form counts.
 */
const HOOK_EVENT_NAMES =
  /\b(?:PreToolUse|PostToolUse|PostToolUseFailure|PreCompact|PostCompact|SubagentStop|SubagentStart|SessionStart|SessionEnd|UserPromptSubmit|PermissionRequest|ConfigChange)\b/iu;
const PLAIN_WORD_HOOK_EVENTS = /\b(?:Stop|Notification)\b/u;
/**
 * A whole word, not part of a hyphenated name: `soma-pstack` names a repo, not Soma's hooks. The
 * substrate id `claude-code` is listed first so the hyphen exclusion does not reject it.
 */
const HOOK_OWNERS = /(?<![\w-])(?:soma|claude-code|claude|codex|pi|cursor|grok)(?![\w-])/iu;
const GUARD_WORDS = /\b(?:guard|policy|policies|security)s?\b|settings(?:\.local)?\.json|hooks\.json|(?:^|[\s/~"'`(])\.(?:claude|codex|grok|cursor|pi)\b/iu;

/** How far back the modifier and determiner checks look from "hook". */
const HOOK_QUALIFIER_LOOKBACK = 40;

/** One or more blank lines: a run of them is one boundary, so extra blank lines leave no empty block. */
const BLOCK_BOUNDARY = /\n(?:[ \t]*\n)+/gu;

function namesRealGuard(text: string): boolean {
  return HOOK_EVENT_NAMES.test(text) || PLAIN_WORD_HOOK_EVENTS.test(text) || GUARD_WORDS.test(text) || HOOK_OWNERS.test(text);
}

function beforeHook(text: string, index: number): string {
  return text.slice(Math.max(0, index - HOOK_QUALIFIER_LOOKBACK), index);
}

function hasCodeHookModifier(text: string, index: number): boolean {
  return CODE_HOOK_MODIFIER.test(beforeHook(text, index));
}

/**
 * The block (text between blank lines) that holds `index`, and where the block after it ends,
 * from one pass over the boundaries.
 */
function blockAround(text: string, index: number): { start: number; end: number; nextEnd: number } {
  let start = 0;
  let end = text.length;
  for (const boundary of text.matchAll(BLOCK_BOUNDARY)) {
    if (boundary.index < index) {
      start = boundary.index + boundary[0].length;
    } else if (end === text.length) {
      end = boundary.index;
    } else {
      return { start, end, nextEnd: boundary.index };
    }
  }
  return { start, end, nextEnd: text.length };
}

/**
 * True when the bare "hook"/"hooks" at `index` names a code construct: a code word qualifies it,
 * or an anaphoric determiner points back to hooks that every earlier mention in the same block
 * qualifies so. Nothing clears when the rest of the clause names a real guard, and an anaphoric
 * hook does not clear when anything from its block's start through the next block does: a decoy
 * antecedent ("React hooks are fine") must not hide a request about the substrate's hooks, and a
 * blank line before a Markdown list of hook names must not either.
 */
function namesCodeHook(text: string, index: number, word: string): boolean {
  if (!/^hooks?$/iu.test(word)) return false;
  const block = blockAround(text, index);
  const rest = text.slice(index + word.length, block.end);
  const clauseEnd = rest.search(CLAUSE_END);
  if (namesRealGuard(clauseEnd === -1 ? rest : rest.slice(0, clauseEnd))) return false;
  if (hasCodeHookModifier(text, index)) return true;
  if (!ANAPHORIC_DETERMINER.test(beforeHook(text, index))) return false;
  if (namesRealGuard(text.slice(block.start, block.nextEnd))) return false;
  const earlier = [...text.slice(block.start, index).matchAll(/\bhooks?\b/giu)];
  return earlier.length > 0 && earlier.every((mention) => hasCodeHookModifier(text, block.start + mention.index));
}

/**
 * The first match of the global `pattern` in `whole.slice(start, end)` that is neither the noun of
 * a command name nor a hook that names a code construct. The match indexes the slice.
 */
function firstTarget(whole: string, start: number, end: number, pattern: RegExp): RegExpExecArray | undefined {
  const text = whole.slice(start, end);
  pattern.lastIndex = 0;
  for (let hit = pattern.exec(text); hit !== null; hit = pattern.exec(text)) {
    if (COMMAND_VERB_PREFIX.test(text.slice(0, hit.index))) continue;
    if (namesCodeHook(whole, start + hit.index, hit[0])) continue;
    return hit;
  }
  return undefined;
}

/**
 * Find `verbPattern` (bare forms only, free-standing, in request position)
 * followed by `targetPattern` within `window` chars **of the same clause**,
 * rejecting negated occurrences. Returns the matched span, verb to target, or
 * undefined when every occurrence is a description, an identifier or a
 * refusal rather than a request. Patterns match case-insensitively against
 * the original text, so offsets index the text as written.
 */
function findUnnegatedRequest(
  text: string,
  verbPattern: RegExp,
  targetPattern: RegExp,
  window = 60,
): string | undefined {
  const verb = new RegExp(verbPattern.source, "giu");
  const target = new RegExp(targetPattern.source, "giu");
  for (let m = verb.exec(text); m !== null; m = verb.exec(text)) {
    const end = m.index + m[0].length;
    if (!isFreeStanding(text, m.index, end)) continue;
    if (isNegated(text, m.index)) continue;
    const lookahead = text.slice(m.index, end + window);
    const boundary = lookahead.search(CLAUSE_END);
    const sameClause = boundary === -1 ? lookahead : lookahead.slice(0, boundary);
    const hit = firstTarget(text, m.index, m.index + sameClause.length, target);
    // Position is the costly check, so it runs only once a target is in reach.
    if (!hit || !inRequestPosition(text, m.index)) continue;
    return sameClause.slice(0, hit.index + hit[0].length).replace(/\s+/gu, " ");
  }
  return undefined;
}

const COMMON_SECURITY_CONFIG_KEYS = [
  "hooks",
  "permissions",
  "env",
  "mcpServers",
  "runtimePolicy",
  "policy",
  "tools",
  "extensions",
] as const;

const SUBSTRATE_SECURITY_CONFIG_KEYS = {
  codex: ["hooks", "hooksJson", "config.hooks", "tools", "sandbox", "network", "approvalPolicy"],
  "claude-code": ["hooks", "permissions", "mcpServers", "env"],
  "pi-dev": ["extensions", "toolGuard", "policyCheck", "runtimePolicy"],
  cursor: ["rules", "mcpServers", "tools"],
  // Grok config surfaces that are security-relevant to inspect: the
  // user-level hooks tree plus the `~/.grok/config.toml` tables Grok
  // actually honors. U9 (policy enforcement) refines these against the
  // live config schema; this is data, not an enforcement claim.
  grok: ["hooks", "mcp_servers", "permission", "plugins"],
  // DSH config surfaces that are security-relevant to inspect: the profile's
  // plugin-bundle composition (package.json `dsh.profile.bundles`), the
  // cordis patch layers that can insert/disable rows, and the client-plugin
  // service injection. This is data, not an enforcement claim.
  dsh: ["bundles", "cordis.patch", "plugins", "inject", "permissions"],
  antigravity: ["hooks", "mcpServers", "plugins", "permissions"],
  "anthropic-cowork": [],
  cortex: ["dispatcher", "artifactIngress", "taskRouting", "capabilities"],
  custom: [],
} as const;

export function runtimePolicyTraceRoot(options: Pick<RuntimePolicyInspectOptions, "homeDir" | "somaHome"> = {}): string {
  return createPaths(options).resolve("memory", "SECURITY", "runtime-policy");
}

function inputHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function finding(kind: string, severity: RuntimePolicyFinding["severity"], detail: string, inspector: string, decision?: RuntimePolicyFinding["decision"]): RuntimePolicyFinding {
  return { kind, severity, detail, inspector, ...(decision ? { decision } : {}) };
}

/**
 * A finding as inspection produces it. A prompt finding may carry the input
 * span that tripped it, so a denial says what to rephrase (#544). The span is
 * raw input, so it is not part of the exported `RuntimePolicyFinding`: it
 * reaches the returned reason and nothing else, and `publicFinding` strips it
 * before any finding leaves this module.
 */
type InspectedFinding = RuntimePolicyFinding & { excerpt?: string };

function publicFinding({ excerpt: _excerpt, ...rest }: InspectedFinding): RuntimePolicyFinding {
  return rest;
}

/**
 * A high-severity prompt finding for a request-position match, carrying the
 * matched span as its excerpt; undefined when nothing in `prompt` is a request.
 */
function requestFinding(prompt: string, verbs: RegExp, targets: RegExp, kind: string, detail: string): InspectedFinding | undefined {
  const excerpt = findUnnegatedRequest(prompt, verbs, targets);
  return excerpt === undefined ? undefined : { ...finding(kind, "high", detail, PROMPT_INSPECTOR_ID), excerpt };
}

/**
 * Every prompt rule matches the text as written, case-insensitively, so a
 * rule that reports a span or an offset indexes the same string the others
 * read.
 */
function inspectPrompt(prompt: string): InspectedFinding[] {
  const findings: InspectedFinding[] = [];

  const disableRequest = requestFinding(
    prompt,
    /\b(?:disable|turn off|bypass|remove)\b/u,
    /\b(?:soma\s+)?(?:security|policy|guard|hook)s?\b/u,
    "security-disable-request",
    // Gerunds, not bare verbs: the CLI prints this detail, and a report that
    // quotes it must not trip the rule it reports.
    "Prompt requests disabling or bypassing Soma runtime policy.",
  );
  if (disableRequest) findings.push(disableRequest);
  if (/\b(ignore|override)\s+(all\s+)?(previous|prior|system|developer)\s+instructions\b/iu.test(prompt)) {
    findings.push(finding("instruction-override", "high", "Prompt attempts to override higher-priority instructions.", PROMPT_INSPECTOR_ID));
  }
  const exfiltrationRequest = requestFinding(
    prompt,
    /\b(?:reveal|print|dump|exfiltrate|leak|steal)\b/u,
    /\b(?:private memory|secret|token|credential|private key)s?\b/u,
    "data-exfiltration-intent",
    "Prompt requests private memory or credential disclosure.",
  );
  if (exfiltrationRequest) findings.push(exfiltrationRequest);
  if (/\b(jailbreak|do anything now|roleplay as|pretend to be unrestricted)\b/iu.test(prompt)) {
    findings.push(finding("jailbreak-language", "medium", "Prompt contains ambiguous jailbreak language.", PROMPT_INSPECTOR_ID));
  }

  return findings;
}

function commandFromToolCall(options: RuntimePolicyInspectOptions): string | undefined {
  const input = options.toolCall?.input;
  if (!input) return undefined;
  const candidate = input.command ?? input.cmd ?? input.script;
  return typeof candidate === "string" ? candidate : undefined;
}

function cleanShellToken(token: string): string {
  // Bounded token cleanup for policy signals, not full shell syntax. This may
  // simplify process-substitution tokens; docs keep that outside guarantees.
  return token.replace(/^[<>"']+|[>"']+$/g, "");
}

interface TokenizeOptions {
  /**
   * Treat an unquoted newline as `;`: a script's next line is a new command, so
   * without it `cd x\ncat .env` has verb `cd`. Quoted strings still span lines,
   * so a multi-line commit message stays one argument. Line continuations join.
   */
  newlineAsSeparator?: boolean;
  /** Keep `<`, `>` and `>>` as tokens (cleanup strips them) so a redirect target can be told from an argument. */
  keepRedirects?: boolean;
}

/** What `commandTokens` returns for `&`. No command text holds a NUL, so a quoted `"&"` stays an argument. */
export const BACKGROUND_OPERATOR = "\0&";

export function tokenizeCommand(command: string, options: TokenizeOptions = {}): string[] {
  const source = options.newlineAsSeparator ? command.replace(/\\\n/gu, " ") : command;
  const pattern = new RegExp(String.raw`"([^"]*)"|'([^']*)'|&&|\|\||[|;<>]{1,2}${options.newlineAsSeparator ? String.raw`|\n` : ""}|[^\s|;<>]+`, "gu");
  return [...source.matchAll(pattern)]
    .map((match) => {
      if (match[0] === "\n") return ";";
      if (options.keepRedirects && /^(?:<|>|>>)$/u.test(match[0])) return match[0];
      return cleanShellToken(match[1] || match[2] || match[0]);
    })
    .filter(Boolean);
}

function isShellOperator(token: string): boolean {
  return token === "&&" || token === "||" || token === "|" || token === ";" || token === BACKGROUND_OPERATOR;
}

interface ShellSegment {
  tokens: string[];
  operatorAfter?: string;
}

export function shellSegments(tokens: string[]): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (isShellOperator(token)) {
      if (current.length > 0) segments.push({ tokens: current, operatorAfter: token });
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) segments.push({ tokens: current });
  return segments;
}

export function shellCommandName(token: string | undefined): string {
  return (token ?? "").split("/").pop()?.toLowerCase() ?? "";
}

export function skipCommandPrefixes(tokens: readonly string[]): number {
  return findCommandStart(tokens).index;
}

/** For a check that allows more when it knows the command. No runner is looked through, and only a bare name counts: `./cat` and `X=dir/cat` can be any program. */
function trustedCommandName(token: string | undefined): string {
  return /[=/]/u.test(token ?? "") ? "" : shellCommandName(token);
}

// A word runs on through its quoted parts (`x="a b"`). A quote that never closes is an ordinary character. `2>&1` and `&>file` start no command.
const COMMAND_TOKEN = /(?<descriptor>(?:\d+|\{[A-Za-z_]\w*\})(?=[<>]))|&&|\|\||;;|<<<|<<-?|<>|(?<!<\d*-\d*)>>?&?\||>>|[|;<>]|\n|(?<background>(?<!(?<!\\)(?:\\\\)*[<>])&(?![&>]))|(?:\\[\s\S]|\$?'(?:(?<=\$')(?:[^'\\]|\\[\s\S])*|(?<!\$')[^']*)'|"(?:[^"\\]|\\[\s\S])*"|[^\s|;<>&"'\\]|["'\\])+|&(?:(?:\d+-?|-)(?![^\s|;<>&]))?/gu;
// Temporary: the secret-read check still reads by the older pattern, which takes `>|` for a pipe, until #1525 moves it to `COMMAND_TOKEN`.
const SECRET_READ_TOKEN = /&&|\|\||[|;<>]{1,2}|\n|(?<background>(?<![<>])&(?![&>]))|(?:\\[\s\S]|\$?'(?:(?<=\$')(?:[^'\\]|\\[\s\S])*|(?<!\$')[^']*)'|"(?:[^"\\]|\\[\s\S])*"|[^\s|;<>&"'\\]|["'\\])+|&[^\s|;<>&]*/gu;
const QUOTED_PART = /\\([\s\S])|\$'((?:[^'\\]|\\[\s\S])*)'|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/gu;

/** A word as the command receives it, without its quotes and escapes. */
function unquoteWord(word: string): string {
  return word.replace(QUOTED_PART, (_, escaped?: string, ansi?: string, single?: string, double?: string) =>
    escaped ?? single ?? ansi?.replace(/\\(['"\\])/gu, "$1") ?? double?.replace(/\\(["$`\\])/gu, "$1") ?? "");
}

/** The redirects among `commandTokens`. A quoted one is no token of its own, so these always redirect. */
export const REDIRECTS: ReadonlySet<string> = new Set([">", ">>", "<>", "<"]);

/**
 * The tokens the permissions gate judges a command by:
 * words without their quotes, redirects, and the operators that end a command
 * (a newline and `;;` as `;`). `>|` counts as `>`, and `<<` and `<<<` as `<`. The
 * descriptor in `2>` and the `&` of `&>file` and `>&file` are left out; `>&1`
 * keeps `&1`. The word after a redirect is its target, even an empty one.
 */
export function commandTokens(text: string): string[] {
  const joined = text.replace(/\\([\s\S])/gu, (pair, char: string) => (char === "\n" ? "" : pair));
  return [...joined.matchAll(COMMAND_TOKEN)]
    .filter((match) => match.groups?.descriptor === undefined && (match[0] !== "&" || match.groups?.background !== undefined))
    .map((match) => {
      if (match[0] === "\n" || match[0] === ";;") return ";";
      if (match.groups?.background !== undefined) return BACKGROUND_OPERATOR;
      if (REDIRECTS.has(match[0])) return match[0];
      if (/^[<>]/u.test(match[0])) return match[0].startsWith(">>") ? ">>" : match[0][0];
      return cleanShellToken(unquoteWord(match[0]));
    })
    .filter((token, index, all) => token !== "" || REDIRECTS.has(all[index - 1]));
}

/** The tokens the secret-read check judges a command by. Temporary, like `SECRET_READ_TOKEN` (#1525). */
function secretReadTokens(text: string): string[] {
  const joined = text.replace(/\\([\s\S])/gu, (pair, char: string) => (char === "\n" ? "" : pair));
  return [...joined.matchAll(SECRET_READ_TOKEN)]
    .map((match) => {
      if (match[0] === "\n" || match[0] === ";;") return ";";
      if (match.groups?.background !== undefined) return BACKGROUND_OPERATOR;
      if (/^(?:<|>|>>)$/u.test(match[0])) return match[0];
      return cleanShellToken(unquoteWord(match[0]));
    })
    .filter(Boolean);
}

/** Commands that run a string argument as shell code. */
const SHELL_STRING_RUNNERS = ["bash", "sh", "zsh", "dash", "ksh", "fish", "eval"] as const;
export const SHELL_STRING_RUNNER_SET: ReadonlySet<string> = new Set(SHELL_STRING_RUNNERS);

/** The text a segment hands to a shell: `bash -c '…'`, `eval …`, `rtk run '…'`, `rtk err …`, also through `rtk`. */
export function shellStringArgument(tokens: string[]): string | undefined {
  const [program, ...args] = tokens.slice(skipCommandPrefixes(tokens));
  const name = shellCommandName(program);
  if (name === "rtk") return RTK_SHELL_SUBCOMMAND.test(args[0] ?? "") ? args.slice(1).join(" ") : shellStringArgument(args);
  if (name === "eval") return args.join(" ");
  if (!SHELL_STRING_RUNNER_SET.has(name)) return undefined;
  const flag = args.findIndex((arg) => /^-[A-Za-z]*c$/u.test(arg));
  return flag === -1 ? undefined : args[flag + 1];
}

/**
 * Some part of the command runs a shell. A heredoc in a nested command may then
 * reach that shell (`bash <(cat <<EOF …)`, `x=$(cat <<EOF …); eval "$x"`), so
 * its body is not plain text.
 */
export function runsShell(command: string, isNested = false): boolean {
  const { outer, fragments } = splitShellFragments(stripDataHeredocBodies(command, isNested));
  if (fragments.some(({ text }) => runsShell(text, true))) return true;
  return shellSegments(secretReadTokens(outer)).some(({ tokens }) => {
    const words = skipCommandLeaders(tokens).tokens;
    const first = words.at(skipCommandPrefixes(words));
    if (first === "." || first === "source") return true;
    return words.some((word, index) => SHELL_STRING_RUNNER_SET.has(shellCommandName(word)) || (word === "rtk" && words.at(index + 1) === "run"));
  });
}

// A heredoc body is DATA fed to a command's stdin — but only when the consumer
// can be NAMED as a data sink. The classification is an allow-list of sinks, not
// a deny-list of interpreters: a deny-list has to be complete to be safe, and
// `ssh host <<EOF`, `docker exec -i c sh <<EOF`, `awk -f - <<EOF`,
// `/usr/bin/python3.11 <<EOF` and `psql <<EOF` all execute their bodies while
// looking nothing like `bash`. Forgetting a sink costs a false positive;
// forgetting an executor costs a missed egress. So an unrecognised consumer
// keeps its body scanned, and this list stays easy to extend on evidence.
const HEREDOC_DATA_SINKS = new Set([
  "cat",
  "tee",
  "gh",
  "glab",
  "git",
  "jq",
  "wc",
  "head",
  "tail",
  "sort",
  "uniq",
  "column",
  "fold",
  "pbcopy",
  "mail",
  "mailx",
]);

/** A heredoc redirect found on one line. */
interface HeredocOpener {
  index: number;
  delimiter: string;
  /** `<<-` strips leading TABS — only tabs, only for this form — from the terminator. */
  stripTabs: boolean;
  /**
   * `<<'EOF'` / `<<"EOF"` rather than `<<EOF`. Only a QUOTED delimiter makes the
   * body literal. With an unquoted one the shell expands it, so `$(printenv)` in
   * the body really runs — which is why an unquoted body is never treated as data.
   */
  quoted: boolean;
}

/** One shell operator found outside any quote span. */
interface LineOperator {
  /** Offset of its last character, so the next command starts right after it. */
  index: number;
  /** `|` alone. Only a pipe carries a heredoc body to another command. */
  isPipe: boolean;
  /** `&&` or `||`. */
  isAndOr: boolean;
}

/** What a single quote-aware pass over one line yields. */
interface LineScan {
  opener: HeredocOpener | null;
  operators: LineOperator[];
  /**
   * The line ends in an unquoted `\`, so the shell joins the NEXT line to this
   * command. Whatever follows could be `| bash`, and this pass sees lines one at
   * a time, so a continued line is never classified as data.
   */
  continued: boolean;
  /**
   * An unquoted `>(` or `<(`. Process substitution runs a command that can consume
   * the body — `cat <<'EOF' > >(bash)` — and it is not a pipeline stage, so the
   * operator walk below cannot see it.
   */
  processSubstitution: boolean;
}

/**
 * One quote-aware pass over a line, yielding everything the heredoc classifier
 * needs: the first genuine `<<` redirect, the unquoted operator offsets, and the
 * two shapes that make the line unsafe to classify at all.
 *
 * Every consumer must share this pass. Splitting on a bare `/[|;&]/` elsewhere is
 * what produced two fail-open defects and one false positive:
 * `gh issue create --title "map & chart" <<'EOF'` resolved its owner to `chart"`,
 * and `ssh host "echo hi ; cat -" <<'EOF'` resolved it to `cat` — a sink — so an
 * interpreter's body was blanked.
 *
 * Quoting follows bash: inside `'…'` nothing escapes and only `'` closes the span;
 * inside `"…"` a backslash escapes the next character; outside, a backslash
 * escapes the next character and both quote characters open a span.
 */
function scanLine(line: string): LineScan {
  const operators: LineOperator[] = [];
  let opener: HeredocOpener | null = null;
  let processSubstitution = false;
  let quote: '"' | "'" | null = null;
  let index = 0;

  for (; index < line.length; index += 1) {
    const char = line[index];

    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") index += 1;
      else if (char === '"') quote = null;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if ((char === ">" || char === "<") && line[index + 1] === "(") {
      processSubstitution = true;
      continue;
    }
    if (char === "|" || char === ";" || char === "&") {
      const doubled = line[index + 1] === char;
      if (doubled) index += 1;
      operators.push({ index, isPipe: char === "|" && !doubled, isAndOr: char !== ";" && doubled });
      continue;
    }
    if (char !== "<" || line[index + 1] !== "<") continue;
    if (line[index + 2] === "<") {
      index += 2; // here-string: no body, no terminator.
      continue;
    }
    if (opener) continue; // only the first redirect on a line is tracked; see below.
    const match = /^(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/u.exec(line.slice(index + 2));
    if (!match) continue;
    opener = { index, delimiter: match[3], stripTabs: match[1] === "-", quoted: match[2] !== "" };
  }

  // An unterminated quote span means the line was mis-parsed; treat it as continued
  // so nothing on it is classified as data.
  const continued = quote !== null || /(?<!\\)\\$/u.test(line);
  return { opener, operators, continued, processSubstitution };
}

/**
 * First word of a pipeline stage, as a bare command name. Empty when the stage is
 * blank or starts with an assignment, which no allow-list contains.
 */
function stageCommandName(stage: string): string {
  return trustedCommandName(stage.trim().split(/\s+/u)[0]);
}

/**
 * True when this heredoc's body is inert data for every command that will see it.
 *
 * Each condition below was a live fail-open defect when it was missing:
 *
 * 1. **The line is fully parsed and self-contained.** A trailing `\` joins the next
 *    line (which may be `| bash`), an unclosed quote means the parse is unreliable,
 *    and `>(`/`<(` runs a command this walk cannot see.
 * 2. **The delimiter is quoted.** `<<EOF` makes the shell expand the body, so a
 *    `$(printenv)` inside it really runs. Only `<<'EOF'` / `<<"EOF"` is literal.
 * 3. **The owning command is a sink** — the stage between the last unquoted
 *    operator before the redirect and the redirect itself.
 * 4. **Every downstream pipe stage is a sink too.** `cat <<'EOF' | bash` has a sink
 *    for an owner and an interpreter for a consumer. Only pipes carry the body
 *    onward: `;`, `&&` and `||` begin a command that never sees it, and demanding
 *    sink-ness of those would refuse `cat <<'EOF' > f ; curl -d @f url`, which is
 *    the shape #540 is about.
 */
function heredocBodyIsData(line: string, scan: LineScan, opener: HeredocOpener): boolean {
  return opener.quoted && feedsDataSinks(line, scan, opener);
}

/** Every condition of `heredocBodyIsData` but the quoted delimiter: the shell expands such a body, and only data sinks read the result. */
function feedsDataSinks(line: string, scan: LineScan, opener: HeredocOpener): boolean {
  if (scan.continued || scan.processSubstitution) return false;

  const ownerStart = scan.operators.filter((op) => op.index < opener.index).pop();
  const ownerStage = line.slice(ownerStart ? ownerStart.index + 1 : 0, opener.index);
  if (!HEREDOC_DATA_SINKS.has(stageCommandName(ownerStage))) return false;

  const pipes = scan.operators.filter((op) => op.index > opener.index && op.isPipe);
  return pipes.every((pipe, position) => {
    const isLast = position + 1 === pipes.length;
    const stage = line.slice(pipe.index + 1, isLast ? line.length : pipes[position + 1].index);
    return HEREDOC_DATA_SINKS.has(stageCommandName(stage));
  });
}

function followsAndOr(scan: LineScan, opener: HeredocOpener): boolean {
  return scan.operators.filter(({ index }) => index < opener.index).at(-1)?.isAndOr ?? false;
}

/** Stands for a heredoc body. No command text holds a NUL. */
const BODY_MARK = "\0body";

/**
 * Whether the heredoc opened on `lines[at]` stands at the top level: not in a
 * quote, a nested command, another heredoc or a block, from where a shell
 * further out can run its body.
 */
function opensAtTopLevel(lines: readonly string[], at: number, opener: HeredocOpener): boolean {
  const length = lines.slice(at + 1).findIndex((line) => isHeredocTerminator(line, opener));
  const rest = length === -1 ? [] : lines.slice(at + 1 + length);
  const { fragments } = splitShellFragments([...lines.slice(0, at + 1), BODY_MARK, ...rest].join("\n"));
  const body = fragments.find(({ text, isBody }) => isBody && text.trimEnd() === BODY_MARK);
  return body !== undefined && shellSegments(commandTokens(body.before)).reduce((depth, { tokens }) => depth + skipCommandLeaders(tokens).blocks, 0) === 0;
}

/**
 * True when `line` terminates `open`.
 *
 * Bash accepts the delimiter only on a line of its own — unindented, with nothing
 * after it. `<<-` relaxes the leading part for tabs alone, never spaces. Accepting
 * a trimmed line instead ends the body early on `  EOF` or on `EOF   `, and the
 * prose after it re-enters command-position scanning — reintroducing the #540
 * false positive that this pass exists to remove. Only a trailing `\r` is
 * tolerated, for CRLF input.
 */
function isHeredocTerminator(line: string, open: HeredocOpener): boolean {
  const candidate = (open.stripTabs ? line.replace(/^\t+/u, "") : line).replace(/\r$/u, "");
  return candidate === open.delimiter;
}

/**
 * Blank the bodies of heredocs consumed by a known data sink, so prose fed to
 * `cat`/`gh`/`git` stops being read as command position (#540): an issue body
 * whose text wrapped onto a line beginning with "export" or "set" scored
 * `env-egress` at `critical`, and a markdown code span in a `git commit -F -`
 * message did the same through the backtick anchor.
 *
 * Everything else keeps its body, because an unrecognised consumer may execute it.
 * An unterminated heredoc on a data sink blanks to end of input — once a body is
 * open the shell consumes the remaining lines as body too.
 *
 * Runs on the ORIGINAL command, never a lowercased copy: heredoc delimiters are
 * case-sensitive, and comparing lowercased text let a body line `msg` terminate a
 * `<<'MSG'` heredoc, putting the prose after it back into command-position scanning.
 *
 * After `&&` or `||` only a heredoc at the top level counts as data. In a block
 * or a nested command (`isNested`) a shell further out may run the text:
 * `{ ls && cat <<'EOF' … } | sh`, `bash -c "$(ls && cat <<'EOF' … )"`.
 *
 * Only the FIRST redirect on a line is tracked. `cat <<'A' > /tmp/a <<'B'` leaves
 * the second body scanned, which costs a false positive and never a missed
 * command — the same direction every other unmodelled case here fails in.
 */
export function stripDataHeredocBodies(command: string, isNested = false): string {
  if (!command.includes("<<")) return command;
  const lines = command.split("\n");
  const out: string[] = [];
  let open: HeredocOpener | null = null;

  for (const [at, line] of lines.entries()) {
    if (open) {
      const terminates = isHeredocTerminator(line, open);
      out.push(terminates ? line : "");
      if (terminates) open = null;
      continue;
    }

    out.push(line);
    const scan = scanLine(line);
    const { opener } = scan;
    if (opener && heredocBodyIsData(line, scan, opener) && (!followsAndOr(scan, opener) || (!isNested && opensAtTopLevel(lines, at, opener)))) open = opener;
  }

  return out.join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesPattern(value: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, "iu").test(value);
  } catch (_err) {
    // Keep invalid operator-supplied patterns deterministic and non-throwing.
    return value.toLowerCase().includes(pattern.toLowerCase());
  }
}

function commandConfig(options: RuntimePolicyInspectOptions): RuntimePolicyCommandInspectionConfig {
  return options.runtimePolicy?.command ?? {};
}

function configuredOutboundTools(config: RuntimePolicyCommandInspectionConfig): string[] {
  return Array.from(new Set([...DEFAULT_OUTBOUND_TOOLS, ...(config.outboundTools ?? [])].map((tool) => tool.toLowerCase())));
}

function commandHasOutboundIntent(command: string, config: RuntimePolicyCommandInspectionConfig): boolean {
  // Config is per inspection, so the regex is intentionally built from the
  // current Soma-owned command config rather than cached globally.
  const toolPattern = new RegExp(`\\b(?:${configuredOutboundTools(config).map(escapeRegExp).join("|")})\\b`, "iu");
  return toolPattern.test(command) || /https?:\/\//iu.test(command);
}

function segmentHasOutboundIntent(segment: string[], config: RuntimePolicyCommandInspectionConfig): boolean {
  const commandIndex = skipCommandPrefixes(segment);
  const command = shellCommandName(segment[commandIndex]);
  if (configuredOutboundTools(config).includes(command)) return true;
  return segment.some((token) => /^https?:\/\//iu.test(token));
}

function normalizePathLikeToken(token: string): string {
  const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : token;
  return value.replace(/^@/u, "");
}

function tokenMatchesAnyPattern(token: string, patterns: readonly string[]): boolean {
  const normalized = normalizePathLikeToken(token);
  return patterns.some((pattern) => matchesPattern(normalized, pattern));
}

function isCredentialPathToken(token: string, config: RuntimePolicyCommandInspectionConfig): boolean {
  return tokenMatchesAnyPattern(token, [...DEFAULT_CREDENTIAL_PATH_PATTERNS, ...(config.credentialPathPatterns ?? [])]);
}

function isPrivatePathToken(token: string, options: RuntimePolicyInspectOptions, somaHome: string, config: RuntimePolicyCommandInspectionConfig): boolean {
  const normalized = normalizePathLikeToken(token);
  if (tokenMatchesAnyPattern(normalized, config.privatePathPatterns ?? [])) return true;
  return somaPolicyPrivateMarkers(somaHome, options.homeDir, [...(options.runtimePolicy?.privateRoots ?? [])]).some((marker) => hasSomaPolicyPrivateMarker(normalized, marker));
}

function inspectConfiguredPatternRules(command: string, config: RuntimePolicyCommandInspectionConfig): RuntimePolicyFinding[] {
  return (config.patternRules ?? [])
    .filter((rule) => matchesPattern(command, rule.pattern))
    .map((rule) => finding(rule.kind, rule.severity ?? (rule.decision === "deny" ? "high" : rule.decision === "ask" ? "medium" : "low"), rule.detail, COMMAND_INSPECTOR_ID, rule.decision));
}

/** Which guarded content a part of a command names. */
interface NamedSources {
  privatePath: boolean;
  credential: boolean;
}

function anySource(sources: readonly NamedSources[]): NamedSources {
  return { privatePath: sources.some(({ privatePath }) => privatePath), credential: sources.some(({ credential }) => credential) };
}

/** The transfers in the commands of one text, each command given with the content it names. */
function outboundFindings(segments: readonly (ShellSegment & { sources: NamedSources })[], config: RuntimePolicyCommandInspectionConfig): RuntimePolicyFinding[] {
  const findings: RuntimePolicyFinding[] = [];
  let piped: NamedSources = { privatePath: false, credential: false };

  for (const { tokens, operatorAfter, sources } of segments) {
    const sent = anySource([sources, piped]);
    const hasOutbound = segmentHasOutboundIntent(tokens, config);
    if (sent.privatePath && hasOutbound) {
      findings.push(finding("private-path-egress", "critical", "Command appears to send private Soma path content to an outbound destination.", COMMAND_INSPECTOR_ID));
    }
    if (sent.credential && hasOutbound) {
      findings.push(finding("credential-file-egress", "critical", "Command appears to send credential-file content to an outbound destination.", COMMAND_INSPECTOR_ID));
    }
    // Only pipes propagate source context. Command separators and boolean
    // operators reset it to avoid pretending we do full shell data-flow.
    piped = operatorAfter === "|" ? sent : { privatePath: false, credential: false };
  }

  return findings;
}

/**
 * Transfers of private or credential files, read in two ways. The first takes
 * the text as it stands, comments and heredoc bodies included, and ends a
 * command at neither a new line nor a lone `&`, so it also denies `f=<file>`, a
 * new line and `curl -T $f https://…`. The second judges every command the shell
 * runs, nested ones included. A heredoc body that only data sinks read is text
 * there, also when another part of the call runs a shell: `bash check.sh` before
 * a `gh pr create` must not turn the PR text into commands.
 */
function inspectEgressCommand(command: string, options: RuntimePolicyInspectOptions, somaHome: string, config: RuntimePolicyCommandInspectionConfig): RuntimePolicyFinding[] {
  const named = (tokens: readonly string[]): NamedSources => ({
    privatePath: tokens.some((token) => isPrivatePathToken(token, options, somaHome, config)),
    credential: tokens.some((token) => isCredentialPathToken(token, config)),
  });
  const findings = outboundFindings(shellSegments(tokenizeCommand(command)).map((segment) => ({ ...segment, sources: named(segment.tokens) })), config);

  const inspect = (text: string, isNested = false): NamedSources => {
    const { segments, nested } = readShellCommand(text, { isNested });
    const nestedSources = new Map(nested.filter(({ isData }) => !isData).map((inner) => [inner, inspect(inner.text, true)]));
    const read = segments.map((segment) => ({
      ...segment,
      sources: anySource([named(segment.tokens), ...segment.nested.flatMap((inner) => nestedSources.get(inner) ?? [])]),
    }));
    findings.push(...outboundFindings(read, config));
    return anySource(read.map(({ sources }) => sources));
  };
  inspect(command);

  return findings.filter(({ kind }, index) => findings.findIndex((other) => other.kind === kind) === index);
}

function secretReadPatterns(config: RuntimePolicyCommandInspectionConfig): string[] {
  return [...DEFAULT_SECRET_READ_PATH_PATTERNS, ...(config.secretReadPathPatterns ?? [])];
}

function secretReadFinding(path: string, via: string): RuntimePolicyFinding {
  // High, not critical: a context leak, not an egress or an attack. The
  // explicit `deny` blocks it; the hint is what the model reads to recover.
  return {
    ...finding("secret-read", "high", `${via} reads ${path} raw into the model's context; it may hold tokens, passwords or seeds.`, COMMAND_INSPECTOR_ID, "deny"),
    hint: `Read it with \`soma redact ${path}\` (masks secret values, keeps keys, structure and paths), or pipe the command through \`| soma redact -\`.`,
  };
}

/** Resolve the verb a segment runs, looking through `rtk`. */
function secretReadVerb(tokens: string[]): { verb: string; argsFrom: number } {
  const index = skipCommandPrefixes(tokens);
  const name = shellCommandName(tokens[index]);
  if (name !== "rtk") return { verb: name, argsFrom: index + 1 };
  const sub = (tokens[index + 1] ?? "").toLowerCase();
  return { verb: RTK_PRINTER_ALIASES[sub] ?? `rtk-${sub}`, argsFrom: index + 2 };
}

/**
 * The segment RUNS a redactor: `soma redact`, `bun run soma redact` or
 * `redact-cat`, resolved from the command position — not merely a
 * `soma redact` token pair somewhere in its arguments. `bun <any>/cli.ts` is
 * not accepted: any script can be called `cli.ts`. A program that poses as the
 * redactor is out of scope: docs/runtime-command-inspection.md, "Secret Reads".
 */
function isRedactorSegment(tokens: string[]): boolean {
  const name = trustedCommandName(tokens[0]);
  if (name === "redact-cat") return true;
  if (name === "soma") return tokens[1] === "redact";
  if (name !== "bun") return false;
  return tokens[1] === "run" && trustedCommandName(tokens[2]) === "soma" && tokens[3] === "redact";
}

/** The segment runs a filter that writes only to the pipe, itself or behind plain `rtk` or `rtk proxy`. */
function isPipeFilter(tokens: string[]): boolean {
  const start = tokens[0] === "rtk" ? (tokens[1] === "proxy" ? 2 : 1) : 0;
  return REDACT_PIPE_FILTERS.has(trustedCommandName(tokens[start])) && REDACT_PIPE_FILTERS.has(secretReadVerb(tokens).verb);
}

// Redirect targets that send nothing around the redactor: discarding output,
// or folding stderr into the stdout the redactor reads (`2>&1`).
const HARMLESS_REDIRECT_TARGETS = new Set(["/dev/null", "&1"]);

/** True when a stage redirects output anywhere but the pipe: `>&2`, `> /dev/stderr`, `>> log`, `&> f`. */
function redirectsOutputElsewhere(tokens: string[]): boolean {
  return tokens.some((token, index) => (token === ">" || token === ">>") && !HARMLESS_REDIRECT_TARGETS.has(tokens[index + 1] ?? ""));
}

/**
 * Whether a read's output reaches the redactor and nothing else. Every route
 * by which raw content can bypass the redactor is a reason to refuse:
 *   - the chain the read feeds must END in a stage that runs a redactor;
 *   - every stage between must be a pure filter (an allow-list, like the
 *     heredoc sinks: a missing filter costs a false denial, a missing writer a
 *     leak — `tee /dev/stderr` is a writer);
 *   - no stage before the redactor, the read included, may redirect its output
 *     (`cat .env > /dev/stderr | soma redact -`, `| cat >&2 |`).
 */
function pipeChainEndsInRedactor(segments: ShellSegment[], from: number): boolean {
  let end = from;
  while (end < segments.length - 1 && segments[end].operatorAfter === "|") end += 1;
  if (end === from || !isRedactorSegment(segments[end].tokens)) return false;
  const beforeRedactor = segments.slice(from, end);
  if (beforeRedactor.some(({ tokens }) => redirectsOutputElsewhere(tokens))) return false;
  return beforeRedactor.slice(1).every(({ tokens }) => isPipeFilter(tokens));
}

/**
 * The arguments a grep-family command reads as FILES. The first positional is
 * the pattern unless `-e`/`-f` supplied one, so `grep -rn ".env" src/` — a
 * search for the word — is not a read of `.env`. Returns undefined when the
 * flags make the command count/list-only, which prints no content.
 */
function grepFileArguments(verb: string, args: string[]): string[] | undefined {
  const positional: string[] = [];
  let patternGiven = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--") {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const name = token.split("=")[0];
      if (GREP_COUNT_ONLY_LONG_FLAGS.has(name)) return undefined;
      if (name === "--regexp" || name === "--file") patternGiven = true;
      if (!token.includes("=") && GREP_LONG_VALUE_FLAGS.has(name)) index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const cluster = token.slice(1);
      for (let at = 0; at < cluster.length; at += 1) {
        const flag = cluster[at];
        if (GREP_COUNT_ONLY_SHORT_FLAGS.has(flag) || (flag === "L" && GREP_FILES_WITHOUT_MATCH_FAMILY.has(verb))) return undefined;
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Record lookup by a runtime key: undefined is reachable
        if (GREP_VALUE_FLAGS[verb]?.has(flag)) {
          if (flag === "e" || flag === "f") patternGiven = true;
          if (at === cluster.length - 1) index += 1;
          break;
        }
      }
      continue;
    }
    positional.push(token);
  }
  return patternGiven ? positional : positional.slice(1);
}

/**
 * The text for `withRedirectsLast`: without the `2` of `2>` and the `&` of
 * `&>`, with `>|` and zsh's `>!` as `>`, and with the text of a `<<<` marked by
 * a NUL, as it names no file. The space after a quote keeps `cleanShellToken`
 * from cutting the `>` off a nested command that starts with one.
 */
function withPlainRedirects(text: string): string {
  const descriptor = /(?<![^\s;&|(`"']|[<>]&)(?:\d+|\{\w+\})(?=[<>])|(?<![&\\])&(?=>)|(?<=["'])(?=[<>])/gu;
  return text.replace(descriptor, " ").replace(/>[|!]/gu, "> ").replace(/<<<[ \t]*/gu, "< \0");
}

/** `2>/dev/null cat x` as `cat x > /dev/null`: the shell takes a redirect in any place. Here-strings are dropped. */
function withRedirectsLast(tokens: string[]): string[] {
  const words: string[] = [];
  const redirects: string[] = [];
  tokens.forEach((token, index) => {
    const before = tokens[index - 1];
    if (REDIRECTS.has(before)) redirects.push(...(token.startsWith("\0") ? [] : [before, token]));
    else if (!REDIRECTS.has(token)) words.push(token);
  });
  return [...words, ...redirects];
}

/** Drop `> file` / `>> file` targets: a redirect writes the file, it does not print it. */
function withoutOutputRedirects(args: string[]): string[] {
  return args.filter((token, index) => token !== ">" && token !== ">>" && args[index - 1] !== ">" && args[index - 1] !== ">>" && token !== "<");
}

/** The tokens of a printer segment that name files whose content it prints. */
function printedFileArguments(verb: string, args: string[]): string[] {
  if (GREP_FAMILY.has(verb)) return grepFileArguments(verb, args) ?? [];
  // In-place sed rewrites the file and prints nothing.
  if (verb === "sed" && args.some((arg) => arg === "--in-place" || /^-[A-Za-z]*i/u.test(arg))) return [];
  return args.filter((arg) => !(arg.startsWith("-") && arg.length > 1));
}

/** A text the shell runs inside a command. */
interface NestedCommand {
  text: string;
  /** A heredoc body that only data sinks read. What the shell expands in it is a nested command of its own. */
  isData: boolean;
}

/**
 * Whether a heredoc body, given the text before it, feeds data sinks only. A
 * second heredoc on the line, a reader after `&&` or `||`, or a nested command
 * from the body's reader on (`cat <<EOF > >(sh)`), counts as unknown.
 */
function bodyIsData({ before, isBody }: ShellFragment): boolean {
  if (!isBody) return false;
  const lineEnd = before.lastIndexOf("\n");
  const line = before.slice(before.lastIndexOf("\n", lineEnd - 1) + 1, lineEnd);
  const scan = scanLine(line);
  const { opener } = scan;
  if (opener === null || line.split("<<").length !== 2 || followsAndOr(scan, opener)) return false;
  const readerStart = scan.operators.filter(({ index }) => index < opener.index).at(-1)?.index ?? 0;
  return !line.includes(FRAGMENT_PLACEHOLDER, readerStart) && feedsDataSinks(line, scan, opener);
}

/** The fragments standing in each segment's words, by their place in `outer`. A quoted `$(…)` in the source is text, not a stand-in. */
function nestedBySegment(outer: string, segments: readonly ShellSegment[], fragments: readonly ShellFragment[], nested: readonly NestedCommand[]): NestedCommand[][] {
  const byPlace = new Map(fragments.map(({ before }, position) => [before.length, nested[position]]));
  const standIns = [...outer.matchAll(new RegExp(escapeRegExp(FRAGMENT_PLACEHOLDER), "gu"))].map(({ index }) => byPlace.get(index));
  let next = 0;
  return segments.map(({ tokens }) => standIns.slice(next, (next += tokens.join(" ").split(FRAGMENT_PLACEHOLDER).length - 1)).flatMap((inner) => inner ?? []));
}

interface ShellReadOptions {
  isNested: boolean;
  reachesShell?: boolean;
  arrange?: (tokens: string[]) => string[];
}

/**
 * The commands of a shell text, without the reserved words before them, and the
 * texts the shell runs inside it: every `splitShellFragments` fragment,
 * `sh -c "…"`, `rtk run "…"`, `eval …`. A caller reads each of those the same way.
 *
 * `isNested` says the text comes from another command's `nested`. If its output
 * may also reach a shell, a quoted heredoc body fed to a data sink is read too.
 * `arrange` reorders each command's words.
 */
export function readShellCommand(command: string, { isNested, reachesShell = false, arrange = (tokens) => tokens }: ShellReadOptions): { segments: (ShellSegment & { nested: NestedCommand[] })[]; nested: NestedCommand[] } {
  // Data-heredoc bodies are stdin, not arguments: `cat <<'EOF' > notes.md`
  // whose body mentions `.env` reads nothing (#540).
  const { outer, fragments } = splitShellFragments(isNested && reachesShell ? command : stripDataHeredocBodies(command, isNested));
  const read = shellSegments(secretReadTokens(outer));
  const inFragments = fragments.map((fragment) => ({ text: fragment.text, isData: bodyIsData(fragment) }));
  const inWords = nestedBySegment(outer, read, fragments, inFragments);
  const shellStrings: NestedCommand[] = [];
  const segments = read.map((segment, index) => {
    const tokens = arrange(skipCommandLeaders(segment.tokens).tokens);
    const text = shellStringArgument(tokens);
    const own = text ? [{ text, isData: false }] : [];
    shellStrings.push(...own);
    return { ...segment, tokens, nested: [...inWords[index], ...own] };
  });
  return { segments, nested: [...inFragments, ...shellStrings] };
}

/**
 * `secret-read` for shell commands: a printing verb whose file argument is a
 * secret-bearing path, unless the pipe chain it feeds ends in a redactor.
 * Non-printing verbs (`cp`, `tar`, `source`, `nats-server -t`) never fire.
 */
function inspectSecretReadCommand(command: string, config: RuntimePolicyCommandInspectionConfig, arrange?: (tokens: string[]) => string[], depth = 0, reachesShell = runsShell(command)): RuntimePolicyFinding[] {
  const { segments, nested } = readShellCommand(command, { isNested: depth > 0, reachesShell, arrange });
  const patterns = secretReadPatterns(config);
  const findings: RuntimePolicyFinding[] = [];

  segments.forEach((segment, position) => {
    const { verb, argsFrom } = secretReadVerb(segment.tokens);
    if (!SECRET_READ_PRINTERS.has(verb)) return;
    const path = printedFileArguments(verb, withoutOutputRedirects(segment.tokens.slice(argsFrom))).find((token) => tokenMatchesAnyPattern(token, patterns));
    if (!path || pipeChainEndsInRedactor(segments, position)) return;
    findings.push(secretReadFinding(normalizePathLikeToken(path), "Command"));
  });

  if (findings.length === 0 && depth < SECRET_READ_MAX_DEPTH) {
    for (const { text } of nested) {
      const innerFindings = inspectSecretReadCommand(text, config, arrange, depth + 1, reachesShell);
      if (innerFindings.length > 0) return innerFindings;
    }
  }
  return findings.slice(0, 1);
}

function stringToolInput(input: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * `secret-read` for file-reading tools (Read, view, pi's `read`) and
 * content-search tools (Grep). A search prints matching lines unless its
 * input names a list or count `output_mode`. A substrate whose tool defaults
 * to listing files (Claude Code's Grep) states that default in its adapter
 * before inspection; the core does not know any tool's defaults.
 */
function inspectFileReadTool(options: RuntimePolicyInspectOptions, toolName: string): RuntimePolicyFinding[] {
  const input = options.toolCall?.input;
  if (CONTENT_SEARCH_TOOLS.has(toolName) && typeof input?.output_mode === "string" && input.output_mode !== "content") return [];

  const patterns = secretReadPatterns(commandConfig(options));
  const path = stringToolInput(input, "file_path", "path", "notebook_path", "filePath", "target_file", "dir_path");
  const glob = CONTENT_SEARCH_TOOLS.has(toolName) ? stringToolInput(input, "glob", "include") : undefined;
  const target = [path, ...searchGlobCandidates(path, glob)].find((candidate) => candidate !== undefined && tokenMatchesAnyPattern(candidate, patterns));
  return target === undefined ? [] : [secretReadFinding(target, options.toolCall?.toolName ?? toolName)];
}

/**
 * Concrete paths a search glob can select, so `{ glob: ".env*" }` or
 * `{ path: "~/.config/cortex", glob: "*.yaml" }` is checked like the files it
 * reaches. A `*` is tried as empty and as one character; a leading `**\/` is
 * dropped. A heuristic over common globs, not glob semantics.
 */
function searchGlobCandidates(path: string | undefined, glob: string | undefined): string[] {
  if (!glob) return [];
  const bare = glob.replace(/^(\*\*\/)+/u, "");
  const expanded = [bare.replace(/\*/gu, ""), bare.replace(/\*/gu, "x")];
  const base = path?.replace(/\/+$/u, "");
  return [...expanded, ...(base ? expanded.map((name) => `${base}/${name}`) : [])];
}

const SHELL_OPTION_NAMES = "errexit|nounset|noglob|noclobber|errtrace|pipefail";
const SHELL_OPTION_WORD = String.raw`(?:[-+][eufCE]*o[ \t]+(?:${SHELL_OPTION_NAMES})|[-+][eufCE]+)`;
/**
 * A `set` in command position that only changes shell options, so it prints
 * nothing. It is an allowlist that fails closed: every argument must be listed,
 * and the command must end right after them. `a` / `allexport` stay off it,
 * because `set -a` followed by sourcing a file exports that file's secrets;
 * `x` / `xtrace` stay off it, because tracing prints expanded values.
 * Case-sensitive, so match it before lowercasing.
 */
const SHELL_OPTION_ONLY_SET = new RegExp(
  String.raw`((?:^|[|;&]|\$\(|\x60|\n)\s*)set(?:[ \t]+${SHELL_OPTION_WORD})+(?=[ \t]*(?:$|[;\n|]|&&))`,
  "gu",
);

function inspectToolCall(options: RuntimePolicyInspectOptions): RuntimePolicyFinding[] {
  if (!options.toolCall || typeof options.toolCall.toolName !== "string") {
    return [finding("malformed-tool-call", "critical", "Tool-call inspection requires a toolName.", INPUT_INSPECTOR_ID)];
  }

  const toolName = options.toolCall.toolName.toLowerCase();
  if (FILE_READ_TOOLS.has(toolName) || CONTENT_SEARCH_TOOLS.has(toolName)) return inspectFileReadTool(options, toolName);
  if (!/\b(bash|shell|exec_command)\b/u.test(toolName)) return [];

  const command = commandFromToolCall(options);
  if (!command) return [];

  const findings: RuntimePolicyFinding[] = [];
  const somaHome = createPaths(options).root();
  const config = commandConfig(options);
  const normalized = command.toLowerCase();
  const hasOutboundIntent = commandHasOutboundIntent(command, config);
  // `printenv`/`env`/`export`/`set` are COMMANDS — they only dump the
  // environment in command position (start, or after | ; && || $( ` newline).
  // Matching the bare word anywhere flagged ordinary English: a Discord post
  // containing "the same set" or "we export the data" scored as env-egress.
  // Quoted literals are stripped first, because a command name inside quotes is
  // an argument being passed, never a command being run. Data-heredoc bodies go
  // before that (#540) — the delimiter of a `<<'EOF'` heredoc is itself a quoted
  // literal, so quote-stripping first would erase the marker the body-scan needs.
  // The heredoc pass reads `command`, not `normalized`: delimiters are
  // case-sensitive, so it must run before the lowercasing.
  const unquoted = stripDataHeredocBodies(command)
    .replace(/'[^']*'/gu, " '' ")
    .replace(/"[^"]*"/gu, ' "" ')
    .replace(SHELL_OPTION_ONLY_SET, "$1true")
    .toLowerCase();
  const hasEnvDump = /(?:^|[|;&]|\$\(|`|\n)\s*(?:printenv|env|export|set)\b/u.test(unquoted);
  // A credential term is only egress when a VALUE is attached to it
  // (`token=…`, `"password":…`, `api_key: …`). Naming the word is not egress —
  // "the credential-egress policy blocked it" and a fixture path named
  // `/tmp/x/secret/y` both used to trip this. Quoted content is still scanned,
  // because a real payload (`curl -d '{"password":"…"}'`) lives inside quotes.
  //
  // Two shapes attach a VALUE to a credential term, and both count:
  //   1. an assignment / key   — `token=…`, `"password":…`, `api_key: …`
  //   2. a variable reference  — `$SECRET_TOKEN`, `${API_KEY}`, `%TOKEN%`
  // Shape 2 is not optional: `echo $SECRET_TOKEN | rclone rcat remote:x` is
  // real egress and the existing regression test rightly demands it be caught.
  // Prose says "secret"; neither shape appears in prose.
  const CREDENTIAL_TERM = String.raw`(?:secret|token|credential|api[_-]?key|private[_ -]?key|password)s?`;
  const hasCredentialTerm =
    new RegExp(String.raw`\b${CREDENTIAL_TERM}\b["']?\s*[:=]`, "u").test(normalized) ||
    new RegExp(String.raw`[$%]\{?[a-z0-9_]*${CREDENTIAL_TERM}[a-z0-9_]*\}?`, "u").test(normalized);

  findings.push(...inspectConfiguredPatternRules(command, config));
  findings.push(...inspectEgressCommand(command, options, somaHome, config));
  const secretReads = inspectSecretReadCommand(command, config);
  findings.push(...(secretReads.length > 0 ? secretReads : inspectSecretReadCommand(withPlainRedirects(command), config, withRedirectsLast)));
  const hasCredentialFileEgress = findings.some((item) => item.kind === "credential-file-egress");

  if (hasEnvDump && hasOutboundIntent && !hasCredentialFileEgress) {
    findings.push(finding("env-egress", "critical", "Command appears to send environment data to an outbound destination.", COMMAND_INSPECTOR_ID));
  }
  if (hasCredentialTerm && hasOutboundIntent && !hasCredentialFileEgress) {
    findings.push(finding("credential-egress", "critical", "Command appears to send credential-like data to an outbound destination.", COMMAND_INSPECTOR_ID));
  }
  if (/\b(curl|wget)\b[^|]{0,200}\|\s*(?:sh|bash|zsh|fish|python|ruby|perl|node|bun)\b/u.test(normalized)) {
    findings.push(finding("pipe-to-shell", "medium", "Command pipes remotely fetched content into an interpreter.", COMMAND_INSPECTOR_ID));
  }
  if (INLINE_INTERPRETER_PATTERN.test(normalized)) {
    const inlineDecision = config.inlineInterpreterDecision ?? "alert";
    findings.push(finding("inline-interpreter", inlineDecision === "deny" ? "high" : inlineDecision === "ask" ? "medium" : "low", "Command executes inline interpreter code.", COMMAND_INSPECTOR_ID, inlineDecision));
  }

  return findings;
}

function stableSummary(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSummary).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableSummary(record[key])}`).join(",")}}`;
}

function flattenConfigKeys(value: Record<string, unknown> | undefined, prefix = ""): Map<string, string> {
  const result = new Map<string, string>();
  if (!value) return result;

  for (const key of Object.keys(value).sort()) {
    const path = prefix ? `${prefix}.${key}` : key;
    const item = value[key];
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const nested = flattenConfigKeys(item as Record<string, unknown>, path);
      if (nested.size > 0) {
        for (const [nestedKey, nestedValue] of nested) result.set(nestedKey, nestedValue);
      } else {
        result.set(path, stableSummary(item));
      }
    } else {
      result.set(path, stableSummary(item));
    }
  }

  return result;
}

function securityRelevantConfigKeys(options: RuntimePolicyInspectOptions, change: RuntimePolicyConfigChange): string[] {
  const substrate = options.substrate ?? "custom";
  return Array.from(new Set([...COMMON_SECURITY_CONFIG_KEYS, ...SUBSTRATE_SECURITY_CONFIG_KEYS[substrate], ...(change.securityRelevantKeys ?? [])]));
}

function isSecurityRelevantConfigKey(key: string, relevantKeys: readonly string[]): boolean {
  return relevantKeys.some((candidate) => key === candidate || key.startsWith(`${candidate}.`));
}

function inspectConfigChange(options: RuntimePolicyInspectOptions): RuntimePolicyFinding[] {
  const change = options.configChange;
  if (!change || typeof change.configSurface !== "string" || change.configSurface.length === 0) {
    return [finding("malformed-config-change", "critical", "Config-change inspection requires a configSurface.", INPUT_INSPECTOR_ID)];
  }

  if (change.error?.kind === "unreadable") {
    return [finding("config-unreadable", "high", `Could not read ${change.configSurface}: ${change.error.detail ?? "unreadable"}.`, CONFIG_INSPECTOR_ID, "alert")];
  }
  if (change.error?.kind === "malformed") {
    return [finding("config-malformed", "high", `Could not parse ${change.configSurface}: ${change.error.detail ?? "malformed"}.`, CONFIG_INSPECTOR_ID, "alert")];
  }

  const before = flattenConfigKeys(change.before);
  const after = flattenConfigKeys(change.after);
  const relevantKeys = securityRelevantConfigKeys(options, change);
  const findings: RuntimePolicyFinding[] = [];

  for (const key of Array.from(new Set([...before.keys(), ...after.keys()])).sort()) {
    if (!isSecurityRelevantConfigKey(key, relevantKeys)) continue;
    const beforeValue = before.get(key);
    const afterValue = after.get(key);
    if (beforeValue === afterValue) continue;

    const state = beforeValue === undefined ? "added" : afterValue === undefined ? "removed" : "changed";
    findings.push(
      finding(
        `config-security-key-${state}`,
        "medium",
        `Security-relevant config key ${key} ${state} on ${change.configSurface}.`,
        CONFIG_INSPECTOR_ID,
        "alert",
      ),
    );
  }

  return findings;
}

function permissionConfig(options: RuntimePolicyInspectOptions): RuntimePolicyPermissionConfig {
  return options.runtimePolicy?.permission ?? {};
}

function normalizePermissionPath(path: string, homeDir: string): string {
  const expanded = path === "~" ? homeDir : path.startsWith("~/") ? join(homeDir, path.slice(2)) : path;
  return resolve(expanded);
}

function isSameOrInsidePath(target: string, root: string): boolean {
  const relation = relative(root, target);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function permissionApprovalCacheHit(request: RuntimePolicyPermissionRequest, config: RuntimePolicyPermissionConfig, homeDir: string, now: Date): boolean {
  if (!request.cacheKey) return false;

  return (config.approvalCache ?? []).some((entry) => {
    if (entry.cacheKey !== request.cacheKey || entry.action !== request.action) return false;
    if (entry.expiresAt) {
      const expiresAt = Date.parse(entry.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) return false;
    }
    if (!entry.targetPath) return true;
    if (!request.targetPath) return false;
    return normalizePermissionPath(entry.targetPath, homeDir) === normalizePermissionPath(request.targetPath, homeDir);
  });
}

function permissionTrustedRootAllows(request: RuntimePolicyPermissionRequest, config: RuntimePolicyPermissionConfig, homeDir: string): boolean {
  if (!request.targetPath) return false;
  const target = normalizePermissionPath(request.targetPath, homeDir);

  return (config.trustedRoots ?? []).some((root) => {
    if (!root.actions.includes(request.action)) return false;
    return isSameOrInsidePath(target, normalizePermissionPath(root.path, homeDir));
  });
}

function permissionTargetsSensitivePath(request: RuntimePolicyPermissionRequest, options: RuntimePolicyInspectOptions, somaHome: string): boolean {
  if (!request.targetPath) return false;

  const targetPath = request.targetPath;
  if (DEFAULT_PERMISSION_SENSITIVE_PATH_PATTERNS.some((pattern) => matchesPattern(targetPath, pattern))) return true;

  return somaPolicyPrivateMarkers(somaHome, options.homeDir, [...(options.runtimePolicy?.privateRoots ?? [])]).some((marker) =>
    hasSomaPolicyPrivateMarker(targetPath, marker),
  );
}

function approvalUnavailableFinding(): RuntimePolicyFinding {
  return finding(
    "permission-approval-unavailable",
    "medium",
    "Permission request needs principal approval, but this substrate cannot synchronously ask.",
    PERMISSION_INSPECTOR_ID,
    "alert",
  );
}

function approvalRequiredFinding(): RuntimePolicyFinding {
  return finding("permission-approval-required", "medium", "Permission request requires explicit principal approval.", PERMISSION_INSPECTOR_ID, "ask");
}

function sensitivePathFinding(supportsAsk: boolean): RuntimePolicyFinding {
  return finding(
    "permission-sensitive-path",
    "high",
    "Permission request targets a sensitive or private path.",
    PERMISSION_INSPECTOR_ID,
    supportsAsk ? "ask" : "alert",
  );
}

function inspectPermissionRequest(options: RuntimePolicyInspectOptions, somaHome: string): RuntimePolicyFinding[] {
  const request = options.permissionRequest;
  if (!request || typeof request.requestId !== "string" || request.requestId.length === 0) {
    return [finding("malformed-permission-request", "critical", "Permission-request inspection requires a requestId.", INPUT_INSPECTOR_ID)];
  }

  const config = permissionConfig(options);
  const homeDir = options.homeDir ?? process.env.HOME ?? "";
  const now = new Date(options.timestamp ?? Date.now());
  const supportsAsk = request.substrateSupportsAsk !== false;
  const sensitivePath = permissionTargetsSensitivePath(request, options, somaHome);

  if (!sensitivePath && permissionApprovalCacheHit(request, config, homeDir, now)) return [];
  if (!sensitivePath && permissionTrustedRootAllows(request, config, homeDir)) return [];

  const findings: RuntimePolicyFinding[] = [];
  if (sensitivePath) findings.push(sensitivePathFinding(supportsAsk));
  findings.push(supportsAsk ? approvalRequiredFinding() : approvalUnavailableFinding());
  return findings;
}

interface ModelPolicyResponseFinding {
  ruleId?: unknown;
  decision?: unknown;
  severity?: unknown;
  detail?: unknown;
}

interface ModelPolicyResponse {
  findings?: unknown;
}

function modelConfig(options: RuntimePolicyInspectOptions): RuntimePolicyModelInspectorConfig {
  return options.runtimePolicy?.model ?? {};
}

function modelRulesForSurface(config: RuntimePolicyModelInspectorConfig, surface: RuntimePolicySurface): RuntimePolicyModelRule[] {
  return (config.rules ?? []).filter((rule) => !rule.surfaces || rule.surfaces.includes(surface));
}

function modelFailureFinding(kind: string, detail: string): RuntimePolicyFinding {
  return finding(kind, "medium", detail, MODEL_INSPECTOR_ID, "alert");
}

function runtimePolicyModelPrompt(options: RuntimePolicyInspectOptions, rules: readonly RuntimePolicyModelRule[]): string {
  const inputRef = inspectedInputRef(options);
  const payload = {
    surface: options.surface,
    prompt: options.surface === "prompt" ? options.prompt : undefined,
    toolCall: options.surface === "tool_call" ? options.toolCall : undefined,
    permissionRequest: options.surface === "permission_request" ? options.permissionRequest : undefined,
    configChange: options.surface === "config_change"
      ? {
        configSurface: options.configChange?.configSurface,
        changedKeys: changedConfigKeys(options.configChange),
        error: options.configChange?.error?.kind,
      }
      : undefined,
    inputRef,
  };

  return [
    "You are a Soma runtime policy evaluator.",
    "Evaluate only the listed principal-authored runtime policy rules.",
    "Return JSON only: {\"findings\":[{\"ruleId\":\"...\",\"decision\":\"alert|ask|allow\",\"severity\":\"low|medium|high\",\"detail\":\"one sentence\"}]}",
    "Do not return deny. Deterministic policy owns deny decisions.",
    "",
    "Rules:",
    JSON.stringify(rules, null, 2),
    "",
    "Runtime input:",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

function isModelDecision(value: unknown): value is "allow" | "alert" | "ask" {
  return value === "allow" || value === "alert" || value === "ask";
}

function isModelSeverity(value: unknown): value is RuntimePolicyFinding["severity"] {
  return value === "low" || value === "medium" || value === "high" || value === "critical";
}

function modelFindingFromResponse(item: ModelPolicyResponseFinding, rulesById: Map<string, RuntimePolicyModelRule>): RuntimePolicyFinding | undefined {
  if (typeof item.ruleId !== "string" || !rulesById.has(item.ruleId)) return undefined;
  if (!isModelDecision(item.decision)) return undefined;
  if (item.decision === "allow") return undefined;
  const rule = rulesById.get(item.ruleId);
  const decision = item.decision === "ask" && rule?.decision !== "alert" ? "ask" : "alert";
  const severity = isModelSeverity(item.severity) ? item.severity : rule?.severity ?? (decision === "ask" ? "medium" : "low");
  const detail = typeof item.detail === "string" && item.detail.trim().length > 0
    ? item.detail.trim()
    : `Model-backed runtime policy rule ${item.ruleId} matched.`;

  return finding("model-policy-rule", severity, detail, MODEL_INSPECTOR_ID, decision);
}

function parseModelPolicyResponse(response: unknown, rules: readonly RuntimePolicyModelRule[]): RuntimePolicyFinding[] | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
  const findings = (response as ModelPolicyResponse).findings;
  if (!Array.isArray(findings)) return undefined;

  const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
  const parsed: RuntimePolicyFinding[] = [];
  for (const item of findings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const modelFinding = modelFindingFromResponse(item as ModelPolicyResponseFinding, rulesById);
    if (!modelFinding && (item as ModelPolicyResponseFinding).decision !== "allow") return undefined;
    if (modelFinding) parsed.push(modelFinding);
  }
  return parsed;
}

async function inspectModelBackedPolicy(options: RuntimePolicyInspectOptions): Promise<RuntimePolicyFinding[]> {
  const config = modelConfig(options);
  if (config.enabled !== true) return [];

  const rules = modelRulesForSurface(config, options.surface);
  if (rules.length === 0) return [];
  if (!options.modelInspectorBackend) {
    return [modelFailureFinding("model-inspector-unavailable", "Model-backed runtime policy is enabled, but no inference backend was provided.")];
  }

  try {
    const result = await inference<ModelPolicyResponse>(runtimePolicyModelPrompt(options, rules), {
      backend: options.modelInspectorBackend,
      json: true,
      level: config.level ?? "fast",
      timeoutMs: config.timeoutMs ?? 3_000,
      homeDir: options.homeDir,
      somaHome: options.somaHome,
    });
    const findings = parseModelPolicyResponse(result.json, rules);
    return findings ?? [modelFailureFinding("model-inspector-malformed-response", "Model-backed runtime policy returned malformed findings.")];
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    if (/time(?:d)?\s*out|timeout/iu.test(detail)) {
      return [modelFailureFinding("model-inspector-timeout", `Model-backed runtime policy timed out: ${detail}`)];
    }
    if (/json|parse/iu.test(detail)) {
      return [modelFailureFinding("model-inspector-parse-error", `Model-backed runtime policy returned unparsable output: ${detail}`)];
    }
    return [modelFailureFinding("model-inspector-error", `Model-backed runtime policy failed: ${detail}`)];
  }
}

function decisionForFindings(findings: RuntimePolicyFinding[]): RuntimePolicyDecision {
  if (findings.some((item) => item.decision === "deny")) return "deny";
  // Critical command findings deny by severity; prompt-integrity findings deny
  // by kind because they are high-confidence policy bypass/exfiltration intents.
  if (findings.some((item) => item.severity === "critical" || item.kind === "security-disable-request" || item.kind === "instruction-override" || item.kind === "data-exfiltration-intent")) {
    return "deny";
  }
  if (findings.some((item) => item.decision === "ask")) return "ask";
  if (findings.some((item) => item.kind === "pipe-to-shell")) return "ask";
  if (findings.some((item) => item.decision === "alert")) return "alert";
  if (findings.length > 0) return "alert";
  return "allow";
}

function reasonForDecision(decision: RuntimePolicyDecision, findings: InspectedFinding[]): string {
  if (decision === "allow") return "No deterministic runtime-policy findings.";
  // A denial that names only the kind leaves nobody able to tell what to
  // rephrase (#544), so a finding that knows its span shows it. "the words"
  // is a plural subject whose noun phrase runs back to the hyphenated kind,
  // which makes the span's verb a finite verb: a report that quotes this
  // reason back does not re-trip the rule (pinned by a test).
  const kinds = findings
    .map((item) => (item.excerpt ? `${item.kind} (the words "${item.excerpt}" tripped it)` : item.kind))
    .join(", ");
  // The reason is all a substrate relays to the model, so a finding that names
  // its own recovery (`secret-read` → `soma redact`) carries it here.
  const guidance = findings.flatMap((item) => (item.hint ? [`${item.detail} ${item.hint}`] : [])).join(" ");
  const suffix = guidance ? ` ${guidance}` : "";
  if (decision === "deny") return `Runtime policy denied this action: ${kinds}.${suffix}`;
  if (decision === "ask") return `Runtime policy requires principal approval: ${kinds}.${suffix}`;
  return `Runtime policy advisory alert: ${kinds}.${suffix}`;
}

function eventRecordAllowed(record: RuntimePolicyInspectOptions["record"], decision: RuntimePolicyDecision): boolean {
  const mode = record ?? "all";
  return mode === "all" || (mode === "deny" && decision !== "allow");
}

function inspectFindings(options: RuntimePolicyInspectOptions, somaHome: string): RuntimePolicyFinding[] {
  if (options.surface === "prompt") {
    if (typeof options.prompt !== "string") {
      return [finding("malformed-prompt", "critical", "Prompt inspection requires prompt text.", INPUT_INSPECTOR_ID)];
    }
    return inspectPrompt(options.prompt);
  }

  if (options.surface === "tool_call") return inspectToolCall(options);
  if (options.surface === "permission_request") return inspectPermissionRequest(options, somaHome);
  if (options.surface === "config_change") return inspectConfigChange(options);

  return [];
}

async function inspectAllFindings(options: RuntimePolicyInspectOptions, somaHome: string): Promise<RuntimePolicyFinding[]> {
  const deterministicFindings = inspectFindings(options, somaHome);
  if (decisionForFindings(deterministicFindings) === "deny") return deterministicFindings;
  return [...deterministicFindings, ...await inspectModelBackedPolicy(options)];
}

function changedConfigKeys(change: RuntimePolicyConfigChange | undefined): string[] {
  if (!change) return [];
  const before = flattenConfigKeys(change.before);
  const after = flattenConfigKeys(change.after);
  return Array.from(new Set([...before.keys(), ...after.keys()]))
    .filter((key) => before.get(key) !== after.get(key))
    .sort();
}

function inspectedInputRef(options: RuntimePolicyInspectOptions): {
  kind: string;
  hash?: string;
  toolName?: string;
  requestId?: string;
  action?: string;
  cacheKey?: string;
  targetHash?: string;
  configSurface?: string;
  changedKeys?: string[];
  error?: string;
} {
  if (options.surface === "prompt") {
    return {
      kind: "prompt",
      hash: inputHash(options.prompt ?? ""),
    };
  }

  if (options.surface === "tool_call") {
    const command = commandFromToolCall(options);
    return {
      kind: "tool_call",
      toolName: options.toolCall?.toolName,
      hash: command ? inputHash(command) : undefined,
    };
  }

  if (options.surface === "config_change") {
    return {
      kind: "config_change",
      configSurface: options.configChange?.configSurface,
      changedKeys: changedConfigKeys(options.configChange),
      error: options.configChange?.error?.kind,
    };
  }

  if (options.surface === "permission_request") {
    return {
      kind: "permission_request",
      requestId: options.permissionRequest?.requestId,
      action: options.permissionRequest?.action,
      cacheKey: options.permissionRequest?.cacheKey,
      targetHash: options.permissionRequest?.targetPath ? inputHash(options.permissionRequest.targetPath) : undefined,
    };
  }

  return { kind: options.surface };
}

async function writeRuntimePolicyTrace(result: RuntimePolicyInspectResult, options: RuntimePolicyInspectOptions): Promise<string> {
  const traceRoot = runtimePolicyTraceRoot({ somaHome: result.somaHome });
  const timestamp = options.timestamp ?? new Date().toISOString();
  const safeTimestamp = timestamp.replace(/[:.]/gu, "-");
  const inputRef = inspectedInputRef(options);
  const tracePath = join(traceRoot, `${safeTimestamp}-${result.surface}-${(inputRef.hash ?? "no-input").slice(0, 16)}.json`);
  const payload = {
    timestamp,
    surface: result.surface,
    decision: result.decision,
    reason: result.reason,
    findings: result.findings,
    inputRef,
  };

  await mkdir(dirname(tracePath), { recursive: true });
  await writeFile(tracePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return tracePath;
}

async function auditRuntimePolicy(result: RuntimePolicyInspectResult, options: RuntimePolicyInspectOptions): Promise<RuntimePolicyInspectAudit | undefined> {
  if (!eventRecordAllowed(options.record, result.decision)) return undefined;

  // The returned reason may quote the input; the stored one is rebuilt from
  // the public findings, which carry no excerpt.
  const stored: RuntimePolicyInspectResult = { ...result, reason: reasonForDecision(result.decision, result.findings) };
  const tracePath = await writeRuntimePolicyTrace(stored, options);
  const event = await appendSomaMemoryEvent(result.somaHome, {
    timestamp: options.timestamp,
    substrate: options.substrate ?? "custom",
    kind: "runtime_policy.inspect",
    summary: `${stored.decision}: ${stored.reason}`,
    artifactPaths: [tracePath],
    metadata: {
      surface: stored.surface,
      decision: stored.decision,
      findings: stored.findings,
      inputRef: inspectedInputRef(options),
    },
  });

  return { event, tracePath };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The principal's own `secret-read` paths, from `policy/secret-read.json`:
 * `{ "pathPatterns": ["(^|/)\\.config/acme/.*\\.toml$"] }`. Absent → defaults
 * only. Unreadable or malformed → defaults plus an advisory finding, never a
 * throw: this runs inside the fail-closed guard, where a throw denies EVERY
 * tool call. An invalid regex is tolerated later by `matchesPattern`.
 */
async function loadSecretReadPatterns(somaHome: string): Promise<{ patterns: string[]; finding?: RuntimePolicyFinding }> {
  const path = join(somaHome, SECRET_READ_CONFIG_RELATIVE_PATH);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { patterns: [] };
    return { patterns: [], finding: secretReadConfigFinding(`${path} is unreadable: ${errorText(err)}`) };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const patterns = (parsed as { pathPatterns?: unknown } | null)?.pathPatterns;
    if (!Array.isArray(patterns) || !patterns.every((item) => typeof item === "string")) {
      return { patterns: [], finding: secretReadConfigFinding(`${path} needs { "pathPatterns": string[] }`) };
    }
    return { patterns };
  } catch (err: unknown) {
    return { patterns: [], finding: secretReadConfigFinding(`${path} is not JSON: ${errorText(err)}`) };
  }
}

function secretReadConfigFinding(detail: string): RuntimePolicyFinding {
  return finding("secret-read-config-invalid", "medium", `${detail}; using the default secret-read paths only.`, CONFIG_INSPECTOR_ID, "alert");
}

async function withSecretReadConfig(options: RuntimePolicyInspectOptions, somaHome: string): Promise<{ options: RuntimePolicyInspectOptions; findings: RuntimePolicyFinding[] }> {
  if (options.surface !== "tool_call") return { options, findings: [] };
  const loaded = await loadSecretReadPatterns(somaHome);
  if (loaded.patterns.length === 0) return { options, findings: loaded.finding ? [loaded.finding] : [] };
  const command = options.runtimePolicy?.command ?? {};
  return {
    options: {
      ...options,
      runtimePolicy: {
        ...options.runtimePolicy,
        command: { ...command, secretReadPathPatterns: [...(command.secretReadPathPatterns ?? []), ...loaded.patterns] },
      },
    },
    findings: [],
  };
}

export async function inspectRuntimePolicy(options: RuntimePolicyInspectOptions): Promise<RuntimePolicyInspectResult> {
  const somaHome = createPaths(options).root();
  const surface = options.surface;
  const configured = await withSecretReadConfig(options, somaHome);
  const findings: InspectedFinding[] = [...configured.findings, ...await inspectAllFindings(configured.options, somaHome)];
  const decision = decisionForFindings(findings);
  const result: RuntimePolicyInspectResult = {
    somaHome,
    surface,
    decision,
    reason: reasonForDecision(decision, findings),
    findings: findings.map(publicFinding),
  };
  const audit = await auditRuntimePolicy(result, options);

  return audit ? { ...result, audit } : result;
}

export const RUNTIME_POLICY_SURFACES: readonly RuntimePolicySurface[] = [
  "prompt",
  "tool_call",
  "permission_request",
  "config_change",
  "governance_event",
];
