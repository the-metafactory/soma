import { HOME_FLAGS, flagError, parseFlags, type FlagOptions, type FlagTable } from "../flags";

/** The home flags may stand anywhere, also before the action; `local` is every other argument. */
export function readHomes(args: readonly string[]): { homes: FlagOptions<typeof HOME_FLAGS>; local: string[] } {
  const local: string[] = [];
  const homes = parseFlags(HOME_FLAGS, args, flagError, (argument) => { local.push(argument); });
  return { homes, local };
}

/**
 * Read the table's flags and ignore every other argument. A table with value
 * flags must include `HOME_FLAGS` and read the original arguments, not `local`:
 * with the home flags cut out, `--recent --home-dir X 5` would read 5.
 */
export function readKnownFlags<Table extends FlagTable>(table: Table, args: readonly string[]): FlagOptions<Table> {
  return parseFlags(table, args, flagError, () => undefined);
}
