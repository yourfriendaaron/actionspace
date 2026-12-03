# OPERATIONS.md

Debugging references, not rules. Rules live in `contracts/`.

## beads (bd)

bd 1.3, embedded mode, workspace at `.beads/`. `bd` is a tool on PATH, not a
repository dependency.

- **Anonymous metrics are on by default.** `bd config set metrics.disabled true`
  at init.
- **`bd sync` against a fresh remote fails** until `bd dolt push` seeds
  `refs/dolt/data`.
- **`claim.ttl` is ignored.** The lease is fixed at 300s and `bd reclaim`
  defaults to a 10-minute grace. Reconcile a stranded claim by whether its branch
  still exists, never by blanket `bd reclaim`.
- **`bd doctor` is unsupported in embedded mode**: it prints a notice and exits
  0, so it belongs in no gate.
- **`bd comments add` reads long text only from `-f <path>`** (`/dev/stdin`
  works); a bare `-` is stored as the comment itself. `bd note` takes
  `--stdin` or `--file`.

## YAML frontmatter: a colon fails loudly, a hash fails silently

In an unquoted scalar, `: ` ends the key (`mapping values are not allowed`) and
the skill does not load. ` #` starts a comment, so
`description: Build the kernel, then app #1` parses as
`Build the kernel, then app` with no error. After editing frontmatter, parse it
and compare lengths:

```bash
python3 -c "
import io,sys,yaml
s=io.open(sys.argv[1],encoding='utf-8').read()
d=yaml.safe_load(s.split('---',2)[1])
print(len(d['description']),'chars parsed')" path/to/SKILL.md
```

## A personal skill silently overrides the repository's copy

On a name clash, `~/.claude/skills/` wins over `.claude/skills/`, silently.
Check for a personal copy first when a project skill misbehaves.

## A command piped into `tail` does not stop an `&&` chain

`pnpm test 2>&1 | tail -1 && git commit ...` commits on a red result: a
pipeline's status is its last command's. Run the check as its own command, and
capture to a file if you need the tail.

## A fresh shell per tool call forgets the `cd` into the worktree

Each harness command starts in the session's directory, usually the primary.
A `cd <worktree>` in one call does not carry to the next, so an edit
lands in the primary, or a verification runs the
primary's copy and reports green.

- **Claude Code:** `EnterWorktree` with `{ "name": "<name>" }` makes one in
  `.claude/worktrees/<name>`, and `{ "path": ".claude/worktrees/<name>" }`
  moves the session into one cut with `git worktree add`; leave with `ExitWorktree` `{ "action": "keep" }`.
- **OpenCode:** relative edit paths follow the session directory, so after a
  `session_move` address worktree files by absolute path, and run
  `git status` in the intended checkout before a branch's first commit.
- **Any harness without a session-cwd tool:** make every mutation and
  verification one compound command, `cd .worktrees/<name> && pwd && <cmd>`.
  The printed `pwd` is what catches a check aimed at the wrong checkout.

## A worktree inside the repository is walked by `**` globs

Claude Code's worktrees live at `.claude/worktrees/<name>` and every other
harness's at `.worktrees/<name>`, both ignored by `.gitignore`. That is safe
only because every gate enumerates through git or reads a named directory list
(`contracts/guides/agent-harness.md` "Agent development environment and worktrees").
A new gate that walks the filesystem must exclude both `.worktrees/` and
`.claude/worktrees/`.

## A shared `node_modules` breaks the other checkout

Never symlink `node_modules` from the primary into a worktree: a pnpm run there
rewrites the primary's `node_modules/.pnpm/node_modules` hoist links relative
to the worktree, and once the worktree is removed they dangle (tsc then
resolves react to its JavaScript and Carbon props lose `children`). The same
holds for a scratch copy whose `node_modules` links to a worktree's:
`pnpm exec` there attempts an install and rewrites the worktree's `.bin`
shims, so run `node node_modules/vitest/vitest.mjs` directly, or
`git archive` the commit into the scratch directory and install there.

A frozen install takes seconds with hardlinks:
`pnpm install --frozen-lockfile --offline`. Repair a damaged checkout with
`rm -rf node_modules/.pnpm/node_modules && pnpm install --frozen-lockfile --offline`.

## A fresh worktree lacks the generated rule citations

`packages/conformance/src/rule-cites.generated.ts` is gitignored, and install
runs no scripts (`ignoreScripts`). `pnpm test` generates it; before a single
vitest run in a fresh worktree, run `pnpm run -s routing` (under a second).

## A stopped live run leaks its roles

Stopping `pnpm test:live` partway skips each live test's `afterAll`, so its
isolated database and its unsuffixed app roles (`billing_*`, `briefing_*`)
stay on the live-test Postgres. The next run takes on the leftover
`<app>_migration_owner`, which has no `CREATE` on the fresh database, and
migrations fail with `permission denied for database`. Drop the leaked roles;
`DROP ROLE` names each database still holding their objects, which are idle
leftovers to drop first. Letting a live run finish avoids it.

## An agent sent to another repository keeps this one's environment

An agent started from an actionspace session and working in another
repository inherits actionspace's machine-local environment (`LIVE_DB_*`), so
its tests create databases on actionspace's test server. Run another
repository's work from a session in it, or load its environment explicitly:
`mise x -C <repo> -- <command>`.

## A scripted run in scratch clones must stop on its first failure

A delegated script that builds scratch clones stops on the first failed
command and passes the clone's path to every `git` and `bd` call. Otherwise a
failed copy leaves the next commands running in the session's own directory,
committing to a real branch and writing beads in the real workspace. The
session scratchpad is a tmpfs with an inode limit, and each clone carries
`node_modules`: remove one before making the next.

## check-docs' restatement finding moves with the rule count

A word in more than a tenth of rule statements counts as common
(`COMMON_SHARE`, `packages/contracts/bin/check-docs.mjs`), so adding or
retiring rules moves the cut: a sentence no change touched can start or stop
reading as a restatement. After a merge that changes the rule count, run
`pnpm run check-docs` before judging the merge clean, and reword your own
change rather than the flagged sentence.

## A flake fix needs more than a few green runs

Green reruns prove a flake fix only when their count is sized to the failure
rate: 20 runs miss a 1-in-170 failure. Reason over every assertion that
depends on randomness instead (`WF-39`).

## A slow ci run on the self-hosted runner

ci runs as `ghrunner` in `user-1001.slice` at `CPUWeight` 250 against the
desktop user's 500, so a saturated host leaves ci about a third of the CPU
(`systemctl show user-1001.slice -p CPUWeight`). Before
calling a timeout starvation, compare the tiers that ran beside it: tiers at
normal speed beside one timed-out tier mean a hang.

## A skipped job satisfies a required leaf check

A forge can count a skipped required job as passing, which is why the
required check is one success-only aggregate that always runs (`WF-18`). A CI
file names its jobs, not what a branch requires: read the required checks
back from the forge (`contracts/guides/platform-adapters.md` "Git forge").

## A secret value printed by a command lands in the transcript

A first key mint printed the new key on stdout, the harness kept it in the
session, and the key was rotated the same day. Every byte a command prints
reaches the transcript, and a value passed as an argument reaches the process
list and shell history too. Write and read the secret store only in the
guarded form the platform adapter records for it
(`contracts/guides/platform-adapters.md` "Hosting platform", "Secret
binding"): the value travels from the generator straight into
the store, and only the name is printed. A value that reached a transcript is
spent: rotating it waits for the director's word (`WF-08`).
