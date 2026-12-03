# AGENTS.md

One page. This is the only binding instruction file in this repository.

## What this repo is

The actionspace core: the doctrine set and shared packages (`packages/*`)
that future client systems build on. Client work adopts it by installing the
published packages in its own repository. No app is ever fully built here.

The architecture is the point: a monorepo of independent apps sharing one
doctrine set, fronted by a privileged kernel app. **capability**, **kernel**,
**app** and every other doctrine term has one meaning, in
`contracts/glossary.md`.

`contracts/` is binding doctrine: amending a contract changes how every
future client system is built. The index of what each contract governs is
built by `pnpm run routing`; read the contract it names for the work before
deciding.

@.actionspace/contract-index.md

A rule is binding when it is in the contracts' binding list or an
existing check enforces it; a rule needs no new check to bind. Any other rule is advice for the builder: it is not a review
finding and is never a question for the director.

## The goal

Deliver the job. The product does everything it can with what it can reach
for its user, and an agent does the same for the director. Neither is handed
a check, a click or a question the product or the agent could have resolved,
and neither is left with their goal unmet.

## The limits

The limits are this list. A harm that is on neither line is no reason to
deliver less.

- **The controls the threat model names**
  (`contracts/guides/security.md` "Threat model: write yours first"): the
  user's data is never exposed, lost or corrupted, and nothing acts beyond
  what they authorised. A confirmation before an irreversible or outward act
  is one of them. An agent adds no control that costs a journey and loosens
  none that guards production or real user data.
- **The ask list** (`contracts/workflow.md` "Hard rules"): the acts that
  wait for the director's word. Nothing else waits.

When a limit and the goal seem to conflict, design until both hold: narrow
what is read or kept, not what is delivered. Only then propose a trade.

## The tie-break

Between two options that both deliver, take the smaller: the smaller change
and the existing design.

A recommendation is the option that delivers inside the limits. An option
that leaves the user's job undone is a fallback: it is named as one, with
what the user loses, and is never the recommendation.

## Working rules

- The stages are the nine `flow-` skills the session brief lists; a bare "go"
  starts at `flow-build`.
- **Before opening, claiming or accepting any work request, read
  `SCOPE-01`,** a bead another session filed here included: its first note
  records the placement before anyone is told it is taken on.
- **An agent's own decisions follow the same goal.** Decide what a revert
  undoes, toward the option that delivers, and log it in one line:
  "Decided: X, because Y". Removing, disabling or locking down something the
  spec asks for is never the default: it is a scope cut, and a scope cut is
  the director's call even when a revert would undo it. A rule that
  removes, disables or narrows what adopters get, now or at a later
  version, is a scope cut too: the director reads its text before it lands.
- **Write everything here for the public.** The repository is published
  openly, whatever its visibility today. No tracked file, file name, image,
  commit message, author line, branch, tag, pull request or published package
  holds personal data or machine state: a person's name or email, an employer,
  client or private project, a host, device or private network name, a home
  or scratch path, an account id or a token. Use invented people and companies,
  relative or invented paths, and commit with the GitHub noreply
  address. The account and package scope `yourfriendaaron` is the only
  exception. Machine settings live in `mise.local.toml`,
  and beads sync only to the private archive. Never keep a list of forbidden
  names in a file: the list is the leak.
- **Before adding a check, script or file reader, read `SCOPE-07`.**
- **No narrative history.** No file carries dated notes, "was X, now Y",
  "since <sha>", correction notes, changelogs, sync narratives, or stories of
  retired machinery, except decision records (`docs/adr/`) and beads
  (`.beads/`). Every other file states present-state behaviour and its
  rationale: the constraint, not the story
  ("a GET may not write", not "moved to POST because…").
- **A decision record** exists only when the decision is hard to reverse,
  surprising without context and a real trade-off. A record that fails that
  test is deleted, and records about one decision are merged.
