/** Which files a command writes by its arguments: `sed -i`, `chmod`, `ln`, `rsync`, `tar -C` and others. The arguments it only reads are left out. */
import { basename } from "node:path";

export interface Word {
  token: string;
  /** What the word may name: itself, and every argument inside its `$(…)`. `rm $(ls dir/x)` deletes what they name. */
  paths: string[];
}

export function isFlag(token: string): boolean {
  return token.startsWith("-") && token.length > 1;
}

interface OptionSpec {
  /** Short options with a value: `-o x` or `-ox`. */
  short?: string;
  /** Short options whose value can only stand in the same word: `-i.bak`. */
  attached?: string;
  /** Long options with a value: `--output x` or `--output=x`. */
  long?: readonly string[];
}

interface Option {
  name: string;
  value: string[];
}

class Arguments {
  readonly operands: Word[] = [];
  private readonly options: Option[] = [];

  constructor(args: readonly Word[], { short = "", attached = "", long = [] }: OptionSpec) {
    const rest = [...args];
    for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
      const { token, paths } = word;
      if (token === "--") {
        this.operands.push(...rest.splice(0));
      } else if (token.startsWith("--")) {
        const [name] = token.split("=", 1);
        const inWord = token.length > name.length ? [token.slice(name.length + 1), ...paths.slice(1)] : undefined;
        this.options.push({ name, value: inWord ?? (long.includes(name.slice(2)) ? rest.shift()?.paths ?? [] : []) });
      } else if (isFlag(token)) {
        const letters = token.slice(1);
        const at = Array.from(letters).findIndex((letter) => short.includes(letter) || attached.includes(letter));
        for (const letter of at === -1 ? letters : letters.slice(0, at)) this.options.push({ name: letter, value: [] });
        if (at === -1) continue;
        const inWord = letters.slice(at + 1);
        const isSeparate = inWord === "" && short.includes(letters[at]);
        this.options.push({ name: letters[at], value: isSeparate ? rest.shift()?.paths ?? [] : [inWord, ...paths.slice(1)] });
      } else {
        this.operands.push(word);
      }
    }
  }

  has(...names: string[]): boolean {
    return this.options.some(({ name }) => names.includes(name));
  }

  values(...names: string[]): string[] {
    return this.options.filter(({ name }) => names.includes(name)).flatMap(({ value }) => value);
  }

  /** The paths of the operands from `start` on. */
  paths(start = 0): string[] {
    return this.operands.slice(start).flatMap(({ paths }) => paths);
  }
}

/** `path` as seen from `dir`. */
function under(dir: string, path: string): string {
  return /^[/~$]/u.test(path) ? path : `${dir}/${path}`;
}

/** Every folder a chain of `-C` options enters. */
function enteredFolders(folders: readonly string[]): string[] {
  let current = ".";
  return folders.map((folder) => (current = under(current, folder)));
}

/** `ln`, `install` and `rsync` write their last operand, or the folder of `-t`. */
function destination(args: Arguments): string[] {
  const folder = args.values("t", "--target-directory");
  if (folder.length > 0) return folder;
  return args.operands.length > 1 ? args.paths(-1) : [];
}

function sed(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "ef", attached: "iI", long: ["expression", "file"] });
  if (!args.has("i", "I", "--in-place")) return [];
  if (args.has("e", "f", "--expression", "--file")) return args.paths();
  // macOS: `sed -i .bak s/a/b/ file`.
  return args.paths(args.operands.at(0)?.token.startsWith(".") ? 2 : 1);
}

/** `perl -pi -e … file`, and `ruby` with the same options. */
function perl(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "eEIr", attached: "iMmF" });
  return args.has("i") ? args.paths(args.has("e", "E") ? 0 : 1) : [];
}

function chmod(words: readonly Word[]): string[] {
  // `chmod -w file`: the mode looks like an option.
  const isMode = ({ token }: Word) => /^-[rwxXst]+$/u.test(token);
  const args = new Arguments(words.filter((word) => !isMode(word)), {});
  return args.paths(words.some(isMode) || args.has("--reference") ? 0 : 1);
}

function ln(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "St", long: ["suffix", "target-directory"] });
  const written = destination(args);
  // `ln -s dir/x` makes `x` here.
  return written.length > 0 ? written : args.paths().map((path) => basename(path));
}

function install(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "mogStBf", long: ["mode", "owner", "group", "suffix", "target-directory", "strip-program"] });
  return args.has("d", "--directory") ? args.paths() : destination(args);
}

const RSYNC_VALUES = ["rsh", "exclude", "include", "exclude-from", "include-from", "files-from", "filter", "backup-dir", "suffix", "temp-dir", "partial-dir", "compare-dest", "copy-dest", "link-dest", "log-file", "out-format", "chmod", "chown", "usermap", "groupmap", "max-size", "min-size", "max-delete", "bwlimit", "timeout", "contimeout", "port", "rsync-path", "info", "debug", "password-file", "modify-window"];

function rsync(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "efTBM", long: RSYNC_VALUES });
  if (args.has("n", "--dry-run")) return args.values("--log-file");
  const written = args.has("--remove-source-files") ? args.paths() : destination(args);
  // `host:dir` is on another machine.
  const isLocal = (path: string) => !/^[^/]*:/u.test(path);
  const beside = args.values("--backup-dir", "--partial-dir");
  const inDestination = destination(args).filter(isLocal).flatMap((folder) => beside.map((path) => under(folder, path)));
  return [...written.filter(isLocal), ...inDestination, ...args.values("T", "--temp-dir", "--log-file")];
}

const CURL_FILES = ["dump-header", "cookie-jar", "trace", "trace-ascii", "stderr", "etag-save"];

function curl(words: readonly Word[]): string[] {
  // Each transfer has its own options.
  const next = words.findIndex(({ token }) => token === "--next" || token === "-:");
  if (next !== -1) return [words.slice(0, next), words.slice(next + 1)].flatMap(curl);
  const args = new Arguments(words, { short: "AbcCdDeEFHKmoPQrtTuUwxXyYz", long: ["output", "output-dir", ...CURL_FILES] });
  const folder = args.values("--output-dir").at(-1) ?? ".";
  const named = args.values("o", "--output").filter((path) => path !== "-");
  return [
    ...named.map((path) => under(folder, path)),
    ...(args.has("O", "--remote-name", "--remote-name-all") ? [folder] : []),
    ...args.values("D", "c", ...CURL_FILES.map((name) => `--${name}`)).filter((path) => path !== "-"),
  ];
}

const TAR_VALUES = "fCTXbgI";

/** `tar xfC a dir`: without a dash, the options take their values from the words behind them in turn. */
function withDashes([first, ...rest]: readonly Word[]): Word[] {
  if (!/^[A-Za-z]+$/u.test(first.token)) return [first, ...rest];
  const values = [...rest];
  const options = Array.from(first.token).flatMap((letter) => {
    const flag = { token: `-${letter}`, paths: [`-${letter}`] };
    return TAR_VALUES.includes(letter) ? [flag, ...values.splice(0, 1)] : [flag];
  });
  return [...options, ...values];
}

function tar(words: readonly Word[]): string[] {
  if (words.length === 0) return [];
  const args = new Arguments(withDashes(words), { short: TAR_VALUES, long: ["file", "directory", "files-from", "exclude-from", "exclude", "strip-components", "transform", "use-compress-program"] });
  const folders = enteredFolders(args.values("C", "--directory"));
  // `-C` holds for the operands behind it. Their order is not kept here, so each operand counts in every folder.
  const operandsIn = (places: readonly string[]) => places.flatMap((folder) => args.paths().map((path) => under(folder, path)));
  if (args.has("c", "r", "u", "A", "--create", "--append", "--update", "--catenate", "--concatenate", "--delete")) {
    return [...args.values("f", "--file"), ...(args.has("--remove-files") ? operandsIn([".", ...folders]) : [])];
  }
  if (!args.has("x", "--extract", "--get") || args.has("O", "--to-stdout")) return [];
  const places = folders.length > 0 ? folders : ["."];
  return [...places, ...operandsIn(places)];
}

function unzip(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "dP" });
  if (args.has("l", "t", "v", "Z", "z", "p", "c") || args.operands.length === 0) return [];
  const folder = args.values("d");
  return folder.length > 0 ? folder : ["."];
}

const GIT_VALUES = ["git-dir", "work-tree", "namespace"];

/** `git clean` in the folder that `-C` or `--work-tree` names. */
function git(words: readonly Word[]): string[] {
  const takesValue = new Set(["-C", "-c", ...GIT_VALUES.map((name) => `--${name}`)]);
  const start = words.findIndex(({ token }, index) => !isFlag(token) && (index === 0 || !takesValue.has(words[index - 1].token)));
  if (start === -1 || words[start].token !== "clean") return [];
  const before = new Arguments(words.slice(0, start), { short: "Cc", long: GIT_VALUES });
  const args = new Arguments(words.slice(start + 1), { short: "e", long: ["exclude"] });
  if (args.has("n", "--dry-run")) return [];
  const folder = enteredFolders(before.values("C", "--work-tree")).at(-1) ?? ".";
  return args.operands.length > 0 ? args.paths().map((path) => under(folder, path)) : [folder];
}

const operandsAfter = (spec: OptionSpec) => (words: readonly Word[]) => new Arguments(words, spec).paths();

const WRITERS: ReadonlyMap<string, (words: readonly Word[]) => string[]> = new Map([
  ["sed", sed],
  ["perl", perl],
  ["ruby", perl],
  ["chmod", chmod],
  ["touch", operandsAfter({ short: "dtrA", long: ["date", "reference", "time"] })],
  ["mkdir", operandsAfter({ short: "m", long: ["mode"] })],
  ["truncate", operandsAfter({ short: "sr", long: ["size", "reference"] })],
  ["ln", ln],
  ["install", install],
  ["rsync", rsync],
  ["curl", curl],
  ["tar", tar],
  ["unzip", unzip],
  ["git", git],
]);

/** GNU's own from Homebrew: `gsed`, `gtar`. Not `gunzip`. */
const GNU_NAME = /^g(?=(?:sed|tar|chmod|touch|mkdir|truncate|ln|install)$)/u;

/** The paths a command writes, by its arguments, or undefined when `name` is none of the commands known here. */
export function writtenArguments(name: string, words: readonly Word[]): string[] | undefined {
  return WRITERS.get(name.replace(GNU_NAME, ""))?.(words);
}
