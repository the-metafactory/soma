# Interview

## Ideal result

The VSA captures the principal's answers in its relevant sections and retains earlier commitments that still apply. Unresolved gaps are visible and the principal hears only the questions needed to resolve them.

## Tools

| Input or intent | Contract |
| --- | --- |
| Deepen a VSA | `Skill("VSA", "interview me on <vsa-path>")`, where `isa_path` is the VSA to update. |
| Focus the interview | Set `section`, for example `Skill("VSA", "interview me on the Vision section of <vsa-path>")`. |
| Limit the interview | `max_questions` defaults to 8. |
| Report remaining gaps | Run `soma vsa check <slug>` for a task VSA or `soma vsa check --project <path>` for a product. Report any gaps without blocking the principal from ending the interview. |

Use Interview before BUILD at E5. At other tiers, it can resolve missing sections or prose that does not yet name a decision, a boundary or a probe.

## Guards

- Ask one plain-language question per turn and write the answer into the VSA as it arrives. A focused interview updates the requested section. Preserve earlier content where it still applies.
- Use the latest answer when it contradicts an earlier commitment. Record the change in Decisions with the `refined:` prefix. If an aspiration has no concrete probe yet, record that uncertainty instead of marking it verified.
- Finish when the scoped gaps are filled, the question cap is reached, the principal wants to stop, or two consecutive answers are skips or “I don't know.” Leave partial progress in the file. If interrupted, record the section and answered and skipped counts in Decisions.

## Route notes

Start from the most foundational gap and use the principal's own language. For a rushed interview, prioritize the E2/E3 required sections and identify what remains to fill. Questions can draw on these probes when the section is thin.

| Section | Question to adapt |
| --- | --- |
| Problem | What's broken, who feels it and what does it cost them? |
| Vision | When this works, what would someone experience that would make them tell another person? |
| Out of Scope | What tempting addition would distract from the core? |
| Principles | What should a future maintainer respect across different implementations? |
| Constraints | Which mandates bound the solution space? |
| Goal | What observable result would mean done? |
| Checkpoints | What would prove this criterion, and can any part pass independently? |
| Test Strategy | Which command, tool or probe would decide it? |
| Features | What units can be delivered, and what blocks each one? |
