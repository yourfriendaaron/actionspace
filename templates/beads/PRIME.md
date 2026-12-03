# Resume here: the flow

This repository plans in beads. Everything a session needs to resume work is
in the beads workspace, synced over the git remote; nothing that matters lives
only on local disk. The reasoning is `contracts/guides/plan-tracking.md`.

## Who decides

The agent decides anything a revert undoes and logs it: "Decided: X, because
Y". Only the ask list (`contracts/workflow.md` "Hard rules") and a scope cut
(removing, disabling or locking down what the spec asks for) wait for the
director. `flow-engage` and `flow-shape` ask questions; the other stages decide
and report.

## The stages

Each stage is a skill: read `<skill>/SKILL.md` in the skills directory
(`.agents/skills` or `.claude/skills`) when the work reaches it, and follow its
steps as written. Each ends by naming the next.

1. `flow-engage`: a new client or line of work.
2. `flow-prototype`: a question only a trial answers blocks the spec.
3. `flow-shape`: a substantial or unclear goal needs its spec, or one thing
   has two words, or one word two things.
4. `flow-slice`: the director approved the spec.
5. `flow-build`: a bare "go", or a ready bead.
6. `flow-review`: a built change with new behaviour.
7. `flow-verify`: only on "verify it", "start the pass" or "run the pass".
8. `flow-ship`: finished branches stage unasked; "ship it" pushes the staged
   tree and every later one that conversation, "deploy it" deploys `main`.
9. `flow-close`: each checkpoint, and the teardown at the session's end.

Utilities: `capability` and `new-app`, from `flow-build`, linked like the
stages. In a repository that
installs the actionspace packages, `adopt` fires on "adopt actionspace",
"actionspace updated" or "get us to <version>".

## The handoff

A handoff is the message a stage ends with, and nothing else carries the
name. It has two lists and a count:

- `Decided`: one line each, inform items first (a schema change that ships
  is one).
- `Needs you`: three at most. Each opens with the consequence in plain
  words, then the reason it cannot be undone and the ask-list entry
  (`contracts/workflow.md` "Hard rules"), Standing decision or scope cut it
  waits on, ids last. A line citing none is decided and logged instead.
  Each keeps to the director's words, glossing any doctrine term.
- `opened: n`: the beads the stage created. Finishing a bead opens none: a
  discovery is fixed in its branch, or is one line on the epic's parking
  list, and only a security or data defect or a broken journey is a bead.

The note a session leaves on a bead it holds is its session note; the note
naming the tiers a task passed is its tier note.

## Where everything is

| To find | Run |
| --- | --- |
| The selected outcome | `bd list --all --label focus -n 0` |
| Its spec, Standing decisions and integrated acceptance | `bd show <epic>`: the `design` field, or the committed document its `spec-id` names |
| The order of work | `bd ready --parent <focus> --plain --exclude-type epic` |
| The claims, beads waiting on the director or a pass, each with its latest note | `bd list --status in_progress` and `bd show <id>` |
| What waits on the director | `bd human list` |
| What is staged and waits on "ship it" | `bd list --all --json`, beads closed with a `staged` reason |
| What waits on the pass that proves it, staged or merged | `bd list --status unverified` (a bare `bd list` leaves these out) |
| The parking list | the `parking:` notes on the epic, read between outcomes |
| Standing knowledge no bead owns | the committed document that governs its area |
| Anything closed or older | `bd search "<keywords>"` (closed beads included) |

## The habits

- Long text enters a bead field through stdin
  (`bd update <id> --design-file - <<'EOF'`), never through a file left on
  disk.
- Standing knowledge that belongs to no bead is written into the committed
  document that governs its area, in the branch of the work that found it,
  never into `bd remember` or the harness's own memory (Claude Code's auto
  memory is off in `.claude/settings.json`).
- No secret, credential, personal detail or client content enters a bead.
