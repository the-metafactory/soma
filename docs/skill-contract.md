# Skill contract

A skill file states what good looks like and leaves the method to the model. A procedure that must run the same way every time is code: a script, a CLI verb or a gate. This contract comes from the Bitter Lesson harness migration (soma#1194).

## The five kinds of content

| Section | What it holds |
| --- | --- |
| `Ideal result` | What good looks like: done criteria, the deliverable's format, taste. Every `SKILL.md` has one. |
| `Tools` | Exact commands, paths, flags and API shapes. |
| `Guards` | Security, permission, evidence and review boundaries. |
| `Facts and gotchas` | Environment facts and domain knowledge, with date and evidence where they can go stale. |
| `Route notes`, `Route notes (model: …)` | Optional. A route that has worked before. Without a qualifier it is a known route any model may follow, shorten or replace; with `(model: …)` it is written for the named weaker or unattended model. Steps and model names belong here and nowhere else. A route note that no longer changes the result on its model is deleted; `bun run route-notes` (docs/ablation.md) proposes which, for route notes that name the model. |

## `soma skill check`

```text
soma skill check <dir> [--dead-paths] [--only <kind>] [--json] [--home-dir <path>]
                       [--baseline <file> [--check | --write-baseline]]
```

`soma skill` is the namespace for skill commands; `soma project-skill` and `soma unproject-skill` predate it.

`<dir>` is one skill (a directory holding `SKILL.md`) or a tree of skills; symlinked skills are followed. Each skill's markdown files are read, except nested skills, dot-directories and `node_modules`. The check reads markdown only and never runs skill content. It prints one line per violation (`file:line  kind  detail`) and a count per kind, and exits 1 when there is any violation.

| Kind | Reported when |
| --- | --- |
| `method-section` | A heading that names a procedure (`Steps`, `Procedure`, `Process`, `Instructions`, `Execution order`, `Workflow`, `Workflow: …`, `Step 3`, `Phase 2`) sits outside a `Route notes` section. A `Known route` heading, the playbook cards' earlier name for a route note, is reported too. |
| `ceremony` | A workflow banner (`Running the **X** workflow`), an `Execution log` section, a voice notification call (`localhost:<port>/notify`), or a `When to use` / `Triggers` section in a `SKILL.md` whose description already says when to use it. |
| `dead-path` | Only with `--dead-paths` or `--only dead-path`. A markdown link target, a `~/` path or an absolute path under a filesystem root (`/Users`, `/opt`, …) that does not exist, or a command in a `bash`/`sh`/`zsh`/`shell` fence (`$` lines of a `console` fence) that is not on `PATH`. A command is the first word of a command, also inside `$(…)` and backticks; an assignment before it (`x=$(git …)`) and a call to a function the file's fences define are skipped, and nothing inside a quoted string or heredoc body is read as a command, even when it spans lines. A command the skill declares in the `arc-manifest.yaml` next to its `SKILL.md`, under `depends_on.tools` (`- name: nmap`), is skipped in every markdown file of that skill and no other; a nested sub-skill without its own manifest uses the nearest ancestor skill's; a malformed `depends_on.tools` fails the check. |
| `model-name` | A model name (`claude-…`, Opus, Sonnet, Haiku, `gpt-…`, Gemini, Llama, Qwen, Mistral, `deepseek-…`, `grok-<n>`) chosen outside a `Route notes` section. A name is chosen when a choice word comes earlier in its clause (`use`, `run`, `spawn`, `launch`, `pick`, `choose`, `select`, `prefer`, `default`, `fall back to`, `route`, `delegate`, `invoke`, `call`, `you are`; not after `was`, `is` and the like), when `model` labels it (`with model \`haiku\``, `**Model**: opus`), when `with` sits right before it (`Analyze with Gemini 3 Pro`), or when it sits in a table column whose header names a model or tier. A name named as data passes: a parameter or flag value (`model="haiku"`, `"model": "sonnet"`, `--model gpt-4`, `-m gemini-3-pro`, and `model: haiku` inside code), part of a URL or path, and a name in a description, such as the model a third-party product uses or the target of a security test. Frontmatter is not checked. |
| `missing-ideal-result` | `SKILL.md` has no `Ideal result` heading. |

A `Route notes` section opens at a heading that reads exactly `Route notes` or `Route notes (model: a, b)`, and runs to the next heading of the same or a higher level, so its subsections are covered. Any other heading that starts with `Route notes` opens no section.

An unreadable directory or file, a symlink whose target is gone, a missing root and a root without any `SKILL.md` exit 2 with the path. The check never reports an empty pass.

Limits: the method and ideal-result checks read headings, so a numbered list under a neutral heading is not reported. Whether a path or command resolves depends on the machine, which is why `dead-path` is opt-in.

## Baseline

A baseline counts violations per skill and kind, and may only shrink.

- `--baseline <file> --write-baseline` writes the counts of the kinds the run looked for and keeps the file's counts for the other kinds. It refuses to write when any count grew against the existing file.
- `--baseline <file> --check` exits 1 when a count is above the baseline (a new violation, listed with file and line) or below it (a fixed violation: rewrite the baseline so it shrinks). It compares only the kinds the run looked for.

The skills this repository ships are held to `scripts/skill-check/baseline.json` by `bun run check:skills` (`scripts/check-skills.ts`, CI step "Skill contract"). That run leaves dead-path detection off, and also fails when an entry grew against the Git base.
