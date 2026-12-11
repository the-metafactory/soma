# Hillclimb card reference

For sustained improvement against a measurable target, use the **Hillclimb** card from the soma-pstack pack's optional `playbooks` skill. Find it in the working method's Playbooks index or at `<soma-home>/skills/playbooks/references/hillclimb.md`. If the pack is absent, record that the card is unavailable and use the [Algorithm doctrine](algorithm.md) and the guards below.

Use a numeric metric for command output and the pass rate from a fixed evaluation for qualitative output. [Target types](target-types.md) covers target classification and isolation. The [eval guide](eval-guide.md) defines the evaluation criteria and scoring.

## Guards

- Before experimenting, agree on the mutable scope, freeze the measurement, and record the baseline and regression checks. In eval mode, get the principal's approval for the criteria and representative inputs before freezing them. Record these as `eval_criteria` and `test_inputs` in the VSA frontmatter.
- Keep experiments isolated from the original target. Keep a trial only when its improvement exceeds measurement noise and all ISC guard rails pass. Eval guard rails include non-empty, successful and distinct outputs for distinct inputs.
- Preserve an experiment trail with the measured delta and verdict for every attempt. Keep enough detail about rejected approaches and the current best version to resume without repeating a dead end.
- Present the measured results and proposed changes for approval before applying any experiment to the original target. Record the verification evidence and learning through the Algorithm verbs.
