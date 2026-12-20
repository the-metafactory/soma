import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { installSpecWithHooksFor } from "./install-hooks-registry";
import { installSpecFor, isRegisteredInstallSubstrate } from "./install-spec-registry";
import type { HomeProjectionBuildContext } from "./install-spec";
import { writeProjection } from "./projection";
import { defaultSomaHome, defaultSomaRepoPath } from "../core";
import type { Projection, SomaHomeProjection, SomaHomeProjectionOptions, WrittenProjection } from "./types";
import type { ProjectionSubstrate } from "../core/types";
import type { ProjectionInput } from "../home/types";
import { assertPublicSafeInstallTarget, assertPublicSafeProjection, PUBLIC_SAFE_BUN, PUBLIC_SAFE_HOME, PUBLIC_SAFE_SOMA_HOME, PUBLIC_SAFE_SOMA_REPO, publicSafePrivateMarkers, scrubProjectionInputForPublicSafe } from "./public-safe";
import type { InstallSubstrate } from "../policy/types";

export function resolveHomeProjectionPaths(
  substrate: ProjectionSubstrate,
  options: SomaHomeProjectionOptions = {},
): Omit<SomaHomeProjection, "bundle"> {
  if (!isRegisteredInstallSubstrate(substrate)) {
    throw new Error(`Home projection is not implemented for substrate: ${substrate}`);
  }

  const homeDir = resolve(options.homeDir ?? homedir());
  const spec = installSpecFor(substrate);

  return {
    substrate,
    somaHome: defaultSomaHome({ homeDir, somaHome: options.somaHome }),
    substrateHome: resolve(options.substrateHome ?? join(homeDir, spec.defaultHome)),
  };
}

function maybeCodeOnlyProjection(
  projection: Projection,
  options: SomaHomeProjectionOptions,
  isSkillProjectionPath: (path: string) => boolean,
): Projection {
  if (options.codeOnly !== true) return projection;
  return { ...projection, files: projection.files.filter((file) => !isSkillProjectionPath(file.path)) };
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- S ties the substrate to its install spec's build context in the body
function buildHomeProjectionFor<S extends InstallSubstrate>(
  substrate: S,
  input: ProjectionInput,
  options: SomaHomeProjectionOptions = {},
): SomaHomeProjection {
  const paths = resolveHomeProjectionPaths(substrate, options);
  const homeDir = resolve(options.homeDir ?? homedir());
  const spec = installSpecWithHooksFor(substrate);
  const publicSafe = options.publicSafe === true ? { somaHome: paths.somaHome, homeDir, officialSkills: options.officialSkills } : undefined;
  // Public-safe output must not name this machine's paths, so the adapter
  // builds against placeholders; the returned paths still say where to write.
  const context: HomeProjectionBuildContext<S> = publicSafe === undefined
    ? {
        substrate,
        homeDir,
        somaHome: paths.somaHome,
        substrateHome: paths.substrateHome,
        somaRepoPath: resolve(options.somaRepoPath ?? defaultSomaRepoPath()),
      }
    : {
        substrate,
        homeDir: PUBLIC_SAFE_HOME,
        somaHome: PUBLIC_SAFE_SOMA_HOME,
        substrateHome: join(PUBLIC_SAFE_HOME, spec.defaultHome),
        somaRepoPath: PUBLIC_SAFE_SOMA_REPO,
        bunPath: PUBLIC_SAFE_BUN,
      };
  const projectionInput = publicSafe === undefined ? input : scrubProjectionInputForPublicSafe(input, publicSafe);
  const projection = options.workspace === true && spec.workspaceProjection
    ? spec.workspaceProjection.build(projectionInput)
    : spec.homeProjection.build(projectionInput, context);
  const bundle = maybeCodeOnlyProjection(projection, options, spec.homeProjection.isSkillProjectionPath);
  if (publicSafe !== undefined) assertPublicSafeProjection(bundle.files, publicSafePrivateMarkers(input, publicSafe));

  return { ...paths, bundle };
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- S ties the substrate to its install spec in the body
async function installHomeProjectionFor<S extends InstallSubstrate>(
  substrate: S,
  input: ProjectionInput,
  options: SomaHomeProjectionOptions = {},
): Promise<WrittenProjection> {
  // Every exported installer writes through here, so the guard installSoma
  // applies also holds for a library caller: a scrubbed projection never
  // replaces the home install.
  if (options.publicSafe === true) {
    assertPublicSafeInstallTarget(options.substrateHome, resolve(options.homeDir ?? homedir()), installSpecWithHooksFor(substrate));
  }
  const projection = buildHomeProjectionFor(substrate, input, options);
  return (await installSpecWithHooksFor(substrate).homeProjection.write?.(projection, options)) ?? writeProjection(projection.bundle, projection.substrateHome);
}

// Public compatibility interfaces. Native build/write facts live with the adapter install specs.
export function buildCodexHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("codex", input, options);
}

export async function installCodexHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("codex", input, options);
}

export function buildPiDevHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("pi-dev", input, options);
}

export async function installPiDevHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("pi-dev", input, options);
}

export function buildClaudeCodeHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("claude-code", input, options);
}

export async function installClaudeCodeHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("claude-code", input, options);
}

export function buildCursorHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("cursor", input, options);
}

export async function installCursorHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("cursor", input, options);
}

export function buildGrokHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("grok", input, options);
}

export async function installGrokHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("grok", input, options);
}

export function buildDshHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("dsh", input, options);
}

export async function installDshHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("dsh", input, options);
}

export function buildAntigravityHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("antigravity", input, options);
}

export async function installAntigravityHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("antigravity", input, options);
}

export function buildAnthropicCoworkHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): SomaHomeProjection {
  return buildHomeProjectionFor("anthropic-cowork", input, options);
}

export async function installAnthropicCoworkHomeProjection(input: ProjectionInput, options: SomaHomeProjectionOptions = {}): Promise<WrittenProjection> {
  return installHomeProjectionFor("anthropic-cowork", input, options);
}

/** Generic caller surface; lookup is through adapter-owned install facts. */
export function buildSubstrateHomeProjection(
  substrate: InstallSubstrate,
  input: ProjectionInput,
  options: SomaHomeProjectionOptions = {},
): SomaHomeProjection {
  return buildHomeProjectionFor(substrate, input, options);
}

/** Generic write surface; mirrors {@link buildSubstrateHomeProjection}. */
export async function installSubstrateHomeProjection(
  substrate: InstallSubstrate,
  input: ProjectionInput,
  options: SomaHomeProjectionOptions = {},
): Promise<WrittenProjection> {
  return installHomeProjectionFor(substrate, input, options);
}
