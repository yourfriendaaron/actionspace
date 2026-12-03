# Philosophy

> Read once. This is the argument the contracts rest on, not a rule file.
> Rules live in `contracts/`.

## The economics inverted

For decades the answer to "build or buy?" was *buy*, because bespoke software
cost a team-year and generic software spread that cost across thousands of
customers. Authoring cost has since fallen by more than an order of magnitude,
fastest for the software internal operations need: CRUD over a known domain,
with reports, integrations and a workflow or two.

When the dominant cost collapses, the next constraints decide:

- **Fit.** A generic CRM is someone else's schema, and you pay a translation
  tax into their nouns every year. That tax was worth paying against a
  team-year, not against a week.
- **Agent legibility.** Software is now operated by language models as well as
  people. A system whose API came first, with the UI as one consumer among
  several, can be operated safely by an agent. A system whose API was
  reverse-engineered from its UI can be made to work, but never well.

So keep buying accounting, payroll and email. For anything close to how your
company actually operates, build, and build an API with agents as first-class
callers.

## The correct order

**Contracts, then architecture, then schema, then API, then surfaces.**

Going the other way costs: `ADOPTION.md` "The three inversions that cost the
most". Writing the contracts first takes about a week, which is why
`ADOPTION.md` puts them on day zero.

## AI is the routine author and reader

Nearly every downstream rule follows from this. The director reads this
argument once, at adoption, and the agent's reports after that; the code and
its diffs are written for agents, and no person routinely reads a diff: the
required gate is the control (`WF-10`).

Conventions built for human readers (clever abstraction, DRY as a terminal
value, brevity for its own sake) are neutral at best. An agent needs:

- **One canonical way to do each thing.** Given two valid patterns, an agent
  picks one at random and justifies it, and drift compounds.
- **Explicitness over inference.** Annotated exports, runtime-validated
  boundaries, names that say what they are.
- **Locality.** A change should be visible without four file jumps; an agent
  reads cold every time.
- **Orientation at the top of every file**, and **comments that explain why**:
  the threat a check guards, why the obvious simplification is wrong.
- **Explicit do-not-delete markers** on anything that looks deletable and is
  not (`ARCH-14`).

When a structure would be prettier to a human and harder for an agent, the
agent wins.

## Right-size for the company, never for scale

An internal app serves tens of users, perhaps hundreds. So: one Postgres per
app, synchronous request/response, no read replicas, CQRS, event sourcing,
service mesh or message bus.

What makes this safe is that **every deferral is named and has a reverse
trigger**: an observable condition that flips it. "We might need it" is not a
trigger. Once a trigger fires, the shortcut is a defect to fix now
(`contracts/guides/architecture.md`).

## Security calibrated to a stated threat model

Rules with no threat model attached are cargo cult. The threat model is
written first, in one place
(`contracts/guides/security.md` "Threat model: write yours first"), and every
rule cites it. A rule for a threat you have not accepted is tagged `deferred`,
with its activation condition stated; code that does not meet it is not in
violation. The threat model is amended **before** the code that depends on the
change.

Two threats have no escape hatch:

- **Everything ingested from outside is a prompt-injection payload.** The
  defense sits where that text enters an agent's context (labeled,
  structurally separated, the tool description warning the agent), not at
  ingest, where stripping is lossy and bypassable (`SEC-08`).
- **The author is inside the threat model.** The agent's environment is
  production infrastructure: what it can read, where its traffic can go, what
  it may install, whether repository text is trusted input, and who may edit
  the instruction files it loads every session. An injection that edits
  `AGENTS.md`, a skill or a hook persists into every later session.
  `contracts/guides/agent-environment.md` carries the controls.

## Agent-native is a structural property

What matters is whether the agent surface is *derived from* the declarations
that produce every other surface, or *parallel to* them. Parallel surfaces
drift: a field one surface cannot write, authorization enforced in one and not
the other, audit on one path. Policy can fight that forever; architecture
removes it.

Derived surfaces have nothing to drift from. One declaration of an operation
(input and output schemas, required scope, side effects, audit action)
produces the REST route, the MCP tool, the job and CLI entry points, the
authorization gate and the audit envelope. That declaration is the
**capability** (`contracts/capability.md`; `STACK.md` for how it is built).

## The two-role operating model

**The director** is the human, and their time is the scarcest resource. It is
spent on decisions only they can make, verification only they can perform,
and yes or no.

**The agent** has effectively unbounded time. It never shrinks a task to be
considerate, defers work to save effort, or leaves a system half-migrated.
"That would be churn" and "let's handle it on the next touch" are reasoning
borrowed from advising a busy human, and wrong here. Do the complete work and
record what was decided; only the ask list waits.

What makes this safe is that the list of things held back for a human is
short and written down once (`WF-08`).

**A client engagement has three parties.** When the platform is built for
someone else, *director* names a role that sits with either the client's owner
or the consultancy until a named handover date. Who holds it is written down at
kickoff, and at handover everything the consultancy held is rotated or
transferred (`ADOPTION.md` "Per engagement").

## The system shrinks

With an agent authoring, adding is nearly free and accretion is fast.
Deletion keeps the system legible to the next agent. Schedule it quarterly:
routes with no traffic, columns with no readers, capabilities with no callers.
A company OS that only grows becomes the thing it replaced.

## Conformance, not copy

Doctrine that exists only as prose propagates by copy, and a copy cannot learn
that its source moved. Two rules follow:

- **A normative artifact acquires a consumer in the change that declares it
  normative.** If the set says an error shape is mandatory, the same change
  lands the schema and the test that fails when the shape is wrong.
- **Every rule names its enforcement point**: a type, a lint rule, a schema, a
  test, a hook or a CI check. Review is not on the list, because nobody
  routinely reads the code. A rule with no mechanical point sits on the bottom
  rung of `contracts/guides/enforcement.md` "How strong is a control" and says
  so, rather than presenting itself as a guarantee.

Adoption is therefore a translation with a conformance test. The parts that
must not differ arrive as packages that run in the adopter's own gate; the
parts that must differ are written by the adopter's director and carry no
check, which the set says plainly.

## Documents for judgment, code for guarantees

**What differs between companies is documents**: the threat model, the
vendors, the domain nouns, the first scopes, which app is first, who the
director is. These are judgments, and prose holds the reasoning and the
alternatives that lost.

**What must not differ is code**: the pipeline order, the token verifier, the
shapes of an error, an audit entry, an authorization denial and a claim set,
the generated agent surface, and the checks that prove them. Written as prose,
each would be re-derived slightly differently in every adopting repository.

So the guarantees ship as tested code and the doctrine as documents, built
from one repository and published as packages at one version. An adopter pins
that version and gets prose, runtime and checks that agree with each other
(`contracts/README.md` "Headers and versioning"), and keeps what differs in
its own documents beside them. The cost is a toolchain, a lockfile and a gate;
§"Conformance, not copy" says why it is worth paying.
