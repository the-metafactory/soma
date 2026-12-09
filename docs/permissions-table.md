# Permissions table

The ask-before list in `policy/behavior.md` is prose: a model can read past it.
The permissions table puts the same boundaries in front of the policy guard, so
a matching tool call the table does not allow is refused before it runs. The
prose stays in every projection; the table is a gate on top of it, not a
replacement.

## Where it lives

`<soma-home>/policy/permissions.json`, written by the principal by hand.
`soma init` does not create it, and Soma ships no verb that writes it: a write
verb would let an agent grant itself. The policy guard denies any Write, Edit,
MultiEdit or NotebookEdit of the file, and any shell redirect, `tee`, `cp`,
`mv`, `sed -i`, `rm` or `ln` that targets it, whether or not the file exists.

```json
{
  "actions": {
    "push": "ask", "merge": "ask", "deploy": "ask", "delete": "ask",
    "send": "ask", "spend": "ask", "env-edit": "ask",
    "principal-content": "ask", "irreversible": "ask"
  },
  "patterns": { "send": ["^broadcast\\b"] },
  "grants": [
    { "action": "push", "cwd": "~/work/acme/app", "until": "2027-01-31T00:00:00Z", "note": "feature branches" }
  ]
}
```

- `actions`: `allow`, `ask` or `deny` per action. An action the catalog
  matches but the table omits is **denied**. `ask` passes only under a grant;
  `deny` is never granted.
- `patterns`: extra regexes per action, matched case-insensitively against each
  shell command segment. Use them for the principal's own send, spend or deploy
  tools.
- `grants`: an `ask` action passes when a grant names it, its `cwd` is the
  tool call's working directory or a parent of it (absent: any directory), and
  its `until` has not passed (absent: no expiry).

An unknown action name, a bad decision, an invalid regex or an unparseable
`until` makes the whole table invalid, so a typo cannot read as an absent
entry.

## How the guard decides

The gate runs inside `soma policy guard` (`src/policy/permissions.ts`), after
runtime inspection and before the write-target check. Its stage is
`permissions`.

| Table state | Result |
| --- | --- |
| absent | The gate is off: only writes to the table file are denied. Behavior is unchanged until the principal writes a table. |
| invalid or unreadable | Every action the catalog matches is denied (fail closed). Other tool calls run, so the session can still read and report. |
| loaded | Each matched action takes its decision; `ask` needs a covering grant. |

Claude Code has no portable "ask" in this hook, so an `ask` reaches the session
as a denial whose reason names the action and where a grant goes.

## What the catalog matches

| Action | Commands |
| --- | --- |
| push | `git push` (also through `git -C`, `rtk`) |
| merge | `gh pr merge`, `glab mr merge` |
| deploy | `wrangler deploy/publish`, `vercel --prod/deploy`, `netlify deploy`, `fly deploy`, `firebase deploy`, `npm/pnpm/yarn/bun/cargo publish`, `kubectl apply`, `helm install/upgrade`, `terraform/tofu apply`; also through `npx`, `bunx`, `pnpx`, `pnpm dlx`, `yarn dlx` |
| delete | `rm` with a recursive flag, `git branch -d/-D`, `git push --delete` or `:ref`, `git clean -f`, `gh`/`glab ... delete`, `find -delete`, `kubectl delete`, `terraform/tofu destroy` |
| send | `mail`, `mailx`, `sendmail`, `msmtp`, `mutt`, `neomutt`, `gh pr/issue comment`, `glab ... note`, any argument naming a Slack, Discord or Telegram webhook |
| env-edit | Write or Edit of a `.env` or `.env.<name>` file (not `.example`, `.sample`, `.template`, `.dist`); a shell redirect or `tee` into one |
| spend, principal-content, irreversible | nothing by default; the table records them for coverage, and `patterns` can add commands |

This is a pattern gate over named commands. It does not catch: a single-file
`rm`, a push or send done from inside a script, an interpreter or an API call
(`gh api`, `curl` to a non-webhook URL), a command built from variables, MCP
tools, or a `cd` or `git -C` that points the command at another directory than
the one the grant was checked against.
Those stay under the prose rule and the principal's review.

## Coverage of behavior.md

`soma policy permissions` prints the table and maps each item of every
`Permission…` section in `policy/behavior.md` to an action. It exits 1 when the
table is absent or invalid, or when an item maps to no action or to an action
that is not `ask` or `deny` in the table. A new ask-before phrase the mapping
does not know fails the check until the mapping in `permissionBoundaryCoverage`
learns it.
