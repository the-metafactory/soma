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
  ["exec", runner({ flags: "cl" })],
  ["ionice", runner({ flags: "t", values: "cn", longFlags: "ignore", longValues: "class|classdata" })],
  ["nice", runner({ flags: "0-9", values: "n", longValues: "adjustment" })],
  ["nohup", runner({})],
  ["rtk", RTK],
  ["setsid", runner({ flags: "cfw", longFlags: "ctty|fork|wait" })],
  ["stdbuf", runner({ values: "ioe", longValues: "input|output|error" })],
  ["sudo", runner({ flags: "AbBEHknPS", values: "CgTu", longFlags: "non-interactive|preserve-env(?:=.*)?|set-home|stdin", longValues: "user|group", operand: "assignments" })],
  ["time", runner({ flags: "hlpv" })],
  ["timeout", runner({ flags: "fpv", values: "ks", longFlags: "foreground|preserve-status|verbose", longValues: "kill-after|signal", operand: "duration" })],
]);

const XARGS_FLAGS = "0oprtx";
const XARGS_LONG_FLAGS = ["--eof", "--exit", "--interactive", "--max-lines", "--no-run-if-empty", "--null", "--open-tty", "--show-limits", "--verbose"];
/** From the manuals of macOS and GNU findutils 4.10. */
const XARGS = runner({
  flags: XARGS_FLAGS,
  values: "adEIJLnPRSs",
  longValues: "arg-file|delimiter|max-args|max-chars|max-procs|process-slot-var",
});
/** `-e`, `-i` and `-l` take a value only in the same word. */
const XARGS_OPTIONAL_VALUE = new RegExp(`^-[${XARGS_FLAGS}]*[eil]`, "u");
/** The options that name the word which the input replaces: `-I %`, `-J %`, `-i`, `--replace=%`. GNU takes a shortened long name too, and no other one starts with `r`. */
const XARGS_REPLACES = new RegExp(`^(?:-[${XARGS_FLAGS}]*(?:(?<named>[IJ])|i)|--r[a-z]*(?:=|$))(?<word>.*)$`, "su");
const FIND_EXEC = /^-(?:exec|ok)(?<inFileDirectory>dir)?$/u;
/** Stands for words known only at run time, so the checks read it like any variable. */
const UNKNOWN_ARGUMENT = "$ARG";
/** How deep launched commands are read inside each other. Each level multiplies the readings, so beyond it the command is refused. */
const MAX_LAUNCHES = 4;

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
  /** The option before the command that is not in the list, or a word with `=` that may be a program. `index` then points at it. */
  unknownOption?: string;
}

/**
 * For checks that stop a command, never to trust one: a word taken for an
 * assignment can be a program. Words are read only from the front, so a runner
 * named in an argument is none.
 */
export function findCommandStart(words: readonly string[]): CommandStart {
  let index = 0;
  while (index < words.length && ASSIGNMENT.test(words[index])) index += 1;
  for (;;) {
    const runnerIndex = index;
    const current = runnerNamed(words.at(index) ?? "");
    if (current === undefined) return { index };
    index += 1;
    const isProxy = current === RTK && words.at(index) === "proxy";
    const isShell = current === RTK && RTK_SHELL_SUBCOMMAND.test(words.at(index) ?? "");
    if (isProxy || isShell) index += 1;
    // sudo takes options after an assignment too.
    const isAssignment = (word: string | undefined): boolean => current.operand === "assignments" && /^[^/=]+=/u.test(word ?? "");
    while (isAssignment(words.at(index)) || (words.at(index)?.startsWith("-") && (words[index] !== "--" || current === RTK))) {
      if (!words[index].startsWith("-")) {
        index += 1;
        continue;
      }
      if ((ONLY_DESCRIBES.test(words[index]) && index === words.length - 1) || (current === COMMAND && /^-p*[vV][pvV]*$/u.test(words[index]))) return { index };
      const takesTwo = current.twoWords.test(words[index]);
      if (!takesTwo && !current.oneWord.test(words[index])) return { index, unknownOption: words[index] };
      index += takesTwo ? 2 : 1;
    }
    if (words[index] === "--") index += 1;
    while (isAssignment(words.at(index))) index += 1;
    if (current.operand === "duration") index += 1;
    if (current === RTK && !isProxy && (isShell || runnerNamed(words.at(index) ?? "") === undefined)) return { index: runnerIndex };
    // `sudo /tmp/a=b/git` and `nice X=dir/git` run a program of that name.
    if (words.at(index)?.includes("=")) return { index, unknownOption: words[index] };
  }
}

/** A command that `xargs` or `find` starts, as shell text. */
export interface LaunchedCommand {
  text: string;
  /** It runs in the directory of each file `find` finds. */
  inFileDirectory: boolean;
}

/** The words as shell text that reads back as the same words. A redirect stays one. */
function launched(words: readonly string[], inFileDirectory = false): LaunchedCommand[] {
  if (words.length === 0) return [];
  const text = words.map((word) => (/^(?:<>?|>>?)$/u.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'")).join(" ");
  return [{ text, inFileDirectory }];
}

/**
 * With an option that replaces a word there are two readings: as written with
 * the input at the end, and with every such word replaced. Which one holds, or
 * a mix, depends on the other options and on the system.
 */
function xargsCommands(words: readonly string[]): LaunchedCommand[] {
  let index = 0;
  let replaced: string | undefined;
  let afterUnknown = false;
  while (words.at(index)?.startsWith("-") && words[index] !== "--") {
    const option = words[index];
    const replaces = XARGS_REPLACES.exec(option)?.groups;
    if (replaces !== undefined) replaced = replaces.word || (replaces.named ? words.at(index + 1) : "{}");
    const takesTwo = !XARGS_OPTIONAL_VALUE.test(option) && XARGS.twoWords.test(option);
    const isKnown = takesTwo || replaces !== undefined || XARGS_OPTIONAL_VALUE.test(option) || XARGS.oneWord.test(option) || XARGS_LONG_FLAGS.some((flag) => flag.startsWith(option));
    afterUnknown = !isKnown && !option.includes("=");
    index += takesTwo ? 2 : 1;
  }
  if (words[index] === "--") index += 1;
  // The word after an unknown option is its value or the command, so both are judged.
  return (afterUnknown ? [index, index + 1] : [index]).filter((start) => start < words.length).flatMap((start) => {
    const [program, ...args] = words.slice(start);
    const asWritten = launched([program, ...args, UNKNOWN_ARGUMENT]);
    return replaced ? [...asWritten, ...launched([program, ...args.map((word) => word.replaceAll(replaced, UNKNOWN_ARGUMENT))])] : asWritten;
  });
}

/** The words after every `-exec`, up to its own end. One inside another is judged for itself, so the outer command shows it as an unknown word. */
function findCommands(words: readonly string[]): LaunchedCommand[] {
  let inFileDirectory = false;
  return words.flatMap((word, index) => {
    if (word === "+" && words[index - 1] === "{}") inFileDirectory = false;
    const exec = FIND_EXEC.exec(word);
    if (exec === null) return [];
    inFileDirectory ||= exec.groups?.inFileDirectory !== undefined;
    const end = words.findIndex((other, place) => place > index + 1 && other === "+" && words[place - 1] === "{}");
    const command = words.slice(index + 1, end === -1 ? undefined : end);
    return launched(command.map((other) => (FIND_EXEC.test(other) ? UNKNOWN_ARGUMENT : other.replaceAll("{}", UNKNOWN_ARGUMENT))), inFileDirectory);
  });
}

/**
 * The commands that `xargs`, or `-exec` and its like in `find`, start, given
 * the words of one command. The `\;` of an `-exec` ends a command for the
 * callers, so words that go on with an option or a parenthesis belong to the
 * `find` before them. `launches` is how many of these the command already
 * stands in. With `tooMany` set nothing is read, and the permissions gate
 * refuses the call.
 */
export function launchedCommands(words: readonly string[], launches: number): { commands: LaunchedCommand[]; tooMany?: string } {
  const { index } = findCommandStart(words);
  const start = runnerNamed(words.at(index) ?? "") === RTK ? index + 1 : index;
  const program = words.at(start) ?? "";
  const name = program.slice(program.lastIndexOf("/") + 1).toLowerCase();
  const isXargs = name === "xargs" || name === "gxargs";
  if (!isXargs && name !== "find" && name !== "gfind" && !/^[-(),!]/u.test(program)) return { commands: [] };
  const commands = isXargs ? xargsCommands(words.slice(start + 1)) : findCommands(words.slice(start));
  if (commands.length === 0 || launches < MAX_LAUNCHES) return { commands };
  return { commands: [], tooMany: `more than ${MAX_LAUNCHES} \`xargs\` or \`find\` calls inside each other` };
}
