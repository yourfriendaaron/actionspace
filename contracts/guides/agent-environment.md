# Agent environment guide

> Tier 2 guide · Status: draft
> Governs: changing what an agent can read, run, install or reach: sandbox,
> permissions, hooks, instruction files, dependencies, MCP servers
> Paths: `AGENTS.md`, `.claude/**`, `.agents/**`

`PHILOSOPHY.md` "Security calibrated to a stated threat model" puts the author
inside the threat model; this file is the control set that follows, answering
threat 5 of `guides/security.md` "Threat model: write yours first".

**The premise.** Nearly every line of this platform is written by an agent,
which is also a program that reads text written by strangers, runs commands,
installs packages and holds credentials. Every control the document set applies
to a running app applies to the thing that writes it. An organization can
decide its own staff act in good faith; it cannot decide that a model reading a
hostile file will ignore it.

**Who reads what.** Sessions run unattended: nobody watches a transcript while
it runs, and nobody reads a diff before it merges. The control on every change
is the required gate (`WF-10`, `WF-18`), so no control in this file may depend
on a person reading anything.

## Scope, and the two tiers of control

**Which environments.** Any environment in which an agent writes, reviews or
runs this platform's code or doctrine: a worktree on the director's machine, a
hosted development environment, an agent started by a forge event, a scheduled
agent.

| Tier | Sections | Binds |
| --- | --- | --- |
| Baseline (`SEC-28`) | §"Isolation", §"Egress", §"Credentials in the environment", §"The supply chain", §"Unwatched sessions, and what a forge-hosted runner adds", §"Consumed model-context servers", §"Instruction files are persistent memory" | Every agent environment, with or without a production credential. |
| Production-access preconditions | The baseline plus §"Production access" | An environment with standing access to production data or credentials. |

A uniformly maximal control set gets turned off. The baseline holds even with
no production credential, because the repository is itself the asset: others
pin and execute what these environments produce.

## What an attacker gets from this environment

In increasing order of how long the compromise lasts:

1. **The credentials the environment holds.** Bounded by
   §"Credentials in the environment" and by rotation.
2. **The code and doctrine the agent writes,** which adopters pin. The
   controls are `WF-10` and the gate (`guides/enforcement.md`); what the gate
   cannot detect can land, and `WF-19` keeps the gate from being weakened.
3. **The instruction files the next session loads**
   (§"Instruction files are persistent memory"). This outlives the session,
   the worktree and usually the investigation, which is why it gets missed.

## Isolation

The rule is `SEC-28a`; this section is why, and how a harness meets it.

### The sandbox is on, and the unsandboxed retry is off

A harness that retries a refused command outside the sandbox turns every
control here into one prompt. Where the harness offers that fallback, deny it
in settings rather than relying on the agent to decline. The adapter records
where (`agent-harness.md` "Agent harness").

### One environment per unit of work

A worktree per piece of work also bounds blast radius: a session that reads
a hostile file holds one worktree, not the whole checkout.

### Background processes and interactive dev servers

Never spawn a long-running process (a dev server, a test watcher, a database
emulator) synchronously in a raw shell call: it hangs the turn, loses output,
leaks ports, and leaves orphans that collide with later runs. Where the harness
supports managed pseudo-terminals (for example `opencode-pty`), run them there,
kill them when their step ends (`WF-28`), and allowlist their commands in the
harness permissions so none hangs on a prompt nobody can answer.

## Egress

The rule is `SEC-28b`; this section is why, and how a harness meets it.

### Default deny, with a named allowlist

Outbound network access is denied by default and opened host by host: the
forge, the package registry, the model provider's API, and the documentation
sources it may fetch. Reading a hostile file is not itself a compromise;
what leaves is. Exfiltration is the payload of nearly every successful
injection against a coding agent, and the outbound request is the step that is
cheapest to block and hardest to retrofit.

### Every entry carries a reason, and the list changes on the director's word

Every entry states why it is there, in the tracked file holding the list; a
wildcard is not an entry. A reason given in a session or a commit message is not an entry,
because the next agent reads the list and nothing else. Adding, widening, or
deleting the reason beside a host is loosening an egress control (`WF-08`):
a decision on the agent's account, not a verification.

**The entry records the decision, not only the reason:** the reason, who gave
the word, and the date. An approval carried in a message dies with its
context, while the host stays reachable across every context clear; and at
engagement handover "the director" stops naming one person
(`PHILOSOPHY.md` "The two-role operating model").

**Which words become a tracked record.** Most `WF-08` acts happen once. Two
authorize something that stands: an
egress entry (recorded here) and a consumed server (with its hash,
§"Pin the tool-description hash, and alert on a change").

**An alert on a change to the list: not built.** Nothing signals a host that
appeared without a recorded decision. Until something does, the director's word
is the whole control.

### What an allowlist does not stop

Data written to a destination already permitted: a commit pushed to the forge,
a comment on a merge proposal, a package published to the registry. An
allowlist reads like a complete control and is not one. That half is covered by
`WF-10`, the `WF-08` list, and the audit trail.

## Credentials in the environment

The rule is `SEC-28c`; this section is why, and how a harness meets it.

### Denied or masked by default

Credential files and credential-bearing environment variables are denied at the
harness, not hidden by convention. A session holds nothing it was not given for
a stated purpose.

### The typed accessor rule reaches here

`SEC-04` binds an agent environment too: a secret read outside the accessor
is the same defect as in an app, with nobody watching the transcript.

### Short-lived and revocable, always

`SEC-28c`. A long-lived static secret here is the failure `SEC-13` forbids,
one layer out.

### The agent authenticates as itself

`IDN-04`, `SEC-13`: revocation and audit stay specific. The client's grant
is what bounds a compromised client until revoked (`JWT-17`).

## The supply chain

The rule is `SEC-28d`; this section is why, and how a harness meets it.

### Installs are lockfile-frozen, with hash verification

`SEC-28d`; `checkAgentBaseline` holds the frozen half. An install allowed to resolve a new version is one an
attacker can steer, and the agent cannot tell a resolution from an attack.
No lifecycle script runs (`ignoreScripts`), and a build script missing from
`allowBuilds` fails the install (`pnpm-workspace.yaml`).

The package manager is the one thing installed before the lockfile can be
read. Node 25 and later bundle no corepack, so a container build, script or CI job
installs it globally at an exact version (`npm install -g corepack@0.36.0`),
and corepack then refuses a pnpm whose registry signature fails, or whose hash
differs from the one a `packageManager` pin carries. The
guard accepts that form alone: `npm` the command's first word — an assignment
or `env` before it can set the registry the install fetches from — one
package, corepack or pnpm, an exact version. A registry set by a variable
(`npm_config_registry`, `pnpm_config_registry`, or `COREPACK_NPM_REGISTRY` for
the pnpm corepack fetches) is refused with the unfrozen install.

### A new runtime dependency needs the director's word

`WF-08`, stricter than `SEC-19` on its own: a transitive dependency runs with
the API server's database credentials. A development-only dependency is the
agent's to add once its release clears the release-age floor, recorded as
decided.

### A minimum package age

A version published minutes ago is the shape a compromised release takes. Set a
floor below which a new or upgraded package is not installed without a
decision: the director's number, traded against how long a real security patch
waits (here `minimumReleaseAge` in `pnpm-workspace.yaml`, with
`minimumReleaseAgeStrict` failing the install rather than falling back). An
exception is one pinned version at a time, in a tracked file. A floor written
as guidance is a floor nothing applies.

### Manifests and lockfiles are sensitive paths

Listed in `contracts/security.md` "Security-sensitive paths" (`WF-10`). A lockfile edit is a code change, and a resolution
graph is not something a reading verifies, so the controls that hold are
mechanical (§"Installs are lockfile-frozen, with hash verification",
§"A minimum package age"), plus one decision
(§"A new runtime dependency needs the director's word"). CI installs with
`--frozen-lockfile`, so a manifest that disagrees with its lockfile fails the
gate.

**A generated dependency delta: not built.** A report of manifest and lockfile
changes over a span, with the packages permitted to run an install script, so
the director decides on that report rather than on a diff (`WF-08` and
`SEC-19` in `contracts/README.md` "Binding and advice").

## Unwatched sessions, and what a forge-hosted runner adds

The rule is `SEC-28e`; this section is why, and how a harness meets it.

No session is watched while it runs, so an agent started by an event (a merge
proposal comment, a schedule, an issue) is no less observed than one in a
worktree on the director's machine. A forge-hosted runner needs two controls
on top, because of where its input arrives from and what its token reaches.

### Read-only tokens by default

Specific to a forge-hosted runner: its token reads. Anything that writes,
merges, deploys or comments is a separate credential and the director's
decision (`WF-08`).

### No secrets in the environment

A run started by an event holds no production credential and no third-party
key; a task that needs one is not a task for such a run. The general rule is
§"Denied or masked by default" with
§"The agent holds the use of a credential, never its value" as the one
exception, where the director's instruction states the purpose; an
event-started run has no instruction until somebody gives one.

### Everything the trigger carries is hostile

Merge-proposal titles and descriptions, comments, issue text, branch names,
commit messages and files from a fork are written by whoever opened them. This
is `SEC-08` reached through the forge: labeled, structurally separated, never
read as an instruction. A worktree file, a permitted host's page, a consumed
server's tool description (§"Tool descriptions are ingested external text")
and an install script arrive the same way; the forge differs only in that a
stranger needs no account to open it.

### An event-started agent proposes, and does not merge on its own say

`SEC-28e`. `WF-08` binds every session, whatever started it.

## Consumed model-context servers

`contracts/mcp.md` governs the MCP surface this platform publishes. This
section governs servers an agent environment consumes (`SEC-28f`): the
opposite direction and a different threat.

### Allowlisted, and the list stays short

A connected server is code with a seat in every session's context, so
connecting one is on the ask list.

### Tool descriptions are ingested external text

`SEC-08` names them. A server's tool descriptions, resource contents and error
strings are written by its operator and reach the agent's context through no
capability this platform wrote, so there is no wrapping stage on that path.
That is what makes the allowlist load-bearing.

### Pin the tool-description hash, and alert on a change

A server that serves different descriptions a month after approval is the rug
pull, and it leaves no trace in any diff. Record a hash of the descriptions at
approval, in a tracked record carrying
§"Every entry carries a reason, and the list changes on the director's word"'s
fields: the server, the hash, the reason, who gave the word, and the date. A
bare hash says whether the descriptions moved, not who accepted the first set.

**A changed hash blocks** and needs the director's word again, decided on an
agent's account of what changed: the descriptions are in no diff, so the gate
does not reach them.

**No record exists here yet,** because no server is wired in this repository's
harness settings. Activation: the first connected server lands its pin with
these fields.

### Sampling is denied by default

A server allowed to ask the agent's model to generate text has borrowed the
agent, with its context and outside every control this file puts on the
agent's own work. Deny it unless the director accepts a stated reason.

### A consumed server is a dependency

§"The supply chain" applies to it: a recorded justification in a tracked file
(§"Every entry carries a reason, and the list changes on the director's word"'s
reason), the director's word, and a change made visible by a signal
(§"Pin the tool-description hash, and alert on a change").

## Instruction files are persistent memory

**This is the section the rest of the file exists to protect.**

### What counts as an instruction file

`AGENTS.md`, any equivalent bootstrap file, and everything a
harness loads at session start or on demand: skills, hooks, harness settings,
permission rules, subagent definitions. Here that is `AGENTS.md`,
`.claude/**`, `.codex/**`, `.agents/**`, `.opencode/**`, `.pi/**` and
`opencode.json`.

### Why the class is different

An injection that dies with its session is a bad afternoon. One that edits an
instruction file is loaded by every later session as doctrine, by agents that
cannot tell the edit from the original.

### They are sensitive paths, held by the gate

Listed in `contracts/security.md` "Security-sensitive paths" (`WF-10`); loosening a permission rule or a hook is a `WF-08`
act, a decision on the agent's account of the change, not a verification.
Nothing verifies these paths against a recorded prior state, and nothing in
the gate judges whether an instruction is hostile.

Say it in that form in any proposal that touches them. A control described as
stronger than it is costs more than an absent one, because it stops somebody
building the real thing.

### A hook is the highest-leverage edit in the repository

A hook runs on every matching tool call, outside the model's decision, with
whatever the harness gives it, and appears in no plan. Treat an edit to one as
this document set treats an edit to the security-headers module: one change,
every session, at once.

### The instruction set is the first thing to diff after an incident

A step of `guides/security.md` "Incident response": before concluding that a
session-scoped injection was contained, run `git diff` on the
§"What counts as an instruction file" paths against `main`, or an older
known-good commit if `main` is in question, and read it. A containment
conclusion without that diff is a guess. **A green build proves nothing
here:** there is no recorded anchor, and nothing in the gate compares these
paths with a prior state.

### What checks these paths: the gate, and nothing specific to them

Nothing fails a build because an instruction file changed: a change that
quietly edited `.claude/settings.json` passes the gate like one that edited
nothing. The remedy, when it is wanted, is a check in the conformance pack,
not a reader.

## Production access

The rule is `DATA-17`; this section is the part about the environment.

### The baseline is the precondition

Production access in an agent environment is defensible because the baseline
holds, and for no other reason (`DATA-17a`). The consequence runs backwards:
weakening a baseline control widens production access in a file the amendment
does not touch (§"Amending this file").

### Why access is scoped, not banned

A rule that forbids the normal case is worked around quietly, which is worse
than the access it prevents. Context is cleared constantly and on purpose,
which is why `DATA-17c` scopes approval to the named work, lets a word
recorded on a named bead outlive the session, and has an agent with neither
in hand ask first. A read through the managed SQL path (`DATA-17e`) needs
neither.

### The production database: the managed SQL path

`DATA-17e` gives one plain path, the way a developer runs `psql` against
their own database. With no database credential on the caller's side, a
broker has nothing to inject and a disk nothing to hold. The session with
the host is the director's own sign-in, not a stored secret under
§"The agent holds the use of a credential, never its value".

### The agent holds the use of a credential, never its value

This is what makes `DATA-17b` implementable: the one exception to
§"Denied or masked by default" still yields no credential the agent can read.

1. **The credential never lands on disk or in the agent's shell environment.**
   A broker injects it into the one child process that needs it (the
   accessor path for §"The typed accessor rule reaches here", and the probe
   runner for a model key, `WF-25`). The developer credentials file
   of a tenant-connected local environment is the stated exception, held to
   `SEC-20a`.
2. **The child's output is filtered.** The broker redacts the values it
   injected from that child's stdout and stderr, because a subprocess can print
   what the agent cannot read.
3. **Exactly one secret may sit on disk**, and only where a session cannot
   start without it: the broker's own bootstrap token, scoped to one project,
   read-only, and denied to the agent's reads at the strongest settings layer
   available (a deny the session can edit is a deny it can lift). Injecting the
   token at connect time, with nothing on disk, is better; the adapter records
   which this machine does. The developer credentials file is one other,
   under the same deny (`SEC-20a`), and the pass's sign-in files the last,
   under a deny on the place the broker writes them, each loaded by its
   one browser and never by the agent (`contracts/workflow.md`
   "Environments").
4. **One project and one machine account per engagement,** never shared
   (§"The agent authenticates as itself"): sharing means revoking at handover
   also revokes everything else the account reaches, and the audit cannot say
   which engagement touched what. The names derive from the client slug, so
   nobody re-asks the director:

   | Resource | Name |
   | --- | --- |
   | Secrets-manager project | `<client>-secrets` |
   | Machine account | `<client>-agent` |
   | Forge token | `<client>-ci`, fine-grained, scoped to that client's repository alone |

   Worktrees need no name. Recording a name is not creating the
   resource: each is stood up in a console, the director's access, so an agent
   fills the manifest row and says what remains. A slug that collides with an
   existing project goes back to the director.

### What this section does not settle

The credential's own expiry. §"Short-lived and revocable, always" asks for
short-lived and revocable; a bootstrap token with no expiry meets only the
second. Where the secrets manager cannot express an expiry, record the
departure in `doctrine-local/departures.md` with its own revisit trigger.

## When the harness refuses

A harness permission rule or classifier can refuse an act the director has
already approved. The refusal is a control, so the procedure turns it back
into his word and never around it.

1. **Never route around a refusal:** no other tool, no script doing the same
   act, no split into smaller acts, no settings change.
2. **Quote the word and ask for it restated once.** When the act is inside
   the director's word, quote that word in one line and ask him to restate it
   in his own message, then retry once. A classifier reads the user's own
   message as intent, so a restated word clears most refusals.
3. **A refused subagent returns the act.** A delegated session that is
   refused stops and returns the exact act to the orchestrator; it never
   retries in another shape.
4. **The session that heard the word does the act.** An act resting on the
   director's word runs in the session he gave it in, and a merge a
   delegated session cannot run goes to the session he is talking to.
5. **A second refusal puts one exact command under Needs you.** The director
   runs that command, and the agent runs the readback itself and reports
   what it read.

A standing allow rule (the Auto mode row of `agent-harness.md` "Control
mapping") spares the
restatement for the acts it names, and adding one is on the ask list.

## What the adapter records

`agent-harness.md` "Agent harness" is where a harness names itself: where
the sandbox, permission rules and egress allowlist live, which settings are
managed, and which hooks are installed. This file states the requirement; the
adapter, how one harness meets it. The director's numbers live with
what applies them: the minimum package age in `pnpm-workspace.yaml`
(§"A minimum package age"), and the parallelism ceiling in
`agent-harness.md` "Agent development environment and worktrees".

## Amending this file

The procedure is `guides/security.md` "Amending this file", with the
director's decision taken outside the session that produced the proposal.

A proposal weakening a baseline control says that it widens production access
(§"The baseline is the precondition"). **A check
for the pairing: not built.** A report flagging a span that changes the
baseline while `DATA-17` stays untouched (`contracts/README.md` "Binding
and advice", "The director's word"). Until it exists, the link
holds because this paragraph says so.
