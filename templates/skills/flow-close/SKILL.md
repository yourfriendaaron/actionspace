---
name: flow-close
description: "Ninth stage of the flow. Keeps the record true automatically at each checkpoint (a landing merges, delegated work finishes, the final acceptance task closes) and before context resets: session notes, discoveries sorted, bd sync. Tears the session down only on the director's word, 'close' or an end signalled in passing: 'going to bed', 'stepping away', 'new session', 'clearing context', 'any loose ends?', 'is everything recorded?'. Teardown ends with the safe-to-clear verdict."
---

# flow-close

Leave the beads true and the machine clean, so a session without context can
make the next call.

## Skip when

Never for the record. No miss, no retro.

## When

- **The record** is automatic and safe to repeat: when a landing merges,
  delegated work finishes, the final acceptance task closes, or before
  context resets.
- **The teardown** waits for the director's word: "close", or a sign the
  session is ending. Then work top to bottom without asking.
- **The offer.** With the asked work staged or landed and nothing running
  or under Needs you, say once: "This looks like a natural stopping point.
  Say 'close' and I'll wrap up." Then wait for the word.

## The record

1. A bead whose work changes the tree closes when its branch is staged, or
   becomes `unverified` when its label says a pass proves it. An outcome
   epic closes by hand once the landing carrying its final acceptance
   merges and no child is open but one left `unverified` for its pass:
   `bd close <epic> -r "outcome demonstrated by <sha>"`, with `--force`
   when one is; then `bd label remove <epic> focus`, `bd sync`.
   Parking-list lines never keep it open. A production action closes when
   verified, a decision on the director's word. A final acceptance task
   whose close reason claims less than its acceptance is reopened, or
   closed failed with its follow-up (`contracts/guides/plan-tracking.md`
   "Completion is demonstrated, not counted").
2. At handover, work `ADOPTION.md`'s offboarding checklist: remove what it
   lists and note each removal's readback on the engagement epic before it
   closes.
3. At each checkpoint, check background jobs and `docker ps` for what the
   session started and no step still needs, and stop it (`WF-28`).
4. Where `WF_DOWNSTREAM_ADOPTERS` is set, the open minor's newest rc, over
   24 hours old with no stable (`gh release list`), raises
   `bd create "actionspace <rc> is not stable: <reason>" -l human` unless
   one naming it is open (`WF-29`).

### Stranded claims

A claim whose branch or pull request exists stands. One whose branch is
gone returns to `open`, unassigned, with a note, unless its work is staged
or merged: then it closes, or stays `unverified` for its pass; report it.

### Session notes

1. On each bead you hold:
   `bd note <id> "session: <state>; next: <step>; uncommitted: <what, or none>; opened: <n>"`.
2. Sort the session's discoveries as `flow-build` does: an unanswered
   ask-list item or scope cut is a `human` bead with a recommendation; a
   workspace fact no bead owns, an edit to the committed document that
   governs its area.
3. `bd sync`, and confirm it succeeded. No file on disk.

## The teardown

1. **Stop what the session started** (`WF-28`). Fold in an agent or
   workflow close to done; stop any other, noting its progress on its bead.
   Stop servers, the local stack, browsers, watchers, background shells and
   containers (background jobs, `docker ps`), the live tests' compose stack
   included (`docker compose down`).
   What another session may still use is listed, not stopped.
2. **Clean git and worktrees**, per repository touched:
   - `git fetch --prune`.
   - The primary checkout stays on `batch`; a dirty one, or one on another
     branch, is reported.
   - `git worktree prune` and `git worktree remove` drop worktrees whose work is staged or
     landed, and landed branches.
   - Anything uncommitted, unlanded or stashed stays; report where, what
     and one proposed action.
   - Never commit or push because the session is ending.
3. Run "The record". Make the next work reachable by a bare "go",
   then give the verdict.

## Verdict

The teardown's handoff, in this order:

1. **Safe to clear context**, or **not safe yet** and the one reason. A
   failed `bd sync` is always unsafe: retry it.
2. `Needs you`, as the session brief's handoff says. Then a line each:
   the workspace's staged tree, whoever staged it, and its
   age; what waits on a pass; each new departure
   (`contracts/README.md` "Departures").
3. What a bare "go" picks up next: run `bd ready --parent <focus>` and name
   its first bead. An empty frontier while the focus has open children is
   "not safe yet".
4. `opened: n`.
5. **Worth knowing** and **One recommendation**: three sentences at most
   together.

## Retro

Run when the final acceptance task closes or the director asks; it writes
no document.

1. List each miss: a review finding, failed pass item, stuck stop, repeated
   suppression, tooling stall, or a fact a builder lacked and had to dig
   out (a log or view it was not given).
2. Each miss is one line with a count on the workspace's rule-ideas bead,
   bumped when already there, no bead per miss; at its second occurrence
   its cause is removed, never a reviewer's rule (plan-tracking's "A miss
   is fixed at its cause").
3. A fact the builder lacked goes where the next builder meets it: the
   error message, the template, or the committed document that governs its
   area; never `bd remember`.
4. A check suppressed more often than fixed is repaired or removed. Each
   review pass's findings are counted fixed or declined on the rule-ideas
   bead; a binding rule whose findings are mostly declined is proposed for
   repair.
5. An `escape` bead's fix is read for the cases its class owes
   (`contracts/guides/plan-tracking.md` "Misses and rule ideas").

## Next

`flow-build` for the next ready bead; `flow-shape` (`flow-engage` for a new
client) when the next outcome is unclear.
