/**
 * The programs that start the command in their own arguments (`sudo -u me git
 * push`), with the options after which it is still the command as written. An
 * option that changes the text or the directory of the command, or writes a
 * file, stays out: any option not listed here makes the guard refuse the call.
 */
interface Runner {
  /** Letters of the options without a value, as in a character class. They may be clustered: `-nE`. */
  flags?: string;
  /** Letters of the options with one: `-n 5` or `-n5`. */
  values?: string;
  /** Long names, as alternatives of a pattern. A shortened name is not listed. */
  longFlags?: string;
  /** `--signal KILL` or `--signal=KILL`. */
  longValues?: string;
  /** What stands between the options and the command. */
  operand?: "duration" | "assignments";
}

const COMMAND: Runner = { flags: "p" };
const RTK: Runner = {};
/** The subcommands of `rtk` that run other words than their own name. */
const RTK_SUBCOMMAND = /^(?:proxy|run|err|test|summary)$/u;

/** From the manuals of macOS, GNU coreutils 9, util-linux and OpenBSD (doas), and `help` in bash. */
const RUNNERS: ReadonlyMap<string, Runner> = new Map<string, Runner>([
  ["builtin", {}],
  ["caffeinate", { flags: "dimsu", values: "tw" }],
  ["command", COMMAND],
  ["doas", { flags: "n", values: "u" }],
  ["env", { flags: "iv", values: "u", longFlags: "ignore-environment|debug", longValues: "unset", operand: "assignments" }],
  ["exec", { flags: "cl", values: "a" }],
  ["ionice", { flags: "t", values: "cn", longFlags: "ignore", longValues: "class|classdata" }],
  ["nice", { flags: "0-9", values: "n", longValues: "adjustment" }],
  ["nohup", {}],
  ["rtk", RTK],
  ["setsid", { flags: "cfw", longFlags: "ctty|fork|wait" }],
  ["stdbuf", { values: "ioe", longValues: "input|output|error" }],
  ["sudo", { flags: "AbBEHknPS", values: "CgpTu", longFlags: "non-interactive|preserve-env(?:=.*)?|set-home|stdin", longValues: "user|group|prompt", operand: "assignments" }],
  ["time", { flags: "hlpv" }],
  ["timeout", { flags: "fpv", values: "ks", longFlags: "foreground|preserve-status|verbose", longValues: "kill-after|signal", operand: "duration" }],
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
/** With these a runner runs nothing. The option then stands where the command would. */
const ONLY_DESCRIBES = /^--(?:help|version)$/u;

/** By name or path. Homebrew installs the GNU tools with a `g` in front: `gtimeout`. */
function runnerNamed(word: string): Runner | undefined {
  const name = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
  return RUNNERS.get(name) ?? (name.startsWith("g") ? RUNNERS.get(name.slice(1)) : undefined);
}

/** How many words an option and its value take, or undefined when the list does not have it. */
function optionLength(word: string, { flags = "", values = "", longFlags = "[]", longValues = "[]" }: Runner): number | undefined {
  if (new RegExp(`^(?:-[${flags}]*|-[${flags}]*[${values}].+|--(?:${longFlags})|--(?:${longValues})=.*)$`, "su").test(word)) return 1;
  return new RegExp(`^(?:-[${flags}]*[${values}]|--(?:${longValues}))$`, "u").test(word) ? 2 : undefined;
}

export interface CommandStart {
  /** Where the command stands behind assignments and runners. A subcommand of `rtk` other than `proxy` stays behind its `rtk`. */
  index: number;
  /** The option before the command that is not in the list. `index` then points at it. */
  unknownOption?: string;
  /** A runner has options or a duration. */
  hasOptions: boolean;
}

/** Words are read only from the front, so a runner named in an argument is none. */
export function findCommandStart(words: readonly string[]): CommandStart {
  let index = 0;
  let hasOptions = false;
  for (;;) {
    while (index < words.length && ASSIGNMENT.test(words[index])) index += 1;
    const runnerIndex = index;
    const runner = runnerNamed(words.at(index) ?? "");
    if (runner === undefined) return { index, hasOptions };
    index += 1;
    const subcommand = runner === RTK ? RTK_SUBCOMMAND.exec(words.at(index) ?? "")?.[0] : undefined;
    if (subcommand !== undefined) index += 1;
    while (words.at(index)?.startsWith("-") && (words[index] !== "--" || runner === RTK)) {
      if (ONLY_DESCRIBES.test(words[index]) || (runner === COMMAND && /^-[vV]$/u.test(words[index]))) return { index, hasOptions };
      const length = optionLength(words[index], runner);
      if (length === undefined) return { index, unknownOption: words[index], hasOptions };
      index += length;
      hasOptions = true;
    }
    if (words[index] === "--") index += 1;
    if (runner.operand === "assignments") while (words.at(index)?.includes("=")) index += 1;
    if (runner.operand === "duration") {
      index += 1;
      hasOptions = true;
    }
    if (runner === RTK && subcommand !== "proxy" && (subcommand !== undefined || runnerNamed(words.at(index) ?? "") === undefined)) return { index: runnerIndex, hasOptions };
  }
}
