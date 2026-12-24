/**
 * The programs that start the command in their own arguments (`sudo -u me git
 * push`), with the options after which it is still the command as written. An
 * option that changes the text or the directory of the command, or writes a
 * file, stays out: any option not listed here makes the guard refuse the call.
 */
interface RunnerOptions {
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

interface Runner {
  /** An option that is one word, its value included. */
  oneWord: RegExp;
  /** An option whose value is the next word. */
  twoWords: RegExp;
  operand: RunnerOptions["operand"];
}

function runner({ flags = "", values = "", longFlags = "[]", longValues = "[]", operand }: RunnerOptions): Runner {
  return {
    oneWord: new RegExp(`^(?:-[${flags}]*|-[${flags}]*[${values}].+|--(?:${longFlags})|--(?:${longValues})=.*)$`, "su"),
    twoWords: new RegExp(`^(?:-[${flags}]*[${values}]|--(?:${longValues}))$`, "u"),
    operand,
  };
}

const COMMAND = runner({ flags: "p" });
const RTK = runner({});
/** The subcommands of `rtk` that hand the words after them to a shell. */
export const RTK_SHELL_SUBCOMMAND = /^(?:run|err|test|summary)$/u;

/** From the manuals of macOS, GNU coreutils 9, util-linux and OpenBSD (doas), and `help` in bash. */
const RUNNERS: ReadonlyMap<string, Runner> = new Map([
  ["builtin", runner({})],
  ["caffeinate", runner({ flags: "dimsu", values: "tw" })],
  ["command", COMMAND],
  ["doas", runner({ flags: "n", values: "u" })],
  ["env", runner({ flags: "iv", values: "u", longFlags: "ignore-environment|debug", longValues: "unset", operand: "assignments" })],
  ["exec", runner({ flags: "cl", values: "a" })],
  ["ionice", runner({ flags: "t", values: "cn", longFlags: "ignore", longValues: "class|classdata" })],
  ["nice", runner({ flags: "0-9", values: "n", longValues: "adjustment" })],
  ["nohup", runner({})],
  ["rtk", RTK],
  ["setsid", runner({ flags: "cfw", longFlags: "ctty|fork|wait" })],
  ["stdbuf", runner({ values: "ioe", longValues: "input|output|error" })],
  ["sudo", runner({ flags: "AbBEHknPS", values: "CgpTu", longFlags: "non-interactive|preserve-env(?:=.*)?|set-home|stdin", longValues: "user|group|prompt", operand: "assignments" })],
  ["time", runner({ flags: "hlpv" })],
  ["timeout", runner({ flags: "fpv", values: "ks", longFlags: "foreground|preserve-status|verbose", longValues: "kill-after|signal", operand: "duration" })],
]);

/** `./nice` can be any program. */
const TRANSPARENT = /^(?:builtin|command|env|exec|nice|nohup|rtk|sudo|time)$/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
/** With these a runner runs nothing. The option then stands where the command would. */
const ONLY_DESCRIBES = /^--(?:help|version)$/u;

/** By name or path. Homebrew installs the GNU tools with a `g` in front: `gtimeout`. */
function runnerNamed(word: string): Runner | undefined {
  const name = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
  return RUNNERS.get(name) ?? (name.startsWith("g") ? RUNNERS.get(name.slice(1)) : undefined);
}

export interface CommandStart {
  /** Where the command stands behind assignments and runners. A subcommand of `rtk` other than `proxy` stays behind its `rtk`. */
  index: number;
  /** The option before the command that is not in the list. `index` then points at it. */
  unknownOption?: string;
  /** Every runner is a bare name of `TRANSPARENT` without options, so a check may trust what the command does with its input. */
  isTransparent: boolean;
}

/** Words are read only from the front, so a runner named in an argument is none. */
export function findCommandStart(words: readonly string[]): CommandStart {
  let index = 0;
  let isTransparent = true;
  for (;;) {
    // Behind a runner that takes no assignments, `X=dir/file` is itself the program.
    if (index > 0 && ASSIGNMENT.test(words.at(index) ?? "")) isTransparent = false;
    while (index < words.length && ASSIGNMENT.test(words[index])) index += 1;
    const runnerIndex = index;
    const current = runnerNamed(words.at(index) ?? "");
    if (current === undefined) return { index, isTransparent };
    index += 1;
    const isProxy = current === RTK && words.at(index) === "proxy";
    const isShell = current === RTK && RTK_SHELL_SUBCOMMAND.test(words.at(index) ?? "");
    if (isProxy || isShell) index += 1;
    if (isProxy || !TRANSPARENT.test(words[runnerIndex])) isTransparent = false;
    // sudo takes options after an assignment too.
    const isAssignment = (word: string | undefined): boolean => current.operand === "assignments" && word?.includes("=") === true;
    while (isAssignment(words.at(index)) || (words.at(index)?.startsWith("-") && (words[index] !== "--" || current === RTK))) {
      if (!words[index].startsWith("-")) {
        index += 1;
        continue;
      }
      if (ONLY_DESCRIBES.test(words[index]) || (current === COMMAND && /^-p*[vV]+$/u.test(words[index]))) return { index, isTransparent };
      const takesTwo = current.twoWords.test(words[index]);
      if (!takesTwo && !current.oneWord.test(words[index])) return { index, unknownOption: words[index], isTransparent };
      index += takesTwo ? 2 : 1;
      isTransparent = false;
    }
    if (words[index] === "--") index += 1;
    while (isAssignment(words.at(index))) index += 1;
    if (current.operand === "duration") index += 1;
    if (current === RTK && !isProxy && (isShell || runnerNamed(words.at(index) ?? "") === undefined)) return { index: runnerIndex, isTransparent };
  }
}
