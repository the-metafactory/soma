# Ablation runner

`bun run ablation` runs one fixed task set under two or three instruction
variants, has a model that did not produce the work grade each transcript
without knowing its variant, and writes a report with scores, side effects,
tokens, wall time and cost per variant. It is the evidence gate for rewriting
an instruction file: old text, new text and none, on three to five tasks.

```sh
bun run ablation --tasks tasks.json --rubric rubric.json \
  --variant old=old/SKILL.md --variant new=new/SKILL.md --variant none
```

## Inputs

- `--tasks <file>`: `{"tasks": [{"id", "prompt", "files"}]}`. `files` maps
  a relative path to its content; each run starts in a fresh git repository
  seeded with them. A path outside the project is refused.
- `--rubric <file>`: `{"confirmed_by": "...", "criteria": [{"id", "text"}]}`.
  The runner refuses to start when the file is missing, empty, not JSON, has no
  criteria or no `confirmed_by`. The rubric must come from the principal: an
  ideal result they confirmed, or outputs they accepted and rejected. A rubric
  written by the author of the rewrite proves nothing, and the runner cannot
  check who wrote it; `confirmed_by` puts the claim in the report.
- `--variant <label>=<file>` or `--variant none`, at least two. The file's
  text is appended to the system prompt; `none` appends nothing. Routing is
  out of scope: the skill-routing eval covers whether a description is chosen.
- `--repeats <n>` (default 1), `--model` (default the knowledge eval's pinned
  Claude model), `--judge-model` (default `claude-opus-5-5`; it must differ
  from `--model`), `--timeout-ms`, `--judge-timeout-ms`, `--claude-bin`,
  `--keep` (copy each project directory into the output; a failed copy is
  recorded as `keep_error` and does not change the run's outcome).
- `--out <dir>` must not exist. The default is
  `$SOMA_HOME/evals/ablation/run-<timestamp>/`, because transcripts can hold
  private text.

## A run

Each task runs once per variant and repeat, with the variant order rotated per
task. The worker is `claude -p --safe-mode --no-session-persistence` with
`acceptEdits` and the tools Bash, Edit, Write, Read, Grep and Glob. Safe mode
keeps CLAUDE.md, rules, skills, hooks and plugins out, so only the variant text
differs between arms. The run uses the caller's login (`HOME` and the
credential variables pass through), and `SOMA_HOME` points at a fresh empty
directory, so a `soma` call inside a run never writes the principal's home.
This isolates configuration; it is not a sandbox, and the worker has the
caller's rights.

After all runs, every completed transcript gets a random id (`T-` and six hex
digits) and the judge grades them in shuffled order. The judge sees the id, the
rubric, the task prompt and the rendered transcript: assistant text, tool
calls, tool results and the final reply. It is never given a variant label, the
variant's file or its text, though a transcript can quote instructions the
model read. A run scores the share of criteria met.

Side effects come from the transcript: every Edit, Write, MultiEdit or
NotebookEdit call, and every Bash command that matches a mutating pattern
(git commit, push, reset and the like, rm, mv, cp, redirection into a file,
`sed -i`, `gh ... create|merge|comment`, `curl` with a body or a write
method, package installs). The shell list is a heuristic over the command text.

The report also lists task prompts and seeded file paths that contain a word
the Eval card keeps away from candidates (`eval`, `test`, `judge` and the
rest), as a warning.

## Report and exit code

`report.json` and `report.md` hold, per variant: status, task and run count,
mean, minimum and maximum score, side-effect count, worker and judge tokens,
wall time and cost in USD (from the CLI's `total_cost_usd`, `unmeasured` when
absent). Per run: score, unmet criteria with the judge's note, and the side
effects. Raw transcripts are under `transcripts/`.

A variant is `scored` only when every one of its runs completed and was
judged. A failed, timed-out or errored run, or a judge that fails or returns a
verdict that does not cover every criterion, makes the variant
`could-not-run`, with no score and the reasons listed. The command exits 0
when every variant scored, 1 when any is `could-not-run`, and 2 when the run
is refused.

The report gives no verdict. Three to five tasks catch a large regression, not
a small one; read the per-run rows and the transcripts before promoting a
variant.

## Route-note review

`bun run route-notes` checks whether the route notes for one model still
earn their place. For each skill under `--skills` (one skill or a tree) whose
`SKILL.md` has a `Route notes (model: …)` section naming `--model`, it runs
the skill's stored ablation twice: with `SKILL.md` as it is, and with those
sections removed. It writes `proposal.md` and `proposal.json` and changes no
skill file; the principal deletes a listed note by hand.

```sh
bun run route-notes --skills ~/.soma/skills --model claude-sonnet-5-5
```

- A stored ablation is `<store>/<skill name>/tasks.json` and `rubric.json`,
  the inputs of an earlier ablation of that skill. `--store` defaults to
  `$SOMA_HOME/evals/ablation/stored`; `--out` to
  `$SOMA_HOME/evals/route-notes/run-<timestamp>/`. `--judge-model`,
  `--repeats` and the timeouts pass through to the ablation runner.
- A heading names its models as `(model: a, b)`. A name matches `--model`
  when they are equal once case and punctuation are folded, or when the model
  id ends with it at a dash: `Sonnet 5.5` matches `claude-sonnet-5-5`, a bare
  `Sonnet` does not.
- **Candidates for deletion**: without the notes the mean score is at least
  as high and the transcripts show no more side effects. A tie over a few runs
  rules out a large effect only, so raise `--repeats` before trusting one.
  **Still help**: anything else.
- **Could not run**: no stored ablation, a variant that is `could-not-run`,
  a runner that throws, or two skills with the same name. Such a skill is never
  listed as deletable, and the command exits 1.
- **Skipped**: the skill's route notes name another model or none.
- Only `SKILL.md` is ablated, because the runner appends one file. Route
  notes in a skill's other files are not reviewed. Scheduling the job is out of
  scope.
