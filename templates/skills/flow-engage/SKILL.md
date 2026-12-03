---
name: flow-engage
description: "First stage of the flow, for a new client or line of work. Turns the first conversation into one page in a new engagement epic's design: whether there is something to build, who it is for, success in their words, the data and systems touched, hard constraints, what is out and the riskiest unknown. Run it when the work has no engagement page yet. Skipped inside an existing engagement."
---

# flow-engage

One page saying whether there is something to build and what counts as
success. This stage and `flow-shape` are where the director is asked
questions; later stages decide and report.

## Skip when

- The engagement already has its page: go to `flow-shape`, or `flow-build`
  when the change is small and clear.
- A named standalone task: go to `flow-build`.

## Steps

1. `bd search "<client or outcome keywords>"`, closed beads included. An
   existing page is amended, never joined by a second.
2. Take the answers from the conversation, the tree, beads and existing
   docs. Ask the director only for what is missing, one question at a time,
   each with what it changes. Under "What they do today", ask for what the
   client already does, pays or has built around the problem, not what
   they say they want. A client directive with no alternative weighed gets
   one challenge naming the alternative, then stands. When the domain is
   unfamiliar to the director, offer once to map its decisions with a
   default each instead of asking questions they cannot judge. On the page,
   what the agent proposed is marked as its proposal, never as the client's
   words.
3. Write the page through stdin, never through a file left on disk:

   ```sh
   bd create "<outcome>" --type epic --description "<who and why now>" \
     --acceptance "<success, in their words>" --design-file - <<'EOF'
   ## Verdict
   Build, do not build, or prototype first, and why.
   ## Who it is for
   ## What they do today
   ## Data and systems touched, and who owns each
   ## Hard constraints
   ## Needs from the client
   ## Out
   ## Riskiest unknown
   ## Where the work lives
   ## Next stage
   EOF
   ```

   One to three lines per heading; an unknown is written as unknown.
   Success stays in their words. Everywhere else, look a concept up in
   `contracts/glossary.md` and `doctrine-local/glossary.md` before naming it
   and use that term; one neither holds is a new term `flow-shape` settles,
   and a term used against its glossary meaning is named at once.
4. The local environment is decided in this conversation, because the system
   is built from its first commit to boot locally against its tenant. Ask
   what is missing and record it under the page's own headings. Under "Data
   and systems touched, and who owns each":
   - which tenant local connects to, the client's own or a test tenant, and
     who owns its console;
   - whether the client gives a dedicated test account;
   - who creates the developer credentials and the loopback callbacks;
   - the account owner: who owns each account and bill once it is handed
     over.

   Under "Hard constraints":
   - which people, by role, and which accounts sign in locally, and any
     further safeguard the client wants;
   - which outward acts local may make;
   - the build budget and the run budget after handover, in hours and
     money;
   - the upkeep owner: who updates and deploys after handover, or nobody;
   - what is removed at handover (`ADOPTION.md` "Per engagement: the
     director, isolation, and handover").

   A client that does not allow a tenant-connected environment records a
   seeded stand-in as its answer.

   "Needs from the client" lists what only the client can provide (a tenant
   admin, a billing owner, DNS, vendor accounts). Each is opened now as a
   `human` bead under the page's epic, so go-live never waits on one
   nobody listed:
   `bd create "<what the client provides>" -l human --parent <epic> --no-inherit-labels -d "<what waits on it>"`.
5. "Where the work lives" is the `new-app` skill's decision.
6. Roles, never names or contact details; no commercial terms, secrets or
   client content.
7. The page never grows. A change replaces a section; a later spec is its
   own outcome epic, never appended here.
8. The page's epic is the engagement's top epic: it takes no `focus` and
   closes on the director's word when the engagement ends. Under it from
   day one go a Handover epic, whose children are the items of
   `ADOPTION.md` "Handover packet", and a "Next engagement" epic, deferred
   and marked do-not-build, for what is out of scope; each outcome epic
   sits beside them:

   ```sh
   bd create "Handover" --type epic --parent <epic> --no-inherit-labels
   bd create "Next engagement: do not build" --type epic --parent <epic> --no-inherit-labels
   bd defer <next-engagement-epic> --reason "do not build in this engagement"
   ```

   Point the director at `bd show <epic>`.
9. **Hand off** with two lists and a count. `Decided`: one line each.
   `Needs you`: three at most, the questions this page still needs answered,
   each opening with what it changes. `opened: n`: the beads this stage
   created.

## Next

"Do not build" ends the flow. Otherwise an unknown only a trial can settle
goes to `flow-prototype`, anything else, new terms included, to
`flow-shape`.
