/**
 * The close flow behind {@link WorkGraph.close} (`docs/work-graph.md` §3, DD-16
 * Amendment B, #1462).
 *
 * A caller asks for a close; it never hands over a receipt. This module runs the
 * declared probes, derives the evidence and the attestation, builds the receipt
 * and gates it, because by the time a receipt exists nothing can tell evidence
 * the runtime derived from evidence a caller typed.
 *
 * Two promises callers rely on:
 *
 * - **The refusals in {@link refuseBeforeProbes} cost no probe run.** A probe may
 *   be a 900-second test suite. The gate itself judges the finished receipt, so
 *   what only it checks, such as a mismatched checkpoint id, is refused after.
 * - **Refusals are values.** An expected "no" comes back as a {@link CloseRefusal}
 *   carrying the facts; wording and flag names are the caller's. Only a broken
 *   backend or effect throws.
 *
 * Not on the package's public entry: `WorkGraph.close` is the way in.
 */

import { resolve } from "node:path";
import { limitConcurrency } from "./limit-concurrency";
import { deriveAttestation, findGraphRoot } from "./work-graph-attestation";
import { isProbeRefusal, type ProbeRegistry } from "./work-graph-probe-registry";
import { allProbesPassed, authorizeProbeTree, isProbeEscape, probeDirectory } from "./work-graph-probes";
import {
  agentExternalEvidenceKinds,
  assertCloseTarget,
  assertNodeOpen,
  describeProbeTree,
  estimateReceiptChars,
  hashGatedNodeFields,
  RECEIPT_COMMENT_BUDGET,
  RECEIPT_COMMENT_LIMIT,
  WorkGraphError,
  type CloseEvidence,
  type CloseReceipt,
  type GraphStore,
  type NodeRef,
  type NodeState,
  type Probe,
  type ProbeResult,
  type ProbeTree,
  type Ratification,
  type Reaction,
  type WorkGraphAutonomy,
  type WorkGraphEvidenceKind,
} from "./work-graph";

/** What a caller may say about a close. Everything else on the receipt is derived. */
export interface CloseRequest {
  /**
   * Reads the resolution prose (#556). A function rather than a string because it
   * is called only once the node is known to be open and the supplied evidence is
   * admissible, so a caller reading a file gets those refusals first.
   */
  readResolution?: () => Promise<string>;
  /** Informational evidence. A kind that closes this node's autonomy class is refused. */
  evidence?: readonly CloseEvidence[];
  /** The proposal comment whose reactions ratify or veto; its body stands in for the resolution. */
  proposalCommentId?: string;
  /** Defaults to the node's attached checkpoint. */
  checkpointId?: string;
  /** Defaults to the store's acting identity. */
  identity?: string;
  gist?: string;
  ci?: { checkRunId: string; headSha: string };
  /**
   * Write nothing and return the receipt and the verdict instead.
   *
   * `list-commands` lists command probes rather than running them (#1103): a
   * declared full suite took ten minutes of a loaded host to preview a close
   * nobody was making. The gates still run, so a refused or escaping command
   * probe is still reported; only the execution is deferred. `run-commands` runs
   * them too, as a close does.
   */
  preview?: "list-commands" | "run-commands";
}

/**
 * What a close needs from the machine it runs on. The tracker is reached through
 * the {@link GraphStore}, never through here.
 *
 * The flow trusts these: a caller supplying a runner that lies gets a receipt
 * that lies. The installed binary is the trusted base (§1 clause 5).
 */
export interface CloseEffects {
  /** Runs before anything is read; throws unless this runtime may close. The hash it returns is handed to `describeTool`. */
  assertRuntime: () => Promise<string | undefined>;
  loadProbeRegistry: () => Promise<ProbeRegistry>;
  /** The directory the probes run in, read once per close. */
  probeCwd: () => string;
  /** Describe one probe tree as it stands before the probes run: resolved directory, HEAD, dirty state. */
  describeProbeTree: (dir: string) => Promise<ProbeTree>;
  runProbes: (
    probes: readonly Probe[],
    registry: ProbeRegistry,
    cwd: string,
    options: { listCommands: boolean },
  ) => Promise<ProbeResult[]>;
  /** The receipt's `closedWith` stamp. */
  describeTool: (runtimeHash: string | undefined) => Promise<string>;
  now: () => Date;
}

/** Why a close was refused, in the order the rules are checked. Nothing was written in any of these cases. */
export type CloseRefusal =
  // Before the probes.
  | { reason: "node-closed"; error: WorkGraphError }
  | { reason: "reserved-evidence"; autonomy: WorkGraphAutonomy; reserved: readonly WorkGraphEvidenceKind[]; supplied: readonly CloseEvidence[] }
  | { reason: "resolution-unreadable"; cause: unknown }
  | { reason: "resolution-empty" }
  | { reason: "receipt-too-large"; estimatedChars: number; budget: number; limit: number; probeCount: number; resolutionChars: number }
  | { reason: "resolution-missing" }
  // After them.
  /** `unauthorised` and `escaped` carry each probe's own explanation. They have different fixes, so they stay apart. */
  | { reason: "probes-blocked"; probeCount: number; unauthorised: readonly string[]; escaped: readonly string[] }
  | { reason: "vetoed"; by: string; proposalCommentId: string }
  /** The gate itself, {@link assertCloseTarget}, judging the finished receipt against a fresh read of the node. */
  | { reason: "not-closable"; error: WorkGraphError };

export interface ClosePreview {
  /** What the close would build. Listed probes read `specified`, never passed; `autonomy` is set only at the write. */
  receipt: CloseReceipt;
  /** Accepted on the assumption that every probe in `listed` passes, or refused with the gate's message. */
  verdict: { accepted: true } | { accepted: false; message: string };
  /** Command probes a `list-commands` preview did not run, and where each would. */
  listed: readonly { probe: Probe; dir: string }[];
  /** How many probes the registry refused, and the document that refused them. */
  unauthorised: number;
  registryPath: string;
}

export type CloseOutcome =
  | { status: "closed"; receipt: CloseReceipt }
  | { status: "refused"; refusal: CloseRefusal }
  | ({ status: "preview" } & ClosePreview);

type CloseStore = Pick<
  GraphStore,
  "attestation" | "readNode" | "readComment" | "readCommentReactions" | "actingIdentity" | "checkConfinement" | "close"
>;

function refused(refusal: CloseRefusal): { status: "refused"; refusal: CloseRefusal } {
  return { status: "refused", refusal };
}

/** Run a contract assertion, turning its refusal into a value. Anything but a {@link WorkGraphError} still throws. */
function contractRefusal(check: () => void): WorkGraphError | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    if (error instanceof WorkGraphError) return error;
    throw error;
  }
}

/** Read and check the prose. Named refusals rather than a raw throw: a mistyped path is the most common way a close fails. */
async function readResolution(read: () => Promise<string>): Promise<{ resolution: string } | { refusal: CloseRefusal }> {
  let raw: string;
  try {
    raw = await read();
  } catch (cause) {
    return { refusal: { reason: "resolution-unreadable", cause } };
  }
  const resolution = raw.trim();
  return resolution.length === 0 ? { refusal: { reason: "resolution-empty" } } : { resolution };
}

/**
 * Pick the ratifying reaction (§3.2). A 👎 from the graph root's author is an
 * explicit refusal, so no ratification is taken from that comment at all —
 * otherwise a third party's 👍 could carry a close over the one person whose
 * approval conjunct 4 actually asks for.
 */
export function selectRatification(
  reactions: readonly Reaction[],
  proposalAuthor: string,
  rootAuthor: string | undefined,
): Ratification | undefined {
  if (isVetoed(reactions, rootAuthor)) return undefined;

  const approvals = reactions
    .filter((reaction) => reaction.content === "+1" && reaction.author !== proposalAuthor)
    .sort((left, right) => (left.author < right.author ? -1 : left.author > right.author ? 1 : 0));

  if (approvals.length === 0) return undefined;
  const preferred = approvals.find((reaction) => reaction.author === rootAuthor) ?? approvals[0];
  return { kind: "reaction", id: preferred.id, author: preferred.author };
}

function isVetoed(reactions: readonly Reaction[], rootAuthor: string | undefined): boolean {
  return rootAuthor !== undefined && reactions.some((reaction) => reaction.content === "-1" && reaction.author === rootAuthor);
}

/**
 * The externally checkable pointer for `probed` evidence.
 *
 * The trees, not just their HEADs — a bare sha re-creates the #579 reading,
 * where a receipt names a commit and stays silent about which checkout it came
 * from. Every tree the probes ran in is named, so the pointer covers the whole
 * run rather than one directory standing in for the rest.
 *
 * Withheld — and on an `auto` node, withholding means the close is refused for
 * want of evidence:
 *
 * - **Any probe tree with no readable HEAD.** A directory with no commit anchors
 *   nothing, and one unanchored tree makes the set unanchored: `2/2 passed` next
 *   to a pointer that can only account for one of them is the overstatement this
 *   whole change is about. Pre-#580 the CLI's own HEAD stood in for whatever the
 *   probes used, which could not fail this way because it never described them.
 * - **No probes at all.** Unchanged.
 *
 * A `url`-only run has no tree, and the closing process's HEAD was never an
 * honest anchor for it — the targets are, since a reader re-runs the request.
 */
function probeEvidencePointer(probes: readonly Probe[], trees: readonly ProbeTree[]): string | undefined {
  if (trees.length > 0 && !trees.every((tree) => tree.head !== undefined)) return undefined;
  const targets = probes.flatMap((probe) => (probe.type === "url" ? [probe.target] : []));
  // Both halves, always — a mixed close that named only its trees would say
  // `n/n passed` beside a pointer that silently drops the host checks, which is
  // the same partial accounting the all-or-nothing rule above refuses.
  const parts = [
    ...trees.map((tree) => describeProbeTree(tree)),
    ...(targets.length === 0 ? [] : [`targets: ${targets.join(", ")}`]),
  ];
  return parts.length === 0 ? undefined : parts.join("; ");
}

/** How many pre-flight tree reads may be in flight at once. Small: they are git spawns, and the list is tracker content. */
const PROBE_TREE_READ_CONCURRENCY = 4;

/**
 * Everything the close needs to know about *where* before it runs anything: the
 * one base directory, and a description of every tree the declared probes will
 * actually touch.
 *
 * **Before the probes**, deliberately. The receipt's job is to name the trees
 * that were tested, and a probe is free to write to one — `bun test` leaving a
 * fixture behind would otherwise make the receipt report dirt the probes caused
 * rather than dirt they ran against.
 *
 * **Every directory they resolve to, not the base.** A probe naming its own
 * absolute `cwd`/`repo` ignores the base entirely, so describing the base would
 * describe a tree nothing ran in — the #579 mislabel one indirection along.
 * Usually one directory, so usually one git spawn; none at all for a `url`-only
 * close, which tests a host and no checkout.
 */
async function prepareProbeTrees(
  probes: readonly Probe[],
  effects: CloseEffects,
): Promise<{ probeDir: string; probeTrees: ProbeTree[] }> {
  // Resolved here as well as in the runner: a relative value would authorise and
  // execute as its absolute form while the receipt recorded the relative one,
  // and every "did this probe run outside the tree?" comparison downstream is
  // string equality between the two.
  const probeDir = resolve(effects.probeCwd());
  // Uncontained directories are dropped before the read, not after (#582). This
  // pre-flight spawns `git status` in a directory a **node body** names, and it
  // runs before any gate has refused anything — so a probe whose `repo` escapes
  // the stated tree would get that tree read, and its HEAD published in
  // `probeTrees`, on the way to being refused. The refusal names the path; the
  // receipt does not need to describe a tree nothing was allowed to touch.
  const probeDirs = [
    ...new Set(
      probes.filter((probe) => authorizeProbeTree(probe, probeDir).allowed).flatMap((probe) => probeDirectory(probe, probeDir) ?? []),
    ),
  ];
  // Concurrent, unlike the probes themselves — these are read-only reads of
  // distinct directories, so the reason `runProbes` is sequential (probes share
  // a tree and see each other's side effects) does not apply — but **bounded**,
  // because the directory list is tracker content: a node body declaring a
  // hundred probes with a hundred distinct `cwd`s would otherwise fan out a
  // hundred `git status` processes on the closing machine before the registry
  // has refused a single one of them.
  const bounded = limitConcurrency(PROBE_TREE_READ_CONCURRENCY);
  const probeTrees = await Promise.all(probeDirs.map((dir) => bounded(async () => await effects.describeProbeTree(dir))));
  return { probeDir, probeTrees };
}

/** The refusals that need no probe, in order. Resolves to the prose when none applies. */
async function refuseBeforeProbes(
  state: NodeState,
  request: CloseRequest,
  supplied: readonly CloseEvidence[],
): Promise<{ resolution: string | undefined } | { refusal: CloseRefusal }> {
  // The same rule `assertCloseTarget` applies, run before any probe and in every
  // mode — a preview used to report ACCEPTED on a close the write then refused
  // (#600).
  const closed = contractRefusal(() => { assertNodeOpen(state); });
  if (closed !== undefined) return { refusal: { reason: "node-closed", error: closed } };

  // `assertClosable` counts any admissible-kind entry carrying a pointer, and it
  // cannot tell one the runtime derived from one the caller typed — a receipt is
  // just a receipt by the time it gets there. So the distinction has to be
  // enforced where it still exists: here, where caller-supplied and derived
  // evidence are still separate values. Without this, a hand-written `approved`
  // entry closes an approve-class node with no proposal and no human, which is
  // §3.2 defeated by an argument.
  const reserved = agentExternalEvidenceKinds(state.node.autonomy);
  const usurping = supplied.filter((entry) => reserved.includes(entry.kind));
  if (usurping.length > 0) {
    return { refusal: { reason: "reserved-evidence", autonomy: state.node.autonomy, reserved, supplied: usurping } };
  }

  // Read before anything runs. The prose is the author's, so a typo'd path must
  // cost a re-run of nothing rather than a re-run of `bun test`.
  let resolution: string | undefined;
  if (request.readResolution !== undefined) {
    const read = await readResolution(request.readResolution);
    if ("refusal" in read) return read;
    resolution = read.resolution;
  }

  // Before the probes, because that is the whole point (#527). The receipt POST
  // happens after every probe has run, so an oversized receipt used to fail at
  // the most expensive possible moment — a 900-second `bun test` spent to learn
  // the comment would not fit.
  //
  // Deliberately the only place this is checked: a second, exact check on the
  // rendered receipt would fire *after* the work, which is the outcome this
  // decision moved away from, and two spellings of one bound is a shape that has
  // already bitten twice on this map (#582, #588). The residual case — an
  // estimate that passes and a real receipt that does not — surfaces as the POST
  // failure it always was.
  const probeCount = (state.node.probes ?? []).length;
  const estimatedChars = estimateReceiptChars({ probeCount, ...(resolution === undefined ? {} : { resolution }) });
  if (estimatedChars > RECEIPT_COMMENT_BUDGET) {
    return {
      refusal: {
        reason: "receipt-too-large",
        estimatedChars,
        budget: RECEIPT_COMMENT_BUDGET,
        limit: RECEIPT_COMMENT_LIMIT,
        probeCount,
        resolutionChars: (resolution ?? "").length,
      },
    };
  }

  // Refused here as well as in `assertClosable`, and neither is redundant. That
  // check is on the receipt; this one runs *before* the probes, so a close
  // missing its prose costs nothing instead of a 900-second `bun test`.
  //
  // Not on a preview: showing "would be REFUSED" is what a preview is for.
  if (request.preview === undefined && resolution === undefined && request.proposalCommentId === undefined) {
    return { refusal: { reason: "resolution-missing" } };
  }
  return { resolution };
}

/** Judge a preview's receipt. See the comment inside for what is assumed about the probes it did not run. */
function previewVerdict(
  state: NodeState,
  receipt: CloseReceipt,
  probedEvidence: CloseEvidence | undefined,
): ClosePreview["verdict"] {
  // The listed probes are judged on the one assumption a dry run can make about
  // them, that they will pass, so the gate still refuses everything it can
  // refuse without running them. That assumption lives only in this verdict
  // receipt, which is never returned: the receipt shown lists them as not run,
  // and the verdict says "pending", so nothing here reads as a probe that
  // passed (#1103).
  const assumed = receipt.probeResults.map<ProbeResult>((result) =>
    result.state === "specified"
      ? { probe: result.probe, state: "probed", outcome: "pass", observed: "not run (dry run): assumed to pass for the verdict", at: receipt.at }
      : result,
  );
  const judged: CloseReceipt = receipt.probeResults.some((result) => result.state === "specified")
    ? {
        ...receipt,
        probeResults: assumed,
        evidence: probedEvidence !== undefined && allProbesPassed(assumed) ? [...receipt.evidence, probedEvidence] : receipt.evidence,
      }
    : receipt;
  try {
    assertCloseTarget(state, judged);
    return { accepted: true };
  } catch (error) {
    return { accepted: false, message: error instanceof WorkGraphError ? error.message : String(error) };
  }
}

/** The whole close: refuse what can be refused, run the probes, derive the receipt, gate it, write it. */
export async function closeNode(
  store: CloseStore,
  ref: NodeRef,
  request: CloseRequest,
  effects: CloseEffects,
): Promise<CloseOutcome> {
  const runtimeHash = await effects.assertRuntime();
  const state = await store.readNode(ref);

  // Copied before it is judged: the effects below may take minutes, and an entry
  // the caller changed meanwhile would reach the receipt unjudged.
  const supplied = (request.evidence ?? []).map((entry) => ({ ...entry }));
  const early = await refuseBeforeProbes(state, request, supplied);
  if ("refusal" in early) return refused(early.refusal);
  const { resolution } = early;

  const identity = request.identity ?? (await store.actingIdentity());
  const probes = state.node.probes ?? [];
  const registry = await effects.loadProbeRegistry();
  const { probeDir, probeTrees } = await prepareProbeTrees(probes, effects);

  const probeResults = await effects.runProbes(probes, registry, probeDir, { listCommands: request.preview === "list-commands" });
  const unauthorised = probeResults.filter((result) => isProbeRefusal(result));
  const escaped = probeResults.filter((result) => isProbeEscape(result));

  // A refused or escaping probe reaches `assertClosable` as "ran and failed",
  // which is true but useless to act on. Surface both here instead, where the
  // reason is still in hand. A preview keeps going: showing the whole receipt is
  // the point of asking for one.
  //
  // Two lists, not one: they have different fixes. Telling an adopter to edit
  // their registry over a path that escaped the tree would send them to widen a
  // gate that was never the one refusing (#582).
  if (unauthorised.length + escaped.length > 0 && request.preview === undefined) {
    const observed = (result: ProbeResult): string => (result.state === "probed" ? result.observed : "");
    return refused({
      reason: "probes-blocked",
      probeCount: probeResults.length,
      unauthorised: unauthorised.map(observed),
      escaped: escaped.map(observed),
    });
  }

  const evidence: CloseEvidence[] = [...supplied];
  const anchor = probeEvidencePointer(probes, probeTrees);
  const probedEvidence: CloseEvidence | undefined =
    anchor === undefined
      ? undefined
      : {
          kind: "probed",
          summary:
            `${probeResults.length}/${probeResults.length} declared probes ran and passed` +
            (probeTrees.length > 1 ? ` across ${probeTrees.length} trees` : ""),
          pointer: anchor,
        };
  if (probedEvidence !== undefined && allProbesPassed(probeResults)) {
    evidence.push(probedEvidence);
  }

  // Deliberately NOT seeded with the `state` read at the top of this function
  // (#530 finding 3, reverted on review of #578). Probes run in between and may
  // take minutes — the close deadline grows with the declared probe timeouts (#1064) — so
  // a re-parent during the close would derive the root, its author, and the
  // whole attestation from a graph that no longer exists. The saved spawn is
  // ~600ms; what it buys is a read taken *after* the work, which is the only
  // reading that describes what is being closed.
  const root = await findGraphRoot(ref, async (nodeRef) => await store.readNode(nodeRef));

  let proposal: { commentId: string; author: string } | undefined;
  let ratification: Ratification | undefined;

  // A proposal comment is optional: a HITL node closes on the session's say-so
  // (§3.2). When one IS supplied, its reactions still carry weight — a
  // ratification as admissible evidence, and a root-author 👎 as a refusal.
  //
  // Keyed on the comment id alone, deliberately. `assertClosable` does not
  // distinguish `propose` from `approve` from anything else non-`auto`, so an
  // autonomy test here would be the only place in the system still drawing that
  // line. Supplying a proposal on an `auto` node is unusual rather than wrong:
  // its reactions are read on the same terms.
  if (request.proposalCommentId !== undefined) {
    const proposalRef = await store.readComment({ id: request.proposalCommentId, nodeId: ref.id });
    proposal = { commentId: proposalRef.id, author: proposalRef.author ?? "" };
    const reactions = await store.readCommentReactions(proposalRef);

    // Ratification is no longer required; an explicit refusal is still surfaced.
    //
    // Deliberately a speed bump, not a control, and it lives here in the flow
    // rather than in `assertClosable` because it is not a contract rule (DD-16
    // Amendment B). It catches the honest case — you were told no and closed
    // anyway by reflex — and it stops nobody who means to proceed: a fresh
    // proposal is a new comment with no reactions, and passing that id closes
    // cleanly. Binding proposals to superseded ones, or threading reactions
    // through the receipt so the gate could enforce it, is machinery this
    // primitive does not want.
    if (root !== undefined && isVetoed(reactions, root.author)) {
      return refused({ reason: "vetoed", by: root.author, proposalCommentId: proposal.commentId });
    }

    ratification = selectRatification(reactions, proposal.author, root?.author);
    if (ratification !== undefined) {
      evidence.push({
        kind: "approved",
        summary: `ratified by ${ratification.author} via ${ratification.kind} on proposal comment ${proposal.commentId}`,
        pointer: proposalRef.url ?? `comment:${proposal.commentId}`,
      });
    }
  }

  const confinement = await store.checkConfinement();
  const { attestation, facts } = deriveAttestation({
    backendCapability: store.attestation,
    actingIdentity: identity,
    confinement,
    ...(proposal === undefined ? {} : { proposal }),
    ...(ratification === undefined ? {} : { ratification }),
    ...(root === undefined ? {} : { root }),
  });

  const receipt: CloseReceipt = {
    checkpointId: request.checkpointId ?? state.node.checkpointId ?? "",
    closedBy: identity,
    closedWith: await effects.describeTool(runtimeHash),
    at: effects.now().toISOString(),
    ...(resolution === undefined ? {} : { resolution }),
    ...(request.gist === undefined ? {} : { gist: request.gist }),
    ...(request.ci === undefined ? {} : { ci: request.ci }),
    evidence,
    probeResults,
    ...(probeTrees.length === 0 ? {} : { probeTrees }),
    attestation,
    attestationFacts: facts,
  };

  if (request.preview !== undefined) {
    return {
      status: "preview",
      receipt,
      verdict: previewVerdict(state, receipt, probedEvidence),
      listed: probeResults
        .filter((result) => result.state === "specified")
        .map(({ probe }) => ({ probe, dir: probeDirectory(probe, probeDir) ?? probeDir })),
      unauthorised: unauthorised.length,
      registryPath: registry.path,
    };
  }

  // Consuming mutation (§1 clause 2): gated against the node as the store reports
  // it now, not against the read the probes were taken from.
  const current = await store.readNode(ref);
  const gate = contractRefusal(() => { assertCloseTarget(current, receipt); });
  if (gate !== undefined) return refused({ reason: "not-closable", error: gate });
  const written: CloseReceipt = { ...receipt, autonomy: current.node.autonomy };
  await store.close(ref, written, hashGatedNodeFields(current.node, current.storeFields));
  return { status: "closed", receipt: written };
}
