/**
 * Component manifest: which `src` file belongs to which component, and which
 * components each one may import. `scripts/check-boundaries.ts` enforces it in
 * CI (node #795).
 *
 * File rules are globs over the file stem: the repo-relative path with its
 * `.ts` / `.mjs` / `.d.ts` extension removed. `*` matches within one path
 * segment, `**` across segments. A file belongs to a component when it matches
 * one of its `files` rules and none of its `exclude` rules; every `src` file
 * must belong to exactly one component.
 *
 * This module belongs to `core`.
 */
import { SUBSTRATE_IDS } from "./core/types";

export interface ComponentUnit {
  files: readonly string[];
}

export interface ComponentSpec<Name extends string = string> {
  files: readonly string[];
  exclude?: readonly string[];
  mayImport: readonly Name[];
  /** Absent until the component is relocated; then only these stems may be imported from outside. */
  publicEntries?: readonly string[];
  /** Nested sub-boundaries: a file in one unit may not import a file of another unit. */
  units?: Readonly<Record<string, ComponentUnit>>;
  /**
   * Stems a process starts from. When set, the closure ceiling measures
   * start-up cost: it starts from these files and follows only edges that load
   * code when a file loads, not a dynamic `import()` or a type-only import.
   */
  startupEntries?: readonly string[];
}

export type ComponentManifest<Name extends string = string> = Readonly<Record<Name, ComponentSpec<Name>>>;

export const componentNames = [
  "core",
  "events",
  "memory",
  "purpose",
  "vsa",
  "tools",
  "policy",
  "home",
  "algorithm",
  "router",
  "graph",
  "execution",
  "substrates",
  "migrate",
  "flows-goals",
  "flows-errata",
  "flows-lifecycle",
  "flows-onboarding",
  "jobs",
  "skill-check",
  "ship",
  "replicate",
  "mcp",
  "cli",
] as const;

export type ComponentName = (typeof componentNames)[number];

const substrateUnitNames = SUBSTRATE_IDS.filter((id) => id !== "cortex" && id !== "custom");

function substrateUnit(name: string): ComponentUnit {
  return { files: [`src/substrates/adapters/${name}/**`, `src/substrates/adapters/${name}`] };
}

export const components: ComponentManifest<ComponentName> = {
  core: {
    files: ["src/core/**", "src/components"],
    mayImport: [],
    // dir-lock.ts is its own entry, outside index.ts: it imports bun:ffi, and pi loads extensions that import the barrel under Node.
    // Keep the portable directory lock out of the skill checker’s dependency closure.
    // soma-home.ts is the leaf home resolver, so the CLI launcher and goal references resolve SOMA_HOME without the barrel.
    publicEntries: ["src/core/index.ts", "src/core/types.ts", "src/core/dir-lock.ts", "src/core/portable-directory-lock.ts", "src/core/soma-home.ts"],
  },
  events: {
    files: ["src/events/**"],
    mayImport: ["core"],
    publicEntries: ["src/events/index.ts"],
  },
  memory: {
    files: ["src/memory/**"],
    mayImport: ["core", "events"],
    publicEntries: [
      "src/memory/index.ts",
      "src/memory/types.ts",
      "src/memory/memory-readmes.ts",
      "src/memory/memory-note.ts",
      "src/memory/memory-episodic.ts",
      "src/memory/memory-index.ts",
      "src/memory/memory-write.ts",
    ],
  },
  // Typed goal records (soma#784): Soma owns Purpose (docs/boundaries.md).
  purpose: {
    files: ["src/goal-records", "src/goal-reference"],
    mayImport: ["core"],
  },
  vsa: {
    files: ["src/vsa/**"],
    publicEntries: ["src/vsa/index.ts", "src/vsa/types.ts", "src/vsa/vsa-project.ts"],
    mayImport: ["core", "events", "memory", "purpose"],
  },
  tools: {
    files: ["src/tools/**"],
    publicEntries: [
      "src/tools/index.ts",
      "src/tools/inference/index.ts",
      "src/tools/learning/index.ts",
      "src/tools/relationship/index.ts",
      "src/tools/wisdom/index.ts",
    ],
    mayImport: ["core"],
  },
  policy: {
    files: ["src/policy/**"],
    publicEntries: [
      "src/policy/index.ts",
      "src/policy/types.ts",
      // Leaf entries preserve the small home, install and pi.dev import graphs.
      "src/policy/behavior-policy.ts",
      "src/policy/self-healing-doctrine.ts",
      "src/policy/private-roots.ts",
      "src/policy/projection-private-roots.ts",
      "src/policy/policy.ts",
      "src/policy/policy-path-guard.ts",
      "src/policy/policy-targets.ts",
      "src/policy/shell-policy-core.ts",
      "src/policy/policy-audit.ts",
      "src/policy/inbound-security.ts",
      "src/policy/runtime-policy.ts",
      "src/policy/tool-policy-guard.ts",
      "src/policy/codex-tool-dialect.ts",
      "src/policy/grok-tool-dialect.ts",
      "src/policy/permissions.ts",
      "src/policy/principal-presence.ts",
    ],
    mayImport: ["core", "events", "tools"],
  },
  home: {
    files: ["src/home/**"],
    // Leaf entries keep type, reference-code and hook-registration consumers
    // from loading the profile, snapshots and resource readers through index.
    publicEntries: [
      "src/home/index.ts",
      "src/home/types.ts",
      "src/home/communication-contract.ts",
      "src/home/lifecycle-registry.ts",
    ],
    mayImport: ["core", "events", "memory", "purpose", "vsa", "policy"],
  },
  algorithm: {
    files: ["src/algorithm/**"],
    // Direct CLI entries preserve the classify import closure without the barrel.
    publicEntries: [
      "src/algorithm/index.ts",
      "src/algorithm/types.ts",
      "src/algorithm/algorithm.ts",
      "src/algorithm/algorithm-store.ts",
      "src/algorithm/algorithm-classifier.ts",
      "src/algorithm/algorithm-reflection-digest.ts",
      "src/algorithm/algorithm-reflection-import.ts",
      "src/algorithm/algorithm-capabilities.ts",
      "src/algorithm/algorithm-provenance.ts",
      "src/algorithm/algorithm-lifecycle.ts",
      "src/algorithm/algorithm-render.ts",
    ],
    mayImport: ["core", "home", "vsa", "graph"],
  },
  router: {
    files: ["src/router/**"],
    publicEntries: ["src/router/index.ts"],
    mayImport: ["core", "algorithm"],
  },
  // Node #810's single entry still holds for runtime consumers of the whole graph.
  // A type-only consumer reads types.ts, which declares its types in place, and a
  // consumer of one helper reads the leaf that declares it, so neither counts the
  // barrel's closure.
  graph: {
    files: ["src/graph/**"],
    publicEntries: [
      "src/graph/index.ts",
      "src/graph/types.ts",
      "src/graph/work-graph-ref.ts",
      "src/graph/proposal-file.ts",
      "src/graph/work-graph-probes.ts",
      "src/graph/work-graph-github.ts",
      "src/graph/work-graph-bridge.ts",
    ],
    mayImport: ["core"],
  },
  execution: {
    files: ["src/execution/**"],
    publicEntries: ["src/execution/index.ts"],
    mayImport: ["core"],
  },
  substrates: {
    // Leaf entries keep shared types, hook/bootstrap and migration consumers off the adapter barrel.
    publicEntries: [
      "src/substrates/index.ts",
      "src/substrates/types.ts",
      "src/substrates/runtime-artifact.ts",
      "src/substrates/projection-self-repair.ts",
      "src/substrates/home-projection.ts",
      "src/substrates/install-spec-registry.ts",
      "src/substrates/install-hooks-registry.ts",
      "src/substrates/adapters/session-env.ts",
      "src/substrates/skill-content-slug.ts",
      "src/substrates/skill-content-normalizer.ts",
      "src/substrates/skill-content-noise.ts",
      "src/substrates/adapters/pi-dev/skill-projection.ts",
    ],
    files: [
      "src/substrates/**",
    ],
    mayImport: ["core", "events", "memory", "purpose", "vsa", "policy", "home", "algorithm", "router", "execution"],
    units: Object.fromEntries(substrateUnitNames.map((name) => [name, substrateUnit(name)])),
  },
  migrate: {
    files: ["src/migrate/**"],
    publicEntries: ["src/migrate/index.ts", "src/migrate/types.ts"],
    mayImport: ["core", "home", "substrates"],
  },
  // Flow orchestrators, split by domain (soma#1406 follow-up): each domain is
  // its own component, so a CLI command's import closure follows only the
  // domains whose entries it reaches; a cross-domain helper is a leaf entry
  // rather than the other domain's barrel.
  "flows-goals": {
    files: ["src/flows/goals/**"],
    publicEntries: [
      "src/flows/goals/index.ts",
      "src/flows/goals/run-ledger.ts",
      "src/flows/goals/workdays.ts",
    ],
    mayImport: ["core", "events", "vsa", "purpose", "graph", "tools", "home", "substrates"],
  },
  "flows-errata": {
    files: ["src/flows/errata/**"],
    publicEntries: ["src/flows/errata/index.ts", "src/flows/errata/types.ts"],
    mayImport: ["core", "events", "memory", "graph", "home", "algorithm", "flows-goals", "flows-lifecycle"],
  },
  "flows-lifecycle": {
    files: ["src/flows/lifecycle/**"],
    publicEntries: [
      "src/flows/lifecycle/index.ts",
      "src/flows/lifecycle/types.ts",
      "src/flows/lifecycle/feedback.ts",
      "src/flows/lifecycle/lifecycle.ts",
    ],
    mayImport: [
      "core",
      "events",
      "memory",
      "vsa",
      "tools",
      "policy",
      "home",
      "algorithm",
      "execution",
      "substrates",
    ],
  },
  "flows-onboarding": {
    files: ["src/flows/onboarding/**"],
    publicEntries: ["src/flows/onboarding/index.ts", "src/flows/onboarding/types.ts"],
    mayImport: ["core", "memory", "vsa", "home", "migrate", "policy", "substrates", "flows-lifecycle"],
  },
  jobs: {
    files: ["src/jobs/**"],
    publicEntries: ["src/jobs/index.ts"],
    mayImport: [],
  },
  // The skill contract lint (node #1196): reads markdown, imports only core.
  "skill-check": {
    files: ["src/skill-check/**"],
    publicEntries: ["src/skill-check/index.ts"],
    mayImport: ["core"],
  },
  // The merge gate behind `soma ship merge` (node #1286).
  ship: {
    files: ["src/ship/**"],
    publicEntries: ["src/ship/index.ts"],
    mayImport: ["core", "graph", "policy"],
  },
  // Home replication, `soma replicate` (DD-11).
  replicate: {
    files: ["src/replicate/**"],
    publicEntries: ["src/replicate/index.ts"],
    mayImport: ["core", "events", "home"],
  },
  // The read-only MCP server behind `soma mcp serve` (DD-10, docs/mcp-server.md).
  mcp: {
    files: ["src/mcp/**"],
    publicEntries: ["src/mcp/index.ts"],
    mayImport: ["core", "memory", "vsa", "home", "algorithm"],
  },
  cli: {
    files: ["src/cli", "src/cli-launcher", "src/cli/**"],
    mayImport: componentNames.filter((name) => name !== "cli"),
    // `soma` and arc's launcher, plus the workers the policy-guard and
    // mode-classifier hooks start by path on every tool call and prompt (#604).
    startupEntries: ["src/cli", "src/cli-launcher", "src/cli/policy-worker", "src/cli/mode-classifier-worker"],
  },
};
