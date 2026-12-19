/** Which forge `soma ship merge` talks to: the one the origin remote's host runs. */
import { classifyHost, createGhCliTransport, createGlabCliTransport, GITHUB_DOTCOM, parseRemoteUrl, runCommand, type Forge } from "../graph/index";
import { createGitHubShipForge } from "./github";
import { createGitLabShipForge } from "./gitlab";
import type { ShipForge } from "./merge";

export interface ShipForgeDeps {
  classifyHost: (host: string) => Promise<Forge | undefined>;
}

/**
 * The forge for the repository `cwd`'s origin remote names: the directory the
 * grant covers decides the repository. Only the repository's own config is read,
 * with every `GIT_*` variable dropped: those and a `url.*.insteadOf` rewrite
 * would name another repository. github.com is GitHub; any other host must
 * answer as GitLab, the same probe `soma graph` uses, or the merge is refused.
 */
export async function shipForgeFor(cwd: string, deps: ShipForgeDeps = { classifyHost: (host) => classifyHost(host) }): Promise<ShipForge> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].toUpperCase().startsWith("GIT_")),
  );
  const remote = await runCommand({ argv: ["git", "config", "--local", "--get", "remote.origin.url"], timeoutSec: 30, cwd, env });
  const location = remote.exitCode === 0 ? parseRemoteUrl(remote.stdout) : undefined;
  if (location === undefined) throw new Error(`soma ship merge: ${cwd} has no origin remote that names a repository.`);
  if (location.host === GITHUB_DOTCOM) return createGitHubShipForge(location.path, createGhCliTransport({ hostname: GITHUB_DOTCOM, cwd }));
  const forge = await deps.classifyHost(location.host);
  if (forge !== "gitlab") {
    throw new Error(`soma ship merge: ${location.host} is not github.com and did not answer GET /api/v4/version as GitLab; no other forge is supported.`);
  }
  return createGitLabShipForge(location.path, createGlabCliTransport({ hostname: location.host, cwd }));
}
