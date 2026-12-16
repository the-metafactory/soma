// flows errata types (node #815).
import type { ProposalKind } from "../../core/index";

/** Principal rejection of a delivered output; never stores assistant output content. */
export type ErrataPassedBy =
  | { kind: "algorithm-verify"; runId: string; criterionId: string }
  | { kind: "close-receipt"; repo: string; nodeId: string; receiptCommentId: string };

export interface ErrataInput {
  sessionId: string;
  rejectedTurnUuid: string;
  rejectedAt: string;
  complaintAt: string;
  complaint: string;
  artifacts: string[];
  passedBy: ErrataPassedBy | null;
}

export interface ErrataRecord extends ErrataInput {
  id: string;
  status: "active" | "dropped";
  createdAt: string;
  /** Set once a `clustered` event assigned this Errata; never changes afterwards. */
  clusterId?: string;
}

/**
 * Why a cluster's members belong together (node #851, soma#785 Q15). Deterministic
 * keys come first; a theme is judged only for `passedBy: null` with no shared artifact.
 * Theme labels are the judge's own words and never contain complaint text.
 */
export type ErrataClusterKey =
  | { kind: "check"; passedBy: ErrataPassedBy }
  | { kind: "artifact"; path: string }
  | { kind: "theme"; label: string };

/** Folded cluster: active members only; `ripe` is derived, never stored (soma#785 Q16). */
export interface ErrataCluster {
  id: string;
  key: ErrataClusterKey;
  errataIds: string[];
  status: "open" | "ripe";
  createdAt: string;
}

/** The answers a proposal can receive (soma#785 Q11, soma#903 D4). */
export type ErrataAnswerKind = "expired" | "dismissed" | "resolved";

/**
 * What the ledger records about one cluster after it was clustered. `proposed`,
 * `memory-proposed` (node #1283) and `unroutable` (node #852) are appended by triage; the answer kinds are appended by
 * the answer reader, which reads Vigil's `vigil.attention.resolved` records, and
 * triage only reads them. `ref` is the proposal ref the answer is about, so a
 * generation can be counted against the proposals that came before it.
 */
export type ErrataClusterEvent =
  | { kind: "proposed"; clusterId: string; ref: string; generation: number; landing: string; proposalKind: ProposalKind; at: string }
  | { kind: "memory-proposed"; clusterId: string; ref: string; generation: number; payloadHash: string; at: string }
  | { kind: "unroutable"; clusterId: string; repo: string | null; at: string }
  | { kind: "resolved"; clusterId: string; ref: string; nodeRef?: string; at: string }
  | { kind: "dismissed"; clusterId: string; ref: string; at: string }
  | { kind: "expired"; clusterId: string; ref: string; at: string }
  | { kind: "node-closed"; clusterId: string; ref: string; nodeRef?: string; at: string };

export type ErrataEvent =
  | { kind: "created"; record: ErrataRecord }
  | { kind: "dropped"; id: string; at: string }
  | { kind: "clustered"; id: string; clusterId: string; key: ErrataClusterKey; at: string }
  | ErrataClusterEvent;
