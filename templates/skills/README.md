# Skill templates

One tree of agent skills: the nine `flow-` stages of the work, in order, two
utilities, and `adopt`, the release bump. The session brief (`../beads/PRIME.md`, printed by `bd prime`)
names each stage, when it runs and the words that fire it; each stage ends
with a handoff (`Decided`, `Needs you`, `opened: n`) and by naming the next.
A skill step is procedure, followed as written: it carries the one sentence
it needs and cites no rule id. `flow-engage` and `flow-shape` ask the
director questions; after a spec is approved only its ask list waits.

| Skill | Covers |
| ----- | ------ |
| [`capability`](./capability/SKILL.md) | Utility `flow-build` points to: one capability, declared so every surface projects it. Linked like the stages. |
| [`new-app`](./new-app/SKILL.md) | Utility `flow-engage` and `flow-build` point to: whether to create an app, then creating it. Linked like the stages. |
| [`adopt`](./adopt/SKILL.md) | Fired by "adopt actionspace", "actionspace updated" or "get us to <version>": one release bump, driven by the upgrade manifests the new package ships. Linked like the stages. |

## Storage and delivery

A harness loads from its own skills directory, never from `templates/skills/`:
keep one skills tree and link every other harness's directory to it. Here
that is `.agents/skills/`, each entry a symlink into `templates/skills/`, with
`.claude/skills` a symlink to it. An adopter links every skill here from
the installed package the same way, so an
upgrade brings the new text, as its tracked `.beads/PRIME.md` links the
installed `templates/beads/PRIME.md`.

## Install

Project scope, committed, so every clone has it:

```bash
t=node_modules/@yourfriendaaron/contracts/templates/skills
for d in "$t"/flow-* "$t"/adopt "$t"/capability "$t"/new-app; do ln -s "../../$d" "<skills-dir>/${d##*/}"; done
```

`<skills-dir>` is your one skills tree (`.agents/skills` or `.claude/skills`),
two levels below the root. Start a new session after changing a skill.

Every skill is portable as written: `contracts/<path>` and `templates/<path>`
name files of the installed package (`ADOPTION.md`), and `<app>` stands for
each app identifier. A note of your own for a skill (a command your
repository runs differently, a local trap) goes in `doctrine-local/`, never
in the linked file.

User scope (`~/.claude/skills/`) is unreviewed, and a personal copy of the
same name wins silently (`OPERATIONS.md`).
