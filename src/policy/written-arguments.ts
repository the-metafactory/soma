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

  /** The paths of the operands from `start` to before `end`. */
  paths(start = 0, end?: number): string[] {
    return this.operands.slice(start, end).flatMap(({ paths }) => paths);
  }
}

/** `path` as seen from `dir`. */
function under(dir: string, path: string): string {
  return /^[/~$]/u.test(path) ? path : `${dir}/${path}`;
}

/** Every name counts in every folder the command may write in, so a short command can name millions of paths. */
const MAX_COMBINATIONS = 4096;

/** Throws when a command names more paths than can be judged, so the guard refuses the call. */
export function checkCombinations(count: number): void {
  if (count > MAX_COMBINATIONS) throw new Error("The command writes to too many combinations of folders and names to be judged.");
}

/** Every folder a chain of `-C` options enters. Each may stand in all those before it. */
function enteredFolders(folders: readonly string[]): string[] {
  checkCombinations(folders.length ** 2);
  let current = ".";
  return folders.map((folder) => (current = under(current, folder)));
}

/** Every name in every folder. */
function inEach(folders: readonly string[], names: readonly string[]): string[] {
  if (folders.length > 1) checkCombinations(folders.length * names.length);
  return folders.flatMap((folder) => names.map((name) => under(folder, name)));
}

/** `ln` and `install` write their last operand, or the folder of `-t`. If it is a folder, each source gets its name there. */
function destination(args: Arguments): string[] {
  const folder = args.values("t", "--target-directory");
  if (folder.length > 0) return [...folder, ...inEach(folder, args.paths().map((path) => basename(path)))];
  if (args.operands.length < 2) return [];
  const last = args.paths(-1);
  return [...last, ...inEach(last, args.paths(0, -1).map((path) => basename(path)))];
}

function sed(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "ef", attached: "iI", long: ["expression", "file"] });
  if (!args.has("i", "I", "--in-place")) return [];
  if (args.has("e", "f", "--expression", "--file")) return args.paths();
  // macOS: `sed -i .bak s/a/b/ file`.
  return args.paths(args.operands.at(0)?.token.startsWith(".") ? 2 : 1);
}

/** The files `perl -pi -e … file` or `ruby` changes: all operands with `-e`, and all but the script without it. */
function editedInPlace(args: Arguments): string[] {
  return args.has("i") ? args.paths(args.has("e", "E") ? 0 : 1) : [];
}

function perl(words: readonly Word[]): string[] {
  return editedInPlace(new Arguments(words, { short: "eEIr", attached: "iMmF" }));
}

/** `-C dir` and `-X dir` work in `dir`. */
function ruby(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "eEIrCX", attached: "iF" });
  return inEach([enteredFolders(args.values("C", "X")).at(-1) ?? "."], editedInPlace(args));
}

function chmod(words: readonly Word[]): string[] {
  // `chmod -w file`: the mode looks like an option.
  const isMode = ({ token }: Word) => /^-[rwxXstugo0-7][rwxXstugoa0-7,+=-]*$/u.test(token);
  const args = new Arguments(words.filter((word) => !isMode(word)), { long: ["reference"] });
  // macOS: `-C` only checks the access list, and `-E`, `-N`, `-i` and `-I` change it without a mode.
  if (args.has("C")) return [];
  return args.paths(words.some(isMode) || args.has("--reference", "E", "N", "i", "I") ? 0 : 1);
}

function ln(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "St", long: ["suffix", "target-directory"] });
  const written = destination(args);
  // `ln -s dir/x` makes `x` here.
  return written.length > 0 ? written : args.paths().map((path) => basename(path));
}

function install(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "mogStBfhlM", long: ["mode", "owner", "group", "suffix", "target-directory", "strip-program"] });
  // macOS: `-M` names a log.
  return [...(args.has("d", "--directory") ? args.paths() : destination(args)), ...args.values("M")];
}

const RSYNC_VALUES = ["rsh", "exclude", "include", "exclude-from", "include-from", "files-from", "filter", "backup-dir", "suffix", "temp-dir", "partial-dir", "compare-dest", "copy-dest", "link-dest", "log-file", "out-format", "chmod", "chown", "usermap", "groupmap", "max-size", "min-size", "max-delete", "bwlimit", "timeout", "contimeout", "port", "rsync-path", "info", "debug", "password-file", "modify-window", "write-batch", "only-write-batch", "read-batch", "log-file-format", "sockopts", "address", "protocol", "checksum-seed", "checksum-choice", "compress-choice", "compress-level", "skip-compress", "block-size", "remote-option", "iconv", "outbuf", "stop-after", "stop-at", "max-alloc", "copy-as", "early-input", "config"];
const RSYNC_LOGS = ["--log-file", "--write-batch", "--only-write-batch"];

/** The name `rsync` gives a source in the destination: none for the contents of `a/`, and with `-R` the whole path, or the part behind `/./`. */
function sentNames(source: string, isRelative: boolean): string[] {
  const path = source.replace(/^[^/]*:/u, "");
  if (isRelative) return [path.replace(/^.*\/\.\//u, "").replace(/^[~/]+/u, "")];
  return path.endsWith("/") ? [] : [basename(path)];
}

function rsync(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "efTBM@", long: RSYNC_VALUES });
  const logs = args.values(...RSYNC_LOGS);
  if (args.has("n", "--dry-run", "--list-only", "--only-write-batch")) return logs;
  // `host:dir` is on another machine.
  const isLocal = (path: string) => !/^[^/]*:/u.test(path);
  // A single operand is only listed, unless a batch file holds what to write there.
  const into = args.operands.length > 1 || args.has("--read-batch") ? args.paths(-1).filter(isLocal) : [];
  const names = args.paths(0, -1).flatMap((source) => sentNames(source, args.has("R", "--relative")));
  const temporary = args.values("T", "--temp-dir");
  const beside = args.values("--backup-dir", "--partial-dir");
  const removed = args.has("--remove-source-files") ? args.paths(0, -1).filter(isLocal) : [];
  return [...into, ...inEach(into, [...names, ...beside, ...temporary]), ...removed, ...temporary, ...logs];
}

const CURL_FILES = ["dump-header", "cookie-jar", "trace", "trace-ascii", "stderr", "etag-save", "hsts", "alt-svc", "libcurl", "ssl-sessions"];

/** The name `-O` gives a download: the last part of the path in its URL. */
function remoteName(url: string): string {
  return basename(url.replace(/[?#].*$/su, ""));
}

/** Each transfer has its own options. */
function curl(words: readonly Word[]): string[] {
  const transfers: Word[][] = [[]];
  for (const word of words) {
    if (word.token === "--next" || word.token === "-:") transfers.push([]);
    else transfers[transfers.length - 1].push(word);
  }
  return transfers.flatMap(downloads);
}

function downloads(words: readonly Word[]): string[] {
  const args = new Arguments(words, { short: "AbcCdDeEFHKmoPQrtTuUwxXyYz", long: ["output", "output-dir", "url", "write-out", ...CURL_FILES] });
  const folder = args.values("--output-dir").at(-1) ?? ".";
  const named = args.values("o", "--output").filter((path) => path !== "-");
  return [
    ...named.map((path) => under(folder, path)),
    ...(args.has("O", "--remote-name", "--remote-name-all") ? [folder, ...inEach([folder], [...args.paths(), ...args.values("--url")].map(remoteName))] : []),
    // `-w '%output{file}'` writes the rest of its text to the file.
    ...args.values("w", "--write-out").flatMap((format) => [...format.matchAll(/%output\{(?:>>)?([^}]+)\}/gu)].map(([, file]) => file)),
    ...args.values("D", "c", ...CURL_FILES.map((name) => `--${name}`)).filter((path) => path !== "-"),
  ];
}

const TAR_VALUES = "fCTXbgIFKNV";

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
  const args = new Arguments(withDashes(words), { short: TAR_VALUES, long: ["file", "directory", "cd", "files-from", "exclude-from", "exclude", "include", "strip-components", "transform", "use-compress-program", "listed-incremental", "index-file", "volno-file"] });
  // `-C` holds for the operands behind it. Their order is not kept here, so each operand counts in every folder.
  const folders = enteredFolders(args.values("C", "--directory", "--cd"));
  const notes = args.values("--index-file", "--volno-file");
  if (args.has("c", "r", "u", "A", "--create", "--append", "--update", "--catenate", "--concatenate", "--delete")) {
    const removed = args.has("--remove-files") ? inEach([".", ...folders], args.paths()) : [];
    return [...args.values("f", "--file", "g", "--listed-incremental").filter((path) => path !== "-"), ...removed, ...notes];
  }
  if (!args.has("x", "--extract", "--get") || args.has("O", "--to-stdout")) return notes;
  const entered = folders.length > 0 ? folders : ["."];
  const top = args.values("--one-top-level");
  const places = top.length > 0 ? inEach(entered, top) : entered;
  const stripped = Number(args.values("--strip-components").at(-1) ?? 0);
  // macOS: `--include` picks members too.
  const members = [...args.paths(), ...args.values("--include")].map((path) => (stripped > 0 ? path.split("/").slice(stripped).join("/") : path));
  return [...places, ...inEach(places, members), ...notes];
}

/** `unzip a -x b c -d dir`: the names behind `-x`, up to the next option, are not extracted. */
function withoutExcluded(words: readonly Word[]): Word[] {
  const start = words.findIndex(({ token }) => token === "-x");
  if (start === -1) return [...words];
  const end = words.findIndex(({ token }, index) => index > start && isFlag(token));
  return [...words.slice(0, start), ...(end === -1 ? [] : words.slice(end))];
}

function unzip(words: readonly Word[]): string[] {
  const args = new Arguments(withoutExcluded(words), { short: "dP", attached: "x" });
  // `-T` sets the time of the archive itself.
  if (args.has("T")) return args.paths(0, 1);
  if (args.has("l", "t", "v", "Z", "z", "p", "c") || args.operands.length === 0) return [];
  const folder = args.values("d");
  const places = folder.length > 0 ? folder : ["."];
  // `-j` drops the folders of a member.
  return [...places, ...inEach(places, args.paths(1).map((path) => (args.has("j") ? basename(path) : path)))];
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
  // `-C` holds first. In a folder inside the work tree git cleans that folder, and anywhere else the whole tree.
  const entered = before.values("C");
  const folders = [entered, [...entered, ...before.values("--work-tree").slice(-1)]].map((chain) => enteredFolders(chain).at(-1) ?? ".");
  return args.operands.length > 0 ? inEach(folders, args.paths()) : folders;
}

const operandsAfter = (spec: OptionSpec) => (words: readonly Word[]) => new Arguments(words, spec).paths();

const WRITERS: ReadonlyMap<string, (words: readonly Word[]) => string[]> = new Map([
  ["sed", sed],
  ["perl", perl],
  ["ruby", ruby],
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
