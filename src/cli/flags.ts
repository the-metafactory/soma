import { SomaCliError } from "./errors";
import { optionValue } from "./parse-utils";

/** A flag that takes the next argument as its value. */
export interface ValueFlag {
  /** Shown after the flag in usage text, for example `<dir>`. */
  value: string;
  /**
   * Convert the raw text; throw a `FlagFault` to refuse it, without quoting it.
   * Returning undefined leaves the flag unset, so `required` still applies.
   */
  parse?: (value: string) => unknown;
  /** true: refused when unset. "by-caller": shown as required, but the command checks it. */
  required?: true | "by-caller";
  /** Collect every value, in order. Without it the last value wins. */
  repeat?: true;
  /** Refuse a second occurrence. */
  once?: true;
  /** A missing value is an empty string, not an error. */
  emptyWhenMissing?: true;
}

/** A flag without a value: true when present. */
export interface SwitchFlag {
  value?: undefined;
  required?: true | "by-caller";
  once?: true;
}

export type FlagTable = Readonly<Record<`--${string}`, ValueFlag | SwitchFlag>>;

type CamelCase<S extends string> = S extends `${infer Head}-${infer Tail}` ? `${Head}${Capitalize<CamelCase<Tail>>}` : S;
type OptionName<Flag> = Flag extends `--${infer Name}` ? CamelCase<Name> : never;
type SingleValue<Spec> = Spec extends { parse: (value: string) => infer Parsed } ? Exclude<Parsed, undefined> : string;
type OptionValue<Spec> = Spec extends { value: string }
  ? Spec extends { repeat: true } ? SingleValue<Spec>[] : SingleValue<Spec>
  : boolean;
type AlwaysSet<Spec> = Spec extends { value: string }
  ? Spec extends { required: true } | { repeat: true } ? true : false
  : true;

/** `--tana-tag` becomes `tanaTag`. A value flag that was not given has no key. */
export type FlagOptions<Table> =
  & { [Flag in keyof Table as AlwaysSet<Table[Flag]> extends true ? OptionName<Flag> : never]: OptionValue<Table[Flag]> }
  & { [Flag in keyof Table as AlwaysSet<Table[Flag]> extends true ? never : OptionName<Flag>]?: OptionValue<Table[Flag]> };

/**
 * Why the arguments were refused. The message names flags from the table and
 * never quotes what was typed, because that can be private text.
 */
export class FlagFault extends Error {
  constructor(readonly kind: "unknown" | "missing-value" | "duplicate" | "invalid" | "required", message: string) {
    super(message);
    this.name = "FlagFault";
  }
}

/** Declare a table; its option types are inferred from the entries. */
export function flagTable<const Table extends FlagTable>(table: Table): Table {
  return table;
}

/** Spread into the table of each command that reads a Soma home. */
export const HOME_FLAGS = flagTable({
  "--home-dir": { value: "<dir>" },
  "--soma-home": { value: "<dir>" },
});

/** The table's flags as usage text, in table order. */
export function flagUsage(table: FlagTable): string {
  return Object.entries(table).map(([flag, spec]) => {
    const shown = spec.value === undefined ? flag : `${flag} ${spec.value}`;
    const optional = spec.required === undefined ? `[${shown}]` : shown;
    return spec.value !== undefined && spec.repeat ? `${optional}...` : optional;
  }).join(" ");
}

/** Usage text for flags that exclude each other: `[--a|--b <n>]`. */
export function oneOfUsage(table: FlagTable): string {
  return flagUsage(table).replaceAll("] [", "|");
}

/** The standard refusal: `<command>: <reason>. <usage>`, exit 2. */
export function usageErrors(command: string, usage: string): (reason: string | FlagFault) => SomaCliError {
  return (reason) => new SomaCliError(`${command}: ${typeof reason === "string" ? reason : reason.message}. ${usage}`, 2);
}

/** The refusal of the commands that exit 1 on a bad flag: a plain error, without usage. */
export function flagError(fault: FlagFault): Error {
  return new Error(`${fault.message}.`);
}

/** A `parse` for whole numbers from 1. `Number`, not `parseInt`, so "2.5" is refused instead of read as 2. */
export function positiveInteger(flag: string): (value: string) => number {
  return (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) throw new FlagFault("invalid", `${flag} must be a positive integer`);
    return parsed;
  };
}

/** Name every missing flag at once, and give the values back as set. */
export function requireTogether<Values extends Record<`--${string}`, unknown>>(
  command: string, values: Values,
): { [Flag in keyof Values]: NonNullable<Values[Flag]> } {
  const missing = Object.keys(values).filter((flag) => values[flag as keyof Values] === undefined);
  if (missing.length > 0) throw new Error(`soma ${command} is missing required option(s): ${missing.join(", ")}.`);
  return values as { [Flag in keyof Values]: NonNullable<Values[Flag]> };
}

/** An `other` for `parseFlags` that, unlike the default, quotes the refused argument. */
export function refuseUnknown(argument: string): never {
  throw new Error(`Unknown option: ${argument}`);
}

/** `refuseUnknown`, with the usage text on the next line. */
export function refuseWithUsage(usage: string): (argument: string) => never {
  return (argument) => { throw new Error(`Unknown option: ${argument}\n${usage}`); };
}

/** The options that were given. An option that was not given is left out, not set to undefined. */
export function whenSet<Options extends object>(options: Options): { [Key in keyof Options]?: Exclude<Options[Key], undefined> } {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as { [Key in keyof Options]?: Exclude<Options[Key], undefined> };
}

/**
 * The switch from `table` that comes last in `args`, for switches that override
 * each other. A match is never a flag's value: no value starts with `--`.
 */
export function lastSwitch<const Table extends Readonly<Record<`--${string}`, SwitchFlag>>>(table: Table, args: readonly string[]): keyof Table | undefined {
  return [...args].reverse().find((argument): argument is keyof Table & string => Object.hasOwn(table, argument));
}

function optionName(flag: string): string {
  return flag.slice(2).replace(/-(.)/g, (_match, letter: string) => letter.toUpperCase());
}

/** Refuse an argument that is not in the table. */
function unsupported(): never {
  throw new FlagFault("unknown", "unsupported argument");
}

function readFlags(table: FlagTable, args: readonly string[], other: (argument: string) => void): Record<string, unknown> {
  const specs = new Map(Object.entries(table));
  const given = new Map<string, unknown[]>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const spec = specs.get(flag);
    if (spec === undefined) {
      other(flag);
      continue;
    }
    const values = given.get(flag) ?? [];
    given.set(flag, values);
    const raw = optionValue(args, index) ?? (spec.value === undefined || spec.emptyWhenMissing ? "" : undefined);
    if (raw === undefined) throw new FlagFault("missing-value", `${flag} requires a value`);
    if (spec.once && values.length > 0) throw new FlagFault("duplicate", `${flag} may only be supplied once`);
    if (spec.value === undefined) {
      values.push(true);
      continue;
    }
    values.push(spec.parse ? spec.parse(raw) : raw);
    // A following flag was not taken as the value, so it is read next.
    if (!args[index + 1]?.startsWith("--")) index += 1;
  }

  const options: Record<string, unknown> = {};
  for (const [flag, spec] of specs) {
    const values = given.get(flag) ?? [];
    const option = spec.value === undefined ? values.length > 0 : spec.repeat ? values : values.at(-1);
    if (spec.required === true && (option === undefined || option === false)) throw new FlagFault("required", `${flag} is required`);
    if (option !== undefined) options[optionName(flag)] = option;
  }
  return options;
}

/**
 * Read `args` against the table. Every refusal goes through `report`, which
 * turns the fault into the command's error; `usageErrors` is the usual one.
 * `other` gets each argument that is not in the table, in order, to collect or
 * to refuse with the command's own error; by default it is refused.
 */
export function parseFlags<Table extends FlagTable>(
  table: Table, args: readonly string[], report: (fault: FlagFault) => Error,
  other: (argument: string) => void = unsupported,
): FlagOptions<Table> {
  try {
    return readFlags(table, args, other) as FlagOptions<Table>;
  } catch (error) {
    throw error instanceof FlagFault ? report(error) : error;
  }
}
