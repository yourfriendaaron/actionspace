---
name: flow-prototype
description: "Second stage of the flow. Answers one question a spec cannot be written without by building something throwaway: sharpen the question, build the least that answers it with fake data, show it, then record only the decision and its reason on the outcome epic. The prototype never merges into the line. Run it when a layout, state model or feasibility doubt blocks the spec. Skipped when the answer is known or cheaper to learn by building the slice."
---

# flow-prototype

The output is one decision, never the code.

## Skip when

The answer is known, the director has decided, or building the real slice
would answer it as cheaply: go to `flow-shape`.

## Steps

1. Write the question as one sentence, with its possible answers and what
   each would change in the spec. No change either way: no prototype.
2. Pick the form, cheapest first: a text sketch of what the user would see,
   when a few lines answer it; several clearly different variants of one
   screen for a layout; one runnable page or script walking the hard cases for logic or a
   state model; the smallest real call for feasibility.
3. Build on a never-landed branch `prototype-<topic>`. Fake data only: no
   production record, credential or client content. A call that is on the
   ask list (`contracts/workflow.md` "Hard rules") waits for the director's
   word.
4. No tests, error handling or abstraction. It starts with one command.
   What it shows is named by the glossary's terms (`contracts/glossary.md`,
   `doctrine-local/glossary.md`): the director's answer carries its words
   into the spec.
5. Show the director the result, get the answer, and stop whatever was
   started. A prototype always shows its result: that is what it is for.
6. Record on the outcome epic, or the engagement page's epic when no spec
   exists yet, and nowhere else:

   ```sh
   bd note <epic> "prototype: <question> -> <decision>, because <reason>. Open: <undecided>. Branch: prototype-<topic>"
   ```

   An approved look also gets one screenshot per screen, committed on the
   branch and noted on the same epic, which `flow-shape` cites and
   `flow-review` compares changed screens against:
   `bd note <epic> "prototype screens: <screen> = prototype-<topic>:<path>"`.

   The note may quote one state table, schema or type shape that states the
   decision more precisely than prose, marked as from the prototype.

7. Nothing is copied from the branch into the line.
8. **Hand off** with two lists and a count. `Decided`: the decision and its
   reason. `Needs you`: three at most, what the director has not yet chosen,
   each opening with what it changes in the spec. `opened: n`.

## Next

`flow-shape`, which cites the decision and carries what stayed open as an
unknown with its default.
