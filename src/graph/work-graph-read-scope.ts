import { WorkGraphError, type BlockingRef, type NodeRef, type NodeState } from "./work-graph";
import { validateRepoRef, type RepoRef } from "./work-graph-ref";

export interface GraphReadScope {
  repositories: readonly RepoRef[];
  namespaces?: readonly RepoRef[];
}

export function validateGraphReadScope(scope: GraphReadScope): GraphReadScope {
  const repositories = scope.repositories.map(validateRepoRef);
  const namespaces = (scope.namespaces ?? []).map(validateRepoRef);
  if (namespaces.some((repo) => repo.forge !== "gitlab")) throw new WorkGraphError("invalid-node", "Read namespaces require GitLab refs");
  return { repositories, namespaces };
}

export function permitsGraphRead(scope: GraphReadScope | undefined, repo: RepoRef): boolean {
  if (scope === undefined) return true;
  const sameAuthority = (entry: RepoRef): boolean => entry.forge === repo.forge && entry.host === repo.host;
  const path = repo.path.toLowerCase();
  return scope.repositories.some((entry) => sameAuthority(entry) && entry.path.toLowerCase() === path) ||
    (scope.namespaces ?? []).some((entry) => {
      const namespace = entry.path.toLowerCase();
      return sameAuthority(entry) && (path === namespace || path.startsWith(`${namespace}/`));
    });
}

export function assertGraphRead(scope: GraphReadScope | undefined, repo: RepoRef): void {
  if (!permitsGraphRead(scope, repo)) throw new WorkGraphError("invalid-node", "Graph read unavailable in the permitted scope");
}

/**
 * A read scope grants reads only, and it refuses the write *before* the first
 * transport call.
 *
 * The GitHub write path only checks that a target sits in the store's own
 * repository, so a library caller that builds a scoped store could still
 * claim, comment, edit or close in its home repository; the CLI alone refuses
 * that today. Every write verb on both stores asks here first, which is why a
 * scoped store's transport sees no request at all — not the reads a write
 * would perform before deciding to write.
 */
export function assertGraphWrite(scope: GraphReadScope | undefined, verb: string): void {
  if (scope !== undefined) throw new WorkGraphError("invalid-node", `${verb} is unavailable on a read-scoped graph store: the scope grants reads only`);
}

/**
 * The one owner of masked membership: a scoped read keeps every denied edge as
 * an identity-only placeholder, for the parent, every blocker and — when the
 * store hands over the node's full child list — every child. Each store passes
 * the children it read; none of them masks the list itself.
 */
export function scopeNodeState(state: NodeState, allowed: (ref: NodeRef) => boolean, children?: readonly NodeRef[]): NodeState {
  const blockedBy = state.blockedBy.map((ref): BlockingRef => allowed(ref) ? ref : { id: ref.id, status: "unavailable" });
  const parent = state.parent === undefined || allowed(state.parent) ? state.parent : { id: state.parent.id, unavailable: true as const };
  const unavailableChildren = children?.filter((ref) => !allowed(ref)).map((ref): NodeRef => ({ id: ref.id, unavailable: true }));
  return { ...state, blockedBy, ...(parent === undefined ? {} : { parent }), ...(unavailableChildren === undefined ? {} : { unavailableChildren }) };
}
