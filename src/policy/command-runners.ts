/**
 * The programs that run the command in their own arguments (`sudo -u me git
 * push`, `timeout 5 git push`), with their options, for every check in
 * `src/policy` that looks for the command behind them.
 */

interface RunnerOption {
  /** Its value is the next word, unless glued on: `-n 5`, `-n5`, `--user me`, `--user=me`. */
  takesValue: boolean;
  /** `!`: it moves the command to another directory. */
  moves: boolean;
  /** `>`: its value is a file that the runner writes. */
  writes: boolean;
  /** `$`: its value is text that holds the command. */
  holdsCommand: boolean;
  /** `?`: with it the runner only describes the command. */
  runsNothing: boolean;
}

interface Runner {
  options: ReadonlyMap<string, RunnerOption>;
  /** Words between the options and the command. */
  operands: number;
  /** `NAME=value` words may stand before the command, under any name. */
  assignments: boolean;
}

/** Reads a list in the style of getopt: `u:` takes a value, and `!`, `>`, `$` and `?` are the marks of `RunnerOption`. */
function runner(options: string, { operands = 0, assignments = false }: Partial<Omit<Runner, "options">> = {}): Runner {
  const entries = [...options.matchAll(/(?<name>[\w-]+)(?<marks>[:!>$?]*)/gu)].map(({ groups }): [string, RunnerOption] => {
    const marks = groups?.marks ?? "";
    return [groups?.name ?? "", { takesValue: marks.includes(":"), moves: marks.includes("!"), writes: marks.includes(">"), holdsCommand: marks.includes("$"), runsNothing: marks.includes("?") }];
  });
  return { options: new Map(entries), operands, assignments };
}

const RTK_OPTIONS = "v verbose ultra-compact skip-env";

const RTK = runner(RTK_OPTIONS);
/** Subcommands of `rtk` that run the command after them. Any other is itself the command: `rtk git push`. */
const RTK_RUNNER = runner(RTK_OPTIONS);
const RTK_RUNNING_SUBCOMMANDS = /^(?:proxy|err|test|summary)$/u;
const RTK_SHELL = runner(`${RTK_OPTIONS} c:$ command:$`);

/**
 * Options from the manuals of macOS, GNU coreutils 9, GNU time, util-linux and
 * OpenBSD (doas) and zsh, `help` in bash, and `rtk --help`. An option left out is not
 * an error: `findCommand` then tries it with and without a value.
 */
const RUNNERS: ReadonlyMap<string, Runner> = new Map([
  ["builtin", runner("")],
  ["caffeinate", runner("d i m s u t: w:")],
  ["command", runner("p v? V?")],
  ["doas", runner("L n s a: C: u:")],
  ["env", runner("0 i v u: C:! P: S:$ a: null ignore-environment debug unset: chdir:! split-string:$ argv0: block-signal default-signal ignore-signal list-signal-handling", { assignments: true })],
  ["exec", runner("c l a:")],
  ["ionice", runner("c: n: t p: P: u: class: classdata: ignore pid: pgid: uid:")],
  ["nice", runner("n: adjustment:")],
  ["nocorrect", runner("")],
  ["noglob", runner("")],
  ["nohup", runner("")],
  ["rtk", RTK],
  ["setsid", runner("c f w ctty fork wait")],
  ["stdbuf", runner("i: o: e: input: output: error:")],
  [
    "sudo",
    runner(
      "A B b E H i! K k l N n P S s V v C: D:! g: h: p: R:! T: U: u: askpass bell background preserve-env set-home login! remove-timestamp reset-timestamp list no-update non-interactive preserve-groups stdin shell version validate close-from: chdir:! group: host: prompt: chroot:! command-timeout: other-user: user:",
      { assignments: true },
    ),
  ],
  ["time", runner("a h l p q v V o:> f: append portability quiet verbose output:> format:")],
  ["timeout", runner("f p v k: s: foreground preserve-status verbose kill-after: signal:", { operands: 1 })],
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
/** `nice -5` and `nice --5`. */
const NUMBER_OPTION = /^--?\d+$/u;

/** By name or path. Homebrew installs the GNU tools with a `g` in front: `gtimeout`. */
function runnerNamed(word: string): Runner | undefined {
  const name = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
  return RUNNERS.get(name) ?? (name.startsWith("g") ? RUNNERS.get(name.slice(1)) : undefined);
}

/** A word as it is written in shell text, so that reading the text gives the same word. A redirect stays one. */
function quoted(word: string): string {
  return /^(?:[\w./:=@%+,~-]+|>>?|<)$/u.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * The one text a command hands to a shell. An unknown option can leave several
 * open; that throws, so the guard refuses the call, because following each of
 * them at every level would multiply the work.
 */
export function onlyShellText(candidates: readonly (string | undefined)[]): string | undefined {
  const texts = new Set(candidates.filter((text) => text !== undefined && text !== ""));
  if (texts.size > 1) throw new Error("An unknown option leaves open which text the shell runs, so the command cannot be judged.");
  return [...texts].at(0);
}

/** env splits the text of `-S` and passes the words after it on as they are. Its escapes are not the shell's: `\_` separates words. */
function envText(text: string, rest: readonly string[]): string {
  if (text.includes("\\")) throw new Error("The text of `env -S` has an escape, so the command cannot be judged.");
  return ["env", text, ...rest.map(quoted)].join(" ");
}

interface OptionReading {
  /** The words that may come after the option: two when it is unknown, as the next word is then its value or not. */
  next: number[];
  /** The runner does no more than start the command, as far as this option says. */
  isPlain: boolean;
  /** The command, when the option holds it. */
  text?: string;
  /** The file the runner writes. */
  writes?: string;
  runsNothing?: boolean;
}

function readOption(words: readonly string[], index: number, { options }: Runner): OptionReading {
  const word = words[index];
  const unknown = { next: [index + 1, index + 2], isPlain: false };
  if (NUMBER_OPTION.test(word)) return { next: [index + 1], isPlain: true };
  const isLong = word.startsWith("--");
  const equals = isLong ? word.indexOf("=") : -1;
  const names = isLong ? [word.slice(2, equals === -1 ? undefined : equals)] : (word.slice(1).match(/./gsu) ?? []);
  let isPlain = true;
  for (const [position, name] of names.entries()) {
    const option = options.get(name);
    if (option === undefined) return equals === -1 ? unknown : { next: [index + 1], isPlain: false };
    if (option.runsNothing) return { next: [], isPlain, runsNothing: true };
    isPlain &&= !option.moves && !option.writes;
    if (!option.takesValue) continue;
    const glued = isLong ? (equals === -1 ? "" : word.slice(equals + 1)) : word.slice(position + 2);
    const next = glued === "" && equals === -1 ? index + 2 : index + 1;
    const value = next === index + 2 ? (words.at(index + 1) ?? "") : glued;
    if (!option.holdsCommand) return { next: [next], isPlain, ...(option.writes ? { writes: value } : {}) };
    return { next: [next], isPlain, text: value };
  }
  return { next: [index + 1], isPlain };
}

export interface CommandPlace {
  /**
   * Where the command may start, the likeliest first. More than one only after
   * an option the list does not know: a check judges each, so that no option
   * hides a command. The length of `words` when there is no command.
   */
  starts: number[];
  /**
   * Where the command starts when that is certain and the runners do nothing
   * else, otherwise the runner in doubt. For a check that allows more once it
   * knows the command.
   */
  certain: number;
  /** Text that a runner splits or hands to a shell itself: `env -S '…'`, `rtk run '…'`. */
  text: string | undefined;
  /** Files that a runner writes itself: `time -o FILE`. */
  writes: string[];
  /** The command is a subcommand of rtk, which can have its own name for it: `rtk read`. */
  isRtkSubcommand: boolean;
}

/** Finds the command behind assignments and runners. Words are read only from the front, so a runner named in an argument is none. */
export function findCommand(words: readonly string[]): CommandPlace {
  const starts = new Set<number>();
  const writes = new Set<string>();
  const seen = new Map<Runner, Set<number>>();
  let doubtful = words.length;
  let isRtkSubcommand = false;
  let shellText: string | undefined;

  const doubt = (index: number): void => { doubtful = Math.min(doubtful, index); };

  /** Reads on from `index`, in the options of the runner at `runnerIndex`. */
  const readOptions = (from: number, runnerIndex: number, current: Runner): void => {
    const read = seen.get(current) ?? new Set();
    seen.set(current, read);
    let index = from;
    while (index < words.length && words[index].startsWith("-") && words[index] !== "--") {
      if (read.has(index)) return;
      read.add(index);
      const { next, isPlain, text, writes: written, runsNothing = false } = readOption(words, index, current);
      if (!isPlain) doubt(runnerIndex);
      if (written !== undefined) writes.add(written);
      if (text !== undefined) shellText = onlyShellText([shellText, current === RTK_SHELL ? text : envText(text, words.slice(next[0]))]);
      if (text !== undefined || runsNothing) {
        starts.add(words.length);
        return;
      }
      if (next.length > 1) readOptions(next[1], runnerIndex, current);
      index = next[0];
    }
    if (words[index] === "--") index += 1;
    if (current === RTK_SHELL) {
      shellText = onlyShellText([shellText, words.slice(index).join(" ")]);
      starts.add(runnerIndex);
      return;
    }
    while (current.assignments && index < words.length && words[index].includes("=")) index += 1;
    readCommand(index + current.operands, current);
  };

  const readCommand = (from: number, behind?: Runner): void => {
    let index = from;
    while (index < words.length && ASSIGNMENT.test(words[index])) index += 1;
    const word = words.at(index);
    if (word === undefined) {
      starts.add(words.length);
      return;
    }
    if (behind === RTK) {
      const inner = word === "run" ? RTK_SHELL : RTK_RUNNING_SUBCOMMANDS.test(word) ? RTK_RUNNER : undefined;
      if (inner !== undefined) {
        readOptions(index + 1, index, inner);
        return;
      }
    }
    const next = runnerNamed(word);
    isRtkSubcommand ||= next === undefined && behind === RTK;
    if (next === undefined) starts.add(index);
    else readOptions(index + 1, index, next);
  };

  readCommand(0);
  const [first = words.length] = starts;
  return { starts: [...starts], certain: Math.min(doubtful, first), text: shellText, writes: [...writes], isRtkSubcommand };
}
