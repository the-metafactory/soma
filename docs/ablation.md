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
  text is appended to the system prompt; `none` appends nothing. A member
  directory works in place of a file: its text is `SKILL.md`, then its other
  `.md` files in order of relative path, each joined to the last by one
  newline (dot directories, `node_modules` and symlinks are skipped). Routing is
  out of scope: the skill-routing eval covers whether a description is chosen.
- `--repeats <n>` (default 3; one run per task cannot separate a real
  difference from judge noise, so lower it only for a smoke test), `--model` (default the knowledge eval's pinned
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
calls, tool results and the final reply. Work done inside a subagent (its event
carries a `parent_tool_use_id`) renders with the subagent as its maker:
`[subagent opus "Candidate 1" tool call: Write]`, and likewise for its
assistant text and tool results. The label names the model and description of
the Agent call that started it when the transcript has them, so the judge can
tell a subagent's work from the coordinator's. Work whose Agent call is not in
the transcript renders as `[subagent tool call: …]`. The judge is never given
a variant label, the variant's file or its text, though a transcript can
quote instructions the model read. A run scores the share of criteria met.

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
mean, standard deviation, minimum and maximum score, side-effect count, worker and judge tokens,
wall time and cost in USD (from the CLI's `total_cost_usd`, `unmeasured` when
absent). It also records the sha256 of each variant's scored text. Per run: score, unmet criteria with the judge's note, and the side
effects. Raw transcripts are under `transcripts/`.

A variant is `scored` only when every one of its runs completed and was
judged. A failed, timed-out or errored run, or a judge that fails or returns a
verdict that does not cover every criterion, makes the variant
`could-not-run`, with no score and the reasons listed. The command exits 0
when every variant scored, 1 when any is `could-not-run`, and 2 when the run
is refused.

Three to five tasks catch a large regression, not a small one; read the
per-run rows and the transcripts before promoting a variant.

## The re-port gate

A report whose variants are labelled `old`, `new` and `none` states a gate
verdict. It is **PASS** only when every variant is `scored`, the mean of
`new` is at least the mean of `old`, and the mean of `new` is above the mean
of `none`. Anything else is **ESCALATE**, with the reason:

- **regression**: `new` scored below `old`.
- **no lift over none**: `new` did not score above `none`. A tie counts.
- **ceiling**: every variant scored the maximum, so the task set cannot show
  lift. It counts as no lift; harder tasks are needed before the rewrite can be
  judged.
- **too few runs**: a variant ran fewer than three repeats per task, so judge
  noise can equal the difference. An explicit `--repeats` below 3 is allowed
  and always escalates.
- **not scored**: a variant is `could-not-run`, or one or two of the three
  labels are missing.

A report with neither an `old` nor a `new` variant (for example the route-note
review) shows `NOT-APPLICABLE`. The gate does not change the exit code; read the verdict in
`report.md`. An ESCALATE goes to the principal, not around the gate.

The gate does not weigh the spread: a PASS with a gap smaller than the
standard deviation is still noise. Quote the spread next to the means, and rerun
with more `--repeats` when the gap is inside it.

### Evidence a PR must quote

- the gate verdict and its reasons;
- per variant: mean score, run count and standard deviation (or min to max);
- the sha256 of the scored `new` text, and the result of the check below;
- cost in USD, when the report has it.

### Checking the merged text is the scored text

```sh
bun run ablation verify --report report.json --variant new=skills/<member>/SKILL.md --ref HEAD
```

`verify` hashes each named file and compares it with the sha256 the report
recorded for that variant. With `--ref` the file is read as committed at that
ref from the git repository in the current directory; without it, from the
working tree. Name the member directory (`--variant new=skills/<member>`) when
the scored text was the member's markdown concatenated: `verify` builds it the
way the runner does, so unchanged text reads `MATCH` and an edit to any `.md`
in the directory reads `MISMATCH`. A file path keeps hashing that one file. It prints `MATCH` or `MISMATCH` per variant and exits 0 when
all match, 1 when any differs, 2 when refused (no such variant, no scored
text, unreadable file). A gate refuses the merge on a mismatch: the text changed
after it was scored, so the evidence no longer describes it.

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
  the inputs of an earlier ablation of that skill, or one such pair per
  subdirectory. `--store` defaults to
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
- Route notes in a skill's other files are not reviewed. Scheduling the job is
  out of scope.

### Section review of stored entries

The same command also reviews rule files and skills that have no route notes,
section by section. It reviews each entry of the store that has a `review.json`:

```json
{ "files": ["skills/agents/SKILL.md"], "context": ["skills/agents/Observers.md"] }
```

- A path starts at the Soma home; `~/` and absolute paths work too. The files
  and the context are joined into one text.
- That text goes to a model, so each path must lead, with links resolved, to a
  `.md` file in the Soma home's `skills`, `policy` or `profile`, an installed
  skill, `~/.claude/rules/soma` or the store. Any other path makes the entry
  **could not run**.
- **What can be proposed**: the level-two sections of `files`. A section headed
  `Guards` or `Ideal result` is never proposed, and neither is a section that
  holds one or sits inside one, or one that holds route notes naming a model.
  The same goes for a file under `context`. Put a file of boundaries there: a tie on a few tasks is no reason
  to delete a guard.
- The tasks are `tasks.json` and `rubric.json` in the entry, or in one
  subdirectory per task set when the tasks need different rubrics. A score is
  the mean of the set means.
- The job first compares the whole text with the context alone, or with no
  instructions when there is no context. Without lift the tasks cannot tell a useful line from an idle one, so the entry is listed under
  **No lift from the whole text** and no section is run.
- Otherwise each section is cut in turn. **Lines to delete** lists file and line
  range where the text without the section scored at least as well with no more
  side effects.
- Sections are cut one at a time. Two that say the same thing can both be
  listed, so delete one and rerun before deleting the other.
- `--dry-run` prints the route-note comparisons, the entries with their
  sections and the largest number of worker runs for both, and starts none.
