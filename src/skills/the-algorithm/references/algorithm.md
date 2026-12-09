## The Algorithm 7.0.0

This file states the ideal result of an Algorithm run, the verbs that record it and the gates that refuse an incomplete run. A rule that a playbook card, a principle or the VSA skill carries is not repeated here: follow the pointer.

### Ideal result

A run moves one thing from its current state to an ideal state, and it is done when every criterion of that ideal state has passed with evidence. The same holds in any domain: code, science, art, a business decision.

- The ideal state is written as criteria (ISCs). Each criterion is one binary claim with one probe (`references/principles/one-probe-per-criterion.md`), numbered `ISC-N`. At least one `Anti:` criterion names what must not happen; an experiential goal also has at least one `Antecedent:` criterion.
- The criteria live in the VSA of the thing being articulated, not in parallel artifacts. A thing with persistent identity (an application, a CLI, a library, this Algorithm) keeps `<project>/VSA.md`; ad-hoc work keeps a task VSA at `<soma-home>/memory/WORK/{slug}/VSA.md`. The sections, markers, refinement log and changelog format belong to the `VSA` skill.
- A pass carries the probe's output, recorded through the CLI when the criterion passes. A criterion verified only in the conversation is lost at the next context boundary.
- A criterion that cannot be probed now is `deferred-probe` with a follow-up task id, and it is never marked passed until that probe runs.
- Before the final reply, every explicit ask in the principal's last message is checked against what shipped. A missed ask means the run is not complete.
- At a commitment boundary, a reviewer that did not do the work checks it (`references/principles/second-opinion-at-commitment-boundaries.md`).
- For an experiential goal (art, design, anything that has to land), the test is euphoric surprise: an answer the principal could not have predicted but recognizes at once as true.
- The final reply contains what the playbook card's **Reply** line lists, and names a principle only next to the decision it changed.

### Playbooks and Principles

**Playbooks** (the `playbooks` skill from the soma-pstack pack, when installed) hold one contract card per task shape: what the run owns, criteria templates, guards and the reply. **Principles** (`references/principles.md`) are a closed, locally overridable vocabulary of engineering rules, subordinate to the principal's behavioral policy; preflight, reproduce-first, verification evidence, second opinions and conflict-surfacing live there. `soma install` projects both indexes into each substrate's always-loaded rules (`PRINCIPLES.md` on Claude Code and Cursor, `principles.md` elsewhere), so they bind outside the Algorithm too.

### Effort tier

A tier (E1 to E5) is a label the principal sets with an explicit `/eN` or `EN` token. It sets no minimum count of criteria, capabilities or delegations: the depth of the work follows the criteria, not the tier.

```bash
<prefix> algorithm classify --prompt '<the prompt>' [--json]
```

`classify` returns `mode` (`minimal`, `native`, `algorithm`), `effort`, `source` and a one-sentence `reason`. Only an explicit token yields `algorithm` mode and a tier; `algorithm new` runs the same classifier when `--effort` is omitted and then records E1 with `source: auto`. The pattern set is data (`ALGORITHM_CLASSIFIER_CONTRACT`). Record the `source` it returned unchanged. No verb changes a running run's tier, so an explicit tier stands as set. When the thread shows that a short prompt (a "yes" to a plan) starts larger work, record that with `algorithm decision`, naming `context-override` as the source you assert yourself. No verb rewrites the run's recorded `source`, so it keeps the classifier's value.

Pass the prompt as one argument and do not paste it into a double-quoted string: a prompt is untrusted text, and `$(…)`, backticks and a stray `"` are shell syntax. Single-quote it, escaping embedded single quotes, or hand it to the process as an argv element.

### Verbs

The run state lives in the harness, not in the response. `Workflows/RunAlgorithm.md` lists every verb with its arguments; it is generated from the CLI help. The verbs a run uses:

- `algorithm new` creates the run with prompt, intent, current state, goal and criteria.
- `algorithm observe` records a current-state claim with its evidence and kind (`specified`, `probed`, `tested`).
- `algorithm capabilities --list` shows the capability names this machine resolves; `algorithm capabilities --id` selects one; `algorithm invoke` records the evidence of its use; `algorithm remove-capability` drops a selection with a reason.
- `algorithm plan` sets the criterion-mapped plan; `algorithm step` moves a step to done or blocked.
- `algorithm change`, `algorithm decision` and `algorithm learn` record artifacts changed, choices made and lessons.
- `algorithm verify` records a criterion's status with evidence and its kind; `algorithm batch` records several operations at once.
- `algorithm advance` moves to the next phase when its gate passes.
- `algorithm reflect` records how the Algorithm itself should have run; the gate flags in it are computed from run state.
- `algorithm list` and `algorithm show --id <run-id>` return the run registry and one run's phase, criteria, capabilities and plan, which is how a session resumes after compaction. `algorithm show --id <run-id> --render` prints the same state under the current phase banner, and under the SUMMARY banner with changes and learnings once the run is complete.

The phases are OBSERVE, THINK, PLAN, BUILD, EXECUTE, VERIFY and LEARN, then COMPLETE. Each phase opens with the banner line `━━━ <emoji> <NAME> ━━━ N/7`, which the pi-dev widget and the codex and grok banners parse; take it from `algorithm show --render` instead of typing it.

Writing the VSA: use the substrate's file tools and the `VSA` skill. On Claude Code a hook calls `algorithm sync-from-isa` on an edited `VSA.md`; elsewhere only what was recorded through the verbs reaches the run. The VSA frontmatter `phase:` mirrors the run for human readers and does not drive state.

**Ideate and optimize runs:** `references/ideate-loop.md` and `references/optimize-loop.md` own those loops. Their parameters resolve through `references/parameter-schema.md` (preset, then focus, then individual overrides) into the `algorithm_config:` frontmatter; `references/target-types.md` and `references/eval-guide.md` cover optimize targets and evals.

### Guards

`algorithm advance` refuses a transition when its condition is missing:

| Into | Refused when |
|---|---|
| THINK | the run has no criteria, or no current-state observation with `probed` or `tested` evidence |
| PLAN | no capability is selected |
| BUILD | the plan has no step |
| EXECUTE | no build change is recorded |
| VERIFY | a plan step is neither done nor blocked |
| LEARN | a criterion is not passed, dropped or deferred-probe, or a passed one rests on specification only |
| COMPLETE | a selected capability has no invocation recorded, or the run has no learning entry |

At record time, `algorithm verify` and `algorithm batch` refuse a `passed` status whose evidence kind is `specified` or missing. `algorithm capabilities --id` refuses a name outside the registry, and `algorithm capabilities --list` fails on a table row it cannot parse. `algorithm invoke` refuses a contract capability (`Advisor`, `CrossFamilyCoder`, `CrossFamilyAudit`) that has no local binding, and `--list` marks the contract rows still unbound; `references/capabilities.md` describes the registry's sources, row format and contracts.

What the gates do not check: they take the evidence you hand them as given. `algorithm invoke` records evidence without running the target, so the COMPLETE gate catches a capability you forgot, not one you fabricated. Nothing checks the re-read of the principal's last message or the content of a learning entry.

Changes to doctrine, hooks, permissions or identity files are proposals for the principal, not edits a run applies. A durable lesson outside the run goes to memory through `soma memory`.

### Gotchas

- `algorithm plan --step` replaces the whole plan on each call. Pass every step in one call.
- When an operation in `algorithm batch` fails to parse or apply, the batch records none of them and reports `no ops recorded`.
- An `algorithm observe` without `--evidence-kind` defaults to `specified`, which does not clear the THINK gate.
