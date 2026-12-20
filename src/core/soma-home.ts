import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface SomaHomeOptions { homeDir?: string; somaHome?: string }
type Env = Readonly<Record<string, string | undefined>>;

/** `SOMA_HOME`, resolved like the `--soma-home` flag; an empty value counts as unset. */
export function somaHomeFromEnv(env: Env = process.env): string | undefined {
  return env.SOMA_HOME === undefined || env.SOMA_HOME === "" ? undefined : resolve(env.SOMA_HOME);
}

/** The one Soma home resolver: the `--soma-home` flag (`somaHome`), then `SOMA_HOME`, then `<homeDir>/.soma`. */
export function defaultSomaHome(options: SomaHomeOptions = {}, env: Env = process.env): string {
  if (options.somaHome !== undefined) return resolve(options.somaHome);
  return somaHomeFromEnv(env) ?? resolve(join(options.homeDir ?? homedir(), ".soma"));
}
