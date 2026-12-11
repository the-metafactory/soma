import { AsyncLocalStorage } from "node:async_hooks";

export interface GraphCallCounts {
  rest: number;
  graphql: number;
}

export interface GraphCallUsage {
  githubCalls: GraphCallCounts;
  gitlabCalls: GraphCallCounts;
}

const usage = new AsyncLocalStorage<{ counts: GraphCallUsage; pending: Set<Promise<unknown>> }>();

export function withGraphCallCounts<T>(run: (counts: GraphCallUsage, settle: () => Promise<void>) => Promise<T>): Promise<T> {
  const counts: GraphCallUsage = {
    githubCalls: { rest: 0, graphql: 0 },
    gitlabCalls: { rest: 0, graphql: 0 },
  };
  const pending = new Set<Promise<unknown>>();
  const settle = async (): Promise<void> => {
    while (pending.size > 0) await Promise.allSettled([...pending]);
  };
  return usage.run({ counts, pending }, () => run(counts, settle));
}

export function countGraphTransport<Request extends { path: string }>(
  forge: "github" | "gitlab",
  transport: (request: Request) => Promise<unknown>,
): (request: Request) => Promise<unknown> {
  return (request) => {
    const tracked = usage.getStore();
    if (tracked === undefined) return transport(request);
    const provider = forge === "github" ? tracked.counts.githubCalls : tracked.counts.gitlabCalls;
    provider[request.path === "graphql" ? "graphql" : "rest"] += 1;
    const pending = transport(request).finally(() => { tracked.pending.delete(pending); });
    tracked.pending.add(pending);
    return pending;
  };
}
