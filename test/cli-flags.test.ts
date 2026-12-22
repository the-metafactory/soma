import { expect, test } from "bun:test";
import { FlagFault, HOME_FLAGS, flagTable, flagUsage, parseFlags, usageErrors } from "../src/cli/flags";

const TABLE = flagTable({
  "--name": { value: "<text>", required: true },
  "--max-items": { value: "<n>", parse: Number },
  "--tag": { value: "<tag>", repeat: true },
  "--dry-run": {},
  ...HOME_FLAGS,
});
const report = usageErrors("soma sample", `Usage: soma sample ${flagUsage(TABLE)}`);

test("option names and types come from the table", () => {
  const options = parseFlags(TABLE, ["--name", "a", "--tag", "x", "--max-items", "3", "--tag", "y", "--name", "b", "--home-dir", "/h"], report);
  // The annotation is the type check: a wrong inference fails `bun run typecheck`.
  const typed: { name: string; maxItems?: number; tag: string[]; dryRun: boolean; homeDir?: string; somaHome?: string } = options;
  expect(typed).toStrictEqual({ name: "b", maxItems: 3, tag: ["x", "y"], dryRun: false, homeDir: "/h" });
  // @ts-expect-error an optional value flag can be absent
  const maxItems: number = options.maxItems;
  expect(maxItems).toBe(3);
});

test("usage text follows the table order", () => {
  expect(flagUsage(TABLE)).toBe("--name <text> [--max-items <n>] [--tag <tag>]... [--dry-run] [--home-dir <dir>] [--soma-home <dir>]");
});

test("a refusal names the flag and never quotes the argument", () => {
  const message = (args: string[]) => {
    try { parseFlags(TABLE, args, report); } catch (error) { return String(error); }
    return "accepted";
  };
  for (const args of [["private text"], ["--private-text"], ["--name=private text"], ["--dry-run", "private text"], ["toString"]]) {
    expect(message(args)).toStartWith("SomaCliError: soma sample: unsupported argument. Usage: soma sample --name");
  }
  expect(message(["--name", "--dry-run"])).toContain("--name requires a value");
  expect(message(["--dry-run"])).toContain("--name is required");
});

test("only a FlagFault becomes a usage error", () => {
  const broken = flagTable({ "--name": { value: "<text>", parse: (): string => { throw new TypeError("a bug"); } } });
  expect(() => parseFlags(broken, ["--name", "a"], report)).toThrow(TypeError);
  const refusing = flagTable({ "--name": { value: "<text>", parse: (): string => { throw new FlagFault("invalid", "--name is taken"); } } });
  expect(() => parseFlags(refusing, ["--name", "a"], report)).toThrow("soma sample: --name is taken. Usage:");
});

test("a command can take the arguments that are not in its table", () => {
  const others: string[] = [];
  const options = parseFlags(TABLE, ["first", "--name", "a", "--else", "-x", "--dry-run", "last"], report, (argument) => { others.push(argument); });
  expect(options).toMatchObject({ name: "a", dryRun: true });
  expect(others).toEqual(["first", "--else", "-x", "last"]);
  expect(() => parseFlags(TABLE, ["--name", "a", "stray"], report, (argument) => { throw new TypeError(argument); })).toThrow(new TypeError("stray"));
});
