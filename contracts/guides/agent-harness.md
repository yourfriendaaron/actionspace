# Agent harness

> Tier 2 guide · companion to `contracts/guides/agent-environment.md` · Status: draft
> Governs: the harness settings that meet an agent-environment control (Claude
> Code, Codex, OpenCode, pi), worktrees, or this repository's harness
> departures
> Paths: `.codex/**`

This repository's own agent tooling, by vendor: where worktrees live and the
harness settings that meet `guides/agent-environment.md`. It names vendors
under `ARCH-19` alongside `guides/platform-adapters.md`, which holds the
adopter's platform. An adopter records its own harness under these headings in
its platform adapter (`ADOPTION.md` "Write your platform adapter").

---

## Agent development environment and worktrees

Behaviour: `contracts/workflow.md` "Parallel work". This is the vendor
mapping.

| Requirement | Your tool |
| --- | --- |
| ADE / worktree manager | Claude Code's own (`claude --worktree`, the Agent tool's `isolation: "worktree"`, `EnterWorktree`); elsewhere an agent or a person runs `git worktree add`; either way a lockfile-frozen install follows |
| Worktree root | Claude Code: `.claude/worktrees/<name>`; every other harness (Codex, OpenCode, pi): `.worktrees/<name>`. Both inside the primary checkout, both named in `.gitignore` |
| Variables the ADE exports | _none_ |
| Archive | `git worktree remove` once the branch merged and the worktree is clean |
| Practical parallelism ceiling | No fixed number of worktrees: `PLAN-06` sets how many beads are in flight |

**Why relative and inside the repository.** Machines working the repository
have different home directories, so only a relative root suits all of them. A
root outside the repository is read-only to this sandbox. Inside it, a worktree
is writable where the primary's instruction paths are not: the sandbox denies
the primary's absolute paths, so `.agents/skills/` and `.claude/settings.json`
are editable in a worktree and not in the primary.

**Why Claude Code has its own root.** Claude Code treats only
`.claude/worktrees/` as its managed worktree folder: entering a worktree
anywhere else raises a permission prompt that auto mode cannot approve, which
stalls an unattended run. Other harnesses have no such folder and use
`.worktrees/`.

**Two consequences.** Updating the primary to a `main` that changes
`.agents/skills/**` or `.claude/settings.json` cannot complete from a
sandboxed session: the director runs that pull after the merge. And a pull
that stops partway leaves the incoming branch's files untracked, so the retry refuses with `untracked working tree
files would be overwritten`; compare each path with the incoming blob before
deleting it.

**Nothing checks the tool's settings.** Record each setting by the control
that sets it, not only its value, so a mismatch is diagnosable.

**Shared and per-worktree state** (`contracts/workflow.md` "Parallel work":
shared state has one writer). A worktree links nothing.

| Path | Shared or per-worktree | Single writer? | Note |
| --- | --- | --- | --- |
| `.claude/settings.local.json`, `.local` | primary only | yes | per-machine permissions and tool output; ignored, never committed, and never the only copy of planning text (`PLAN-01`) |
| `node_modules` | per-worktree | n/a | installed from the lockfile |
| _build output_ | per-worktree | n/a | |

An adopter usually adds: an environment file and local secrets (shared, one
writer, so one rotation reaches every worktree), a data directory and a dev
database (shared, one writer: only one worktree migrates or seeds).

**Ports.** One port per app (`platform-adapters.md` "Local development"), and only the worktree
being verified runs servers. Per-worktree ports need their own redirect URIs,
which is usually the reason not to.

---

## Agent harness

Behaviour: `guides/agent-environment.md`, which names no tool. This section
says which setting produces each control here and what is wired. Claude Code,
Codex and OpenCode are supported; pi is not wired.

Claude Code settings are JSON that merge across layers, weakest to strongest:
user (`~/.claude/settings.json`), project (`.claude/settings.json`, tracked),
local project (`.claude/settings.local.json`, ignored), and managed (device
management or the account's server-managed policy). **Managed settings are the
only layer a session cannot edit**, so a control the agent must not widen
belongs there.

### Control mapping

| Requirement | Setting |
| --- | --- |
| `agent-environment.md` "The sandbox is on, and the unsandboxed retry is off" Sandbox on | `sandbox.enabled: true` and `sandbox.failIfUnavailable: true`, so a sandbox that cannot start refuses the session |
| The same heading: unsandboxed retry off | `sandbox.allowUnsandboxedCommands: false`; without it every control below is one prompt away |
| "Default deny, with a named allowlist": egress allowlist | `sandbox.network.allowedDomains` with `sandbox.network.allowManagedDomainsOnly: true` |
| "Denied or masked by default": credentials denied or masked | `permissions.deny` (e.g. `Read(./.env)`, `Read(~/.aws/credentials)`) and `sandbox.filesystem.denyRead` |
| "Denied or masked by default": no bypass of the permission prompt | `permissions.disableBypassPermissionsMode: "disable"`; `allowManagedPermissionRulesOnly: true` where the deny list is centrally owned |
| "Allowlisted, and the list stays short": consumed servers allowlisted | `allowedMcpServers` matched by URL, not name, with `allowManagedMcpServersOnly: true` |
| "Sampling is denied by default" | Per server at connection time; each allowlist entry carries its own `sampling` field, and an entry without it is wrong |
| "What counts as an instruction file": instruction-surface changes | Held by the required check and branch protection like every other change (`WF-10`); no separate report |
| Plugin sources restricted | `strictKnownMarketplaces`, once a private marketplace exists |
| Minimum harness version | `requiredMinimumVersion`, so an older build refuses to start |
| Auto mode (`agent-environment.md` "When the harness refuses") | `autoMode` in user or managed settings, never project settings, which the classifier does not read; each array keeps `"$defaults"`. `autoMode.environment` names the director as the user whose word the contracts require and states that recording his decisions on beads is expected. `autoMode.allow` carries two prose rules: running a command through the production credential broker and starting the deploy, each allowed only on the word in that conversation. Adding either rule is itself a `WF-08` act |

The sandbox does not run natively on every desktop platform; record which
platforms the settings cover and what the others do instead.

### What this repository wires

No guard hooks are wired. The tracked `.claude/settings.json` carries the
`SessionStart` hook and `"autoMemoryEnabled": false`
(`guides/plan-tracking.md` "Setup"); it carries no sandbox, permission or
allowlist configuration. The control around a session's edits is the
required check (`WF-18`); nothing logs which instruction files a session
loaded (`guides/agent-environment.md` "They are sensitive paths, held by the
gate").

**The sandbox is absent from this file on purpose.** Isolation and egress
(`agent-environment.md` "Isolation", "Egress") come from the account's
server-managed policy, the one layer a session cannot edit. A copy here would
be a weaker, session-editable layer that, once they disagree, asserts a posture
the machine is not in. The adapter names where a managed control lives and who
owns it, never its contents, which no file here can read.

### Departures this repository carries

An adopter records its departures in `doctrine-local/departures.md`, the one
home `check-docs` reads, never in its adapter. This repository adopts nothing
and has no `doctrine-local/`, so its harness departures are this table.

| Control | State | Revisit trigger |
| --- | --- | --- |
| Sandbox and unsandboxed retry | **In force at the managed layer**, not editable from a session | The policy stops covering a machine this repository is worked on |
| Egress allowlist | **Owned at the managed layer**; contents not readable here, so this names the owner, not the domains | Each access review (`guides/security.md` "Access review"): confirm in the console it covers only what the work needs |
| Managed settings | Server-delivered; no local file to read or diff, so auditable only in the console | The first client engagement, where the console owner must be named in writing |
| Secrets-manager token expiry | The broker's bootstrap token has no expiry: revocable, not short-lived (`agent-environment.md` "Short-lived and revocable, always"), because the secrets manager cannot express one | The secrets manager gains expiry, or the kernel mints scoped production credentials |
| Consumed server allowlist | Not configured | Connecting the first model-context server to this repository |

The repository cannot diff or test the managed controls; the access review is
where that gap closes. The rest are conventions held by one person who is also
the only user, defensible until the first client.

**A managed `allowWrite` grant cannot make the primary's instruction paths
writable.** Claude Code's built-in instruction-path protection remasks them
read-only after the grant mounts, and no settings field lifts it. Edit the
skill or settings in a worktree, merge it by pull request, and have the
director pull it into the primary. OpenCode applies such a pull normally from
a sandboxed session, because it has no such remask.

### Instruction loading

`AGENTS.md` is the one file every harness loads every session; every contract
is read on demand (`contracts/README.md`). Claude Code expands at launch the
index `AGENTS.md` imports; a harness that reads `AGENTS.md` raw opens
`.actionspace/contract-index.md` by the name given there. A second harness
uses `AGENTS.md` as its entry point and records here how it reaches the rest.

### Codex

| Concern | Codex | Shared source |
| --- | --- | --- |
| Startup instructions | `AGENTS.md`, read directly; no `AGENTS.override.md` | `AGENTS.md` |
| Instruction capacity | `.codex/config.toml` `project_doc_max_bytes = 393216`, hand-set | — |
| Contracts and guides | Read on demand; the index is not inlined, so it is opened by name | `.actionspace/contract-index.md` |
| Skills | `.agents/skills/<name>`, read directly | `.claude/skills` is a compatibility symlink to `../.agents/skills` |
| Hooks | **None wired** | — |

### OpenCode

This repository tracks no `.opencode/` directory and no
`opencode.json`. The plugin, permission and role rows below are what a client
system configures in its own `opencode.json` and agent directory.

| Concern | OpenCode | Where it is configured |
| --- | --- | --- |
| Startup instructions | `AGENTS.md`, via system prompt and instruction loading | `AGENTS.md` |
| Role architecture | Administrator, Builder, Checker, Dummy, Special | the client's `~/.config/opencode/agents/` |
| Background processes | `opencode-pty` plugin | the client's `opencode.json` `plugin` |
| Process permissions | `permission.bash` allow rules for `pty_spawn` (`npm run *`, `pnpm *`, `bun *`, `wrangler dev*`, `vite*`) | the client's `opencode.json` |
| Agent self-identity | `@gotgenes/opencode-agent-identity` plugin | the client's `opencode.json` `plugin` |
| Pre-execution guard | `cc-safety-net`, evaluated (below) | — |

- **`opencode-pty`.** Long-running dev servers launched through synchronous
  bash calls hang, lose output and leak ports; the plugin gives managed PTY
  sessions (`pty_read`, `pty_write`, `pty_kill`). Plugins cannot raise the
  permission prompt, so `"ask"` resolves to `"deny"`: allowlist PTY commands in
  `permission.bash`.
- **Agent identity.** OpenCode strips agent metadata from history on an agent
  switch, so roles drift; the plugin injects `You are currently operating as
  the "<agent>" agent.` through the experimental chat transform hooks.
- **`cc-safety-net`.** Its destructive-command analysis runs only for the
  built-in `bash` tool, so `pty_spawn` commands bypass it (secret and
  git-metadata protections still inspect every tool). `git push`, `gh pr` and
  `git worktree add` pass unchanged; local discards in a linked worktree need
  `workflow.worktree_mode: true` or `CC_SAFETY_NET_WORKTREE=1`.

### pi

Not wired: no `.pi/` directory is tracked, so a pi session meets `WF-01` and
the required check. A client system running pi adds
adapters in `.pi/extensions/`, auto-discovered once a project is trusted.
