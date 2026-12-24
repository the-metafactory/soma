# Permissions table

The ask-before list in `policy/behavior.md` is prose: a model can read past it.
The permissions table puts the same boundaries in front of the policy guard, so
a matching tool call the table does not allow is refused before it runs. The
prose stays in every projection; the table is a gate on top of it, not a
replacement.

## Where it lives

`<soma-home>/policy/permissions.json`. The principal writes the `actions`,
`patterns` and `merge` keys by hand; `soma policy grant` and `soma policy
revoke` add and remove `grants` from a terminal outside any session (see
below). `soma init` does not create the file, and the grant verbs refuse to
create it.

Whether or not the file exists, the policy guard denies a session's tool call
that runs `soma policy grant` or `soma policy revoke` (directly, through
`rtk`, a package runner, `bun run soma`, `arc run soma` or `bun src/cli.ts`),
so no session can grant itself. It also denies a Write, Edit, MultiEdit or
NotebookEdit of the file, or the substrate's own edit tool where it differs, and a shell redirect, `tee`, `cp`, `install`, `ln`,
`sed -i`, `perl -i` or `truncate` that targets it or the `policy/` directory.
An `mv` or `rm` of the file or of any directory that holds it is denied too,
since a missing table turns the gate off. Relative paths resolve against the
call's directory after any `cd` earlier in the command.

Every check in the gate reads the commands inside a command by the same rules:
inside `( )`, `{ }`, `$( )`, `<( )` and backticks, double-quoted or not, after
`then`, `do` or another reserved word, in a function body, after a `case`
pattern, after a single `&`, and in the text of
`bash -c '…'`, `eval '…'` and `rtk run '…'`.

A command behind a program that only starts it is judged like the command alone:
`sudo -u me …`, `timeout 60 …`, `nice -n 5 …`, `env -u X …`. The programs and
the options that leave the command as written are listed in
`src/policy/command-runners.ts`. Any other option before the command, such as
`env -S`, `env -C`, `sudo -i` or `time -o`, and a word with `=` that may be a
program, such as `sudo /tmp/a=b/git`, makes the guard refuse the call,
also without a permissions table.

The command that `xargs` starts, or `find` through `-exec`, `-execdir`, `-ok` or
`-okdir`, is judged too. The words that the pipe or `find` fills in count as a
variable: `… | xargs git push origin` is a push whose branch is not resolved, and
`… | xargs rm -rf` a delete. With an option that replaces a word (`-I`, `-J`,
`-i`, `--replace`) the command is judged twice, once with every such word replaced
and once as written with the input at its end, and the stricter answer counts. So
`… | xargs -I{} git push origin feat/x` asks for `push-trunk` too. After `-execdir` and `-okdir` the directory is
unknown, so only a grant without `cwd` covers the command. An `xargs` option that
the guard does not know is not refused: the word after it is read both as its
value and as the command. A command that holds more than four `xargs` or `find`
calls, counted from the outermost one and in the text of `sh -c` too, is refused.

The verb check also catches options before either word (`soma --soma-home x
policy grant`), text a shell runs
(`bash -c '…'`, `eval '…'`, `printf '…' | sh`, a heredoc fed to `bash`,
`… | xargs soma`), a shell function or alias defined in the same command
(`f() { soma "$@"; }; f policy grant push`), and a variable standing in for
`soma` or for its subcommand or verb. In a plain `gh` call, the `OWNER/REPO`
after `-R` or `--repo` is not read as the `soma` command.

This protection is a pattern check like the rest of the gate, not a sandbox.
It does not catch a write through an interpreter (`python -c`, `node -e`), a
grant verb run from a script file or from an alias or function defined before
the command, a command word assembled from parts (`so""ma`),
`dd of=`, or a symlink that points at the file.

The verbs check a second time when they run: `soma policy grant` and `soma
policy revoke` exit 1, leaving the table unchanged, when the process carries a
substrate's session variable (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`, `GROK_SESSION_ID`, `PI_SESSION_ID` or `SOMA_SESSION_ID`, any
non-empty value). This catches the script file and the predefined alias the
pattern check misses. It reads only the environment, so a command that clears
those variables first gets past it (#1435).

The third check closes that gap: before either verb writes, it asks for the
principal's presence (see "Principal presence check" below). An in-substrate assistant
cannot press the fingerprint sensor or type into the system dialog, so a
command that clears the session variables still cannot change the table
through the verbs.

What still holds: a direct edit of the file, through an interpreter or any
other write the pattern check misses, is guarded only by the session write
hook described above, and the presence check does not see it. The same holds
for a script that imports Soma's own table functions and hands them a check of
its own: it is a write from a script, like any other. Signing the
table, so the guard could reject an edit the verbs did not make, is not part
of this change. Keep the file writable only by the principal's account if a
session runs under another, and read `soma policy permissions list` after a
session that had shell access.

```json
{
  "actions": {
    "push": "ask", "push-trunk": "ask", "merge": "ask", "deploy": "ask", "delete": "ask",
    "send": "ask", "spend": "ask", "env-edit": "ask",
    "principal-content": "ask", "irreversible": "ask"
  },
  "patterns": { "send": ["^broadcast\\b"] },
  "merge": { "reviewers": ["review-bot"], "authors": ["worker-bot"] },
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
- `merge.reviewers`: the logins whose Sage review `soma ship merge` accepts.
  Absent or empty, the verb refuses every merge.
- `merge.authors`: the logins whose PRs `soma ship merge` merges. Absent or
  empty, the verb refuses every merge.

An unknown action name, a bad decision, an invalid regex or an unparseable
`until` makes the whole table invalid, so a typo cannot read as an absent
entry.

## Grants from the principal's terminal

```sh
soma policy grant push --cwd ~/work/acme/app --ttl 2h --note "feature branches"
soma policy revoke push --cwd ~/work/acme/app
soma policy revoke --expired
soma policy permissions list
```

- `soma policy grant <action> [--cwd <dir>] [--ttl <n>m|<n>h] [--note <text>]`
  appends a grant. `--cwd` resolves against the current directory; without it
  the grant covers every directory. `--ttl` sets `until` to now plus the
  duration; without it the grant does not expire. The verb refuses when the
  table is absent or invalid, and when the action is not `ask` in the table:
  `allow` needs no grant, `deny` is never granted, and an action missing from
  the table is denied whatever the grants say.
- `soma policy revoke [<action>] [--cwd <dir>] [--expired]` removes every grant
  that matches all the given filters. `--cwd` matches a grant naming that
  directory exactly. `--expired` keeps only grants whose `until` has passed,
  and is the one form that needs no action. A revoke that names an action and
  matches nothing exits 1 and leaves the file alone, with or without
  `--expired`.
- Grant and revoke each hold the directory lock `policy/permissions.json.lock`
  from the read to the write, so two edits at once both land. A verb killed
  while it holds the lock leaves the directory behind; the next one waits ten
  seconds, then names it so the principal can remove it.

Both verbs write through a temporary file and a rename, keep the file's mode,
and leave the other keys as they were.

### Principal presence check

Grant and revoke each ask for the principal's presence after every other check
passes and just before the write, with a prompt that names the edit, such as
`Soma: grant merge in "/home/me/work/acme/app", for 2h`. The prompt quotes the
directory and note and always states the expiry (`no expiry` for a grant
without `--ttl`), so a directory name cannot pose as a duration. A grant's
`--ttl` runs from the confirmation, so a slow prompt does not shorten it. A grant the
table refuses, a revoke that matches nothing, `soma policy permissions`, and
`--help` never prompt. The prompt is shown while the verb holds the edit lock,
so what the principal confirms is what the verb writes; a second grant or
revoke started meanwhile waits up to ten seconds for it.

- **macOS:** a small Swift helper asks LocalAuthentication for the device
  owner (`deviceOwnerAuthentication`): Touch ID, with the login password as the
  fallback. Its exit status is the only answer, and only success writes. Soma
  builds the helper with `/usr/bin/swiftc` (the Xcode command line tools) on
  every check, into a new private temporary directory that it removes
  afterwards, so no helper binary stays on disk for a session to replace. The
  compiler and the helper run with a fixed environment, so a `DYLD_*`,
  `DEVELOPER_DIR` or `PATH` set by the caller does not reach them. Building
  takes a few seconds.
- **Every failure refuses**, and the table stays unchanged: a cancelled or
  failed prompt, a missing compiler, a build error, no answer within two
  minutes, or no Touch ID or password check available to the process. No flag,
  environment variable or file skips the check.
- **Other platforms:** the verbs refuse and say to edit the table by hand. The
  principal can still do that; the session write hook still guards the file.

## How the guard decides

The gate runs inside `soma policy guard` (`src/policy/permissions.ts`), after
runtime inspection and before the write-target check. Its stage is
`permissions`.

Every substrate with a tool-call guard runs the same gate:

| Substrate | Path to the gate |
| --- | --- |
| Claude Code, Codex, Grok | the PreToolUse hook runs `soma policy guard` |
| Antigravity | the PreToolUse hook translates the call to Claude Code's tool names, then runs `soma policy guard` |
| Pi.dev | the projected `soma-path-guard.ts` extension calls the same guard, `evaluateToolCallPolicyGuard`, inside pi's process |

Called with `--substrate codex`, `grok` or `pi-dev`, `soma policy guard` and
`soma policy inspect --permissions-cwd` know that substrate's own edit tools, so
the gate also covers a Codex `apply_patch` (every file it names, move
destinations included) and a Grok `StrReplace` or `search_replace`. No current hook uses the
`inspect` form; it stays for Codex and Grok hooks from earlier installs.
`src/policy/tool-dialects.ts` maps Codex, Grok and Pi.dev to their tool names
and input keys, and `test/policy/tool-dialect-hook-parity.test.ts` runs a sample of
calls through each substrate's own chain and the guard, and fails when the guard
allows one the chain denies. Pi.dev keeps two checks the guard does not have:
its path guard blocks writes to protected paths, and in an Algorithm run's
execute phase `soma-algorithm.ts` blocks calls whose destination it cannot parse.

`test/policy/permissions-hook-parity.test.ts` drives an outbound send the table
omits, an in-session `soma policy grant` and an ordinary command through the
Codex and Grok hooks, Pi.dev's extension and, for Claude Code, the guard itself,
and expects the same decisions. It also checks that a `push` grant
allows a push inside its directory and not outside it on those four, that the
Codex and Grok hooks pass a relative `cwd` through so it is denied, and that
Pi.dev's path guard denial wins over a held `ask`. Antigravity is not in that
test; `tool-dialect-hook-parity.test.ts` runs a gated push through its hook.

| Table state | Result |
| --- | --- |
| absent | The gate is off: only writes to the table file are denied. Behavior is unchanged until the principal writes a table. |
| invalid or unreadable | Every action the catalog matches is denied (fail closed). Other tool calls run, so the session can still read and report. |
| loaded | A raw `gh pr merge` or `glab mr merge` is denied whatever the table says about `merge`, with a reason that names `soma ship merge`. Each other matched action takes its decision; `ask` needs a covering grant. A grant's `cwd` is checked against the directory the command runs in: the call's directory, moved by an earlier `cd` or by `git -C`. |

A permissions `ask` is held until the later stages run, so a write-target or
inbound denial still wins. On Claude Code, Codex, Grok and Pi.dev an `ask`
reaches the session as a denial whose reason names the action and where a grant
goes. Antigravity's hook returns `force_ask` instead, so Antigravity asks the
principal about that call.

## `soma ship merge <pr-number>`

The merge gate. It squash-merges the PR only when every check below holds at
the PR's current head, and otherwise exits non-zero and names the failed check.

| Check | Holds when |
| --- | --- |
| `permissions` | The table is loaded and `merge` is `allow`, or `ask` with an unexpired grant covering the current directory. Checked before any forge call. |
| `reviewers` | `merge.reviewers` lists at least one login. |
| `authors` | `merge.authors` lists at least one login (checked before any forge call), and the account that opened the PR is one of them. |
| `pull-request` | The PR is open and not a draft. |
| `base-branch` | The base is the repository's default branch, read before the other checks and again just before the merge. |
| `review` | A listed reviewer posted a review headed `## Sage code review — approved` or `— commented` (with or without `(prose only)`), whose `commit_id` and `sage:reviewed-commit` marker are both the head. An `approved` review is refused only if it lists or counts a blocker or major finding. A `commented` review may report only suggestions and nits. The latest such review of each listed reviewer decides, and a listed reviewer's change request on the head refuses. |
| `ci` | At least one check on the head succeeded, none is pending or failed (check runs, commit statuses, and workflow runs that have no check run yet). `neutral` and `skipped` do not fail. |
| `merge` | The forge accepts the squash merge pinned to the head. |
| `read-back` | The PR reads back as merged into the default branch at that head. A queued or auto-merge is not a merge. |

GitHub's merge call pins the head but takes no expected base. A PR retargeted
between the last base check and the merge call therefore still merges, into the
new base; `read-back` then exits non-zero and names the branch it landed on, but
the verb does not undo the merge. The principal accepts this race (node #1294),
because retargeting another account's PR takes write access. That does not make
it harmless: a branch rule can bar the retargeting account from a branch that
the shipping credential may still merge into, and the race then gets past that
rule. A forge rule that also bars the shipping credential from updating the
branch closes the race for that branch.

A review of an earlier commit does not count, even when a rebase left the patch
unchanged.

The table is read from `.soma` in the caller's `HOME`, and the repository is the
one `remote.origin.url` in the current repository's own config names (`GIT_*`
variables and `insteadOf` rewrites are not applied). The verb takes no
`--soma-home`, repository or PR URL, so a caller cannot point it at another
table or spend a grant on another repository. It does not stop a session that
rewrites `HOME` or `origin` first. GitHub on `github.com` only.

While a table is loaded, the policy guard denies an agent's raw `gh pr merge`
or `glab mr merge` even under `merge: allow` or a covering grant, so the verb is
the agent's path to a merge (node #1287). The guard still sees only these named
commands: a `gh` alias, `gh api`, or a merge from inside a script is not
caught (see the limits under "What the catalog matches"). The guard does not deny
`soma ship merge` for the merge action: the verb checks the grant itself. With
no table the raw command runs as before; with an invalid table it stays denied.

## What the catalog matches

| Action | Commands |
| --- | --- |
| push | `git push` (also through `git -C`, `rtk`) |
| push-trunk | a `git push` that writes the repo's default branch; see below |
| merge | `gh pr merge`, `glab mr merge` (also through `rtk`, after a `cd`, or with `-R`/`--repo` anywhere); with a table loaded these are always denied, see `soma ship merge` |
| deploy | `wrangler deploy/publish`, `vercel --prod/deploy`, `netlify deploy`, `fly deploy`, `firebase deploy`, `npm/pnpm/yarn/bun/cargo publish`, `kubectl apply`, `helm install/upgrade`, `terraform/tofu apply`; also through `npx`, `bunx`, `pnpx`, `pnpm dlx`, `yarn dlx` |
| delete | `rm` with a recursive flag, `git branch -d/-D`, `git push --delete` or `:ref`, `git clean -f`, `gh`/`glab ... delete`, `find -delete`, `kubectl delete`, `terraform/tofu destroy` |
| send | `mail`, `mailx`, `sendmail`, `msmtp`, `mutt`, `neomutt`, `gh pr/issue comment`, `glab ... note`, any argument naming a Slack, Discord or Telegram webhook |
| env-edit | Write or Edit of a `.env` or `.env.<name>` file (not `.example`, `.sample`, `.template`, `.dist`); a shell redirect, `tee`, `cp`, `mv`, `rm`, `sed -i`, `truncate` or `sudoedit` that names one (`sudo -e` is refused as an option the guard does not know) |
| spend, principal-content, irreversible | nothing by default; the table records them for coverage, and `patterns` can add commands |

This is a pattern gate over named commands. It does not catch: a single-file
`rm`, a push or send done from inside a script, an interpreter or an API call
(`gh api`, `curl` to a non-webhook URL), a `gh` or `glab` alias, a command built from variables, a file
name that reaches a command as data (`echo .env | xargs tee`), MCP
tools, a `cd` inside a script, or a push that names only a source
branch (`git push origin feat/x`) that git remaps to the default branch
through `remote.<name>.push` (set in config, by `git -c` or by `GIT_CONFIG_*`):
the guard matches such a push by the branch name it names and does not read
that config. A default branch other than `main` or `master` is known only
from `refs/remotes/<remote>/HEAD`; once that file is removed (`git remote
set-head <remote> -d`, a single-file `rm`), a push to that branch does not
match `push-trunk`.

A grant's `cwd` is only as good as the directory the guard can see. When the
command can point itself somewhere the guard cannot resolve (`cd $X`, `cd
~user`, a path with a backtick, `cd -`, `popd`, a bare or `+N` `pushd`, `git
--git-dir`, `git --work-tree`, or `GIT_DIR=` or `GIT_WORK_TREE=` anywhere in the
command: a prefix, `export`, `declare -x` or a bare assignment), the match has
no known directory and only a grant without `cwd` covers it. The same holds
after a `cd` in `{ }`, an `if`, a loop, a `case`, a function body or the text of
an `eval`, after a `cd` that `&&` or `||` may skip (`a && cd b; …`), after one
in a pipe or in a list that ends in `&`, and after `command cd` or `chdir`. A
`cd` inside `( )` or `$( )` counts for the commands beside it there and moves
nothing after it. A script that changes directory and a variable exported before
the tool call are not seen. Those stay under the prose rule and the principal's
review.

A command with a quote or bracket that never closes is refused: the shell could
not run it, or the guard misread it. That does not hold inside a heredoc body,
which may be another language, or the text of `bash -c`, `eval` or `rtk run`;
those are judged as far as the guard can read them. A command that bash and zsh
read differently, because of a single quote inside a quoted `"${ }"`, is refused
when the two readings end in different places. A heredoc inside another command
counts as plain text only when nothing in the tool call runs a shell.

## Pushes to the default branch

A `git push` that writes the default branch matches `push-trunk` as well as
`push`. The default branch is `main`, `master`, and the branch
`refs/remotes/<remote>/HEAD` names when that file exists. The guard reads
`.git` files only (`HEAD`, `commondir`, the remote's `HEAD`), so
a worktree works and the hook starts no process and makes no network call.

The targets come from the push's refspecs: the destination after a `:`, else
the source, with `HEAD` or `@` read as the current branch and `heads/main`
read as `main`. A push with no refspec (`git push`, `git push origin`) is
not resolved: git then follows `remote.<name>.push`, `push.default`,
`remote.<name>.mirror` and the remote the branch config picks, and an agent
can change all of that config. Name the branch instead:
`git push -u origin feat/x` or `git push origin HEAD`. A push to a feature branch or a tag does not match
`push-trunk`; the ordinary `push` decision still applies.

The guard counts a push as one to the default branch (fail closed) when it
cannot tell: a directory it cannot resolve (the `cd $X`, `GIT_DIR=` and
`--git-dir` cases above), a refspec with a variable or a wildcard, `--all`,
`--mirror` or `--branches`, or a push of `HEAD` where `.git/HEAD` cannot be
read, is detached or is a reftable placeholder, a push of `HEAD` after any
other command in the same tool call (`git checkout main && git push origin
HEAD`), or a push with no refspec. Such a match has no known directory, so only a
`push-trunk` grant without `cwd` covers it.

A `push-trunk` grant also covers the `push` of the same command, since it is
the narrower permission. A table without a `push-trunk` entry denies pushes
to the default branch, like any action the table omits. When one command
matches several actions, a denial is reported before an ask.

Commits made on the default branch without a push are not gated.

## Coverage of behavior.md

`soma policy permissions check-behavior` maps each item of every
`Permission…` section in `policy/behavior.md` to an action. It exits 1 when the
table is absent or invalid, when behavior.md is missing or lists no permission
boundary, or when an item maps to no action or to an action that is not `ask`
or `deny` in the table. `soma policy permissions list` prints the table alone
and exits 1 only when it is invalid; bare `soma policy permissions` prints both
and exits as `check-behavior` does. A new ask-before phrase the mapping
does not know fails the check until the mapping in `permissionBoundaryCoverage`
learns it.
