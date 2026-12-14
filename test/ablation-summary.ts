import type { VariantSummary } from "../scripts/ablation";

/** A scored VariantSummary with the given mean (null means could-not-run) over three runs of one task. */
export function summary(label: string, mean: number | null, extra: Partial<VariantSummary> = {}): VariantSummary {
  return {
    label, source: null, sha256: null, status: mean === null ? "could-not-run" : "scored", reasons: [], task_count: 1, run_count: 3,
    mean_score: mean, min_score: mean, max_score: mean, stddev_score: mean === null ? null : 0, side_effect_count: 0,
    worker_tokens: 0, judge_tokens: 0, wall_ms: 0, cost_usd: 0, ...extra,
  };
}
