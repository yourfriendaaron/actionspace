---
name: flow-shape
description: "Third stage of the flow, and with flow-engage one of the two that ask the director. Writes the one durable spec the work is measured against into the outcome epic's design, or the committed document its spec-id names, reconciled with any existing spec, with integrated acceptance and a required Standing decisions section: after approval only that section's ask list waits. Run it for a substantial goal or one whose direction or success is unclear. Skipped for a routine, already-clear or named standalone task."
---

# flow-shape

Write down once what success means, and settle here what the later stages
would otherwise ask. Bead fields are in `contracts/guides/plan-tracking.md`.

## Skip when

- The task is routine and clear, or the director named it as a standalone
  task: go to `flow-build`.
- An approved spec already covers the goal: confirm it still holds, then go
  to `flow-slice`.

## Steps

1. Read first: the engagement page, a prototype's decision note, existing
   specs (`bd search "<keywords>"`, closed epics included; docs and decision
   records), the contracts the goal routes to, and what the tree and
   `bd list` already hold. Before a spec commits to building something new
   or picks between credible approaches, run the `research` skill where the
   harness has one, no client name or content in a query; its one-line scan
   goes under trade-offs.
2. Ask the director only what reading cannot answer: rank the open points
   by how far the answer moves scope or acceptance, and ask the top few one
   at a time, each with a recommended answer that "yes" accepts and its
   trade-off. This is the stage to ask in: a question left for a later
   stage becomes an unknown with a default (step 6). An unknown that
   blocks the spec and only a trial can answer: `flow-prototype`, then
   back here.
3. The spec holds the destination, not only the next demonstrable outcome.
   Acceptance in parts that could ship and be verified apart is several
   outcomes: propose them in order, then one spec each.
4. Write exactly one spec, through stdin:

   ```sh
   bd create "<outcome>" --type epic --acceptance "<integrated acceptance>" \
     --description "<who it is for and why now>" --design-file - <<'EOF'
   <the spec>
   EOF
   ```

   An existing outcome epic takes `bd update <epic> --design-file -`. The
   engagement page's epic never takes the spec: a new outcome epic sits
   under it (`--parent <engagement epic> --no-inherit-labels`). A spec whose audience or
   lifetime is wider than the outcome is a committed document named by
   `--spec-id <path>`, never in `contracts/`; the epic's `design` then holds
   only the pointer.
5. The spec covers purpose and users; the destination as present state;
   scope and exclusions; acceptance naming in each line the trigger, what is
   observed and the failure case;
   constraints and trade-offs; the operating surface it adds (jobs, alerts,
   accounts, vendor bills) against the engagement's run budget. A technical
   decision appears only when material to the outcome. Each destructive or
   outward act states who confirms it as the consequence the director
   approves, never as a field value: "a delete asked for in Claude is
   confirmed by Claude's approval prompt" or "it waits on a confirmation
   screen in the app" (`CAP-15`, `MCP-15`). A screen in it shows
   outcomes and the user's own choices, and cites the prototype's
   screenshots of its approved look; a spec line that shows system state
   (freshness, sync, retry counts, provider errors) is a finding, rewritten
   before approval. The paths every full pass (`flow-verify`) walks
   go under `## Journeys`: `- <id>: <what to do and what to see>`.
   **Terms.** Each concept takes its term from `contracts/glossary.md` or
   `doctrine-local/glossary.md`; one neither holds is invented language to
   drop, or a gap settled here before the spec depends on it, as is one
   thing under two words or one word for two things. A core term is never
   defined twice: a different meaning takes a different word. Test each new
   term against its nearest neighbour with one invented case on the
   boundary between them, then write it in the glossary that owns it, in
   this format only:

   ```
   **term**: one or two sentences giving its one meaning.
   Not: rejected synonym, rejected synonym.
   ```

   It says what the thing is, not what it does, with no implementation
   detail; a general programming term does not belong. Two kinds wait for
   the director, as a `human` bead with a recommended term: redefining a
   core term, which amends a contract, and a term that becomes a capability
   name, a scope or an app identifier, which is permanent once published.
   Every other term is the agent's to pick. Replace each rejected synonym in
   the engagement page and the open beads, rewriting each bead whole; search
   the tree for it and list the hits under Decided, a rename across code
   being one child `flow-slice` cuts first.
6. The spec has a required section, `## Standing decisions`, with these five
   fields and no other:
   - **Tolerances**: each budget or threshold, and the deviation the agent
     absorbs and logs without asking.
   - **Local and test**: what those environments may relax.
   - **Ship floor**: the severity that blocks shipping. Everything below it
     is fixed in place or parked. A security or data defect and a broken
     journey are always above it.
   - **Unknowns**: each one with the default the agent takes.
   - **Ask list**: the acts in this outcome that wait for the director,
     drawn from `contracts/workflow.md` "Hard rules". Nothing else waits.

   A field with nothing to say reads "none"; a missing field is an
   unfinished spec.
7. Reconcile, never add beside: one spec per outcome, rewritten in place
   without erasing a recorded commitment. A change to an approved spec that
   a revert undoes is written in and logged as a decided comment; a scope
   cut or an ask-list change is a comment on the epic
   (`bd comment <epic> --stdin`) until the director approves it. Open beads
   cut from a changed spec are rewritten whole.
8. Keep it committable: no secret, credential or client content. A spec that
   names an ask-list act is not the word for it: the word is given in
   conversation, for that work.
9. Read it back (`bd show <epic>`): each item in steps 5 and 6 is answered.
   A subagent then reads it fresh, given only the epic's design (or the
   `spec-id` document) and the tree, never the conversation. It paraphrases
   what the spec proposes and how the existing system works as the spec
   describes it; a paraphrase that misses the intent is a finding. It then
   ranks each place a builder would have to guess and a wrong guess would
   matter, skipping wording and what the spec leaves to the builder;
   "nothing important left" is a valid result. Settle each gap in the spec, then point the director at it
   and record their word on the written spec:
   `bd comment <epic> "director: approved"`. The director selects the
   outcome with the `focus` label; a session never adds or moves it unasked.
10. **Hand off** as the session brief's handoff says, the approval first
    under `Needs you`.

## Next

With approval recorded, go to `flow-slice`. From here on only the ask list
waits for the director. A prototype still shows its result, a new app still
stops at its permanent boundary, and a pass still waits for the sign-in.
