# The app's own agent: rationale

> Tier 2 guide · companion to `contracts/mcp.md` "The app's own agent" · Status: draft
> Governs: building or tuning an app's own agent: its latency budget, prompt
> cache breakpoints, the refs and context index it reads, the tool names it
> reads, its answer format, the staged acts it shows, how it asks the person,
> or the model probe

Why the agent rules say what they say, with the measurements behind them.
The numbers come from one adopter's assistant, a calendar and mail agent on
a current frontier model with about seventy offered tools and an 81,000-token
cached prefix.

## What the measurements showed

A one-step ask ("delete all focus time this week") took six sequential model
calls: about 15 s until the user saw something to confirm and 25 s until the
reply. Two of the six were wasted: one called a tool name that does not
exist, one tried to stage the same removal a second time.

After the changes this guide explains, the same ask took two model calls when
the week was already open on screen (stage, then answer) and three when it
was not (list, stage, answer). On a bench against the real model, with tool
results answered from fixtures, the staged act appeared 2.2 to 3.9 s after
the ask and the whole turn took 3.4 to 5.5 s. Nothing else moved the number
as much: the call count was the latency.

## The budget counts model calls

Each round costs a time to first token of 1.5 to 2.8 s before any tool runs,
so a turn's latency is close to its call count times that. Count model calls
per task first, and treat each call above the minimum the task needs (read,
stage, answer) as a defect with a cause. The causes found were all in what
the model was told: a tool it had to call to learn a rule the description
could have stated, a row missing the version a write needed, an answer format
that kept it calling tools. A faster first call is the second lever, and its
size is the prefix's cache state, below.

## One cache breakpoint per run of change

A cache read lands only where an earlier request wrote a breakpoint. The
prefix had one, after the open page, so a turn from another page read none
of it and rewrote all 81,000 tokens. Ordered by how often each part changes
(the fixed instructions and tool definitions, the user's standing facts, the
open page), with a breakpoint at the end of each, a page change read 69,500
tokens from the cache and wrote 11,500. The first call's median fell from
3.4 s to 2.7 s for that case, and the tokens written per page change fell by
86 percent. The fourth breakpoint, the provider's maximum, closes the context
index below, the part that changes fastest. Lower reasoning effort was
measured and changed nothing on this task.

A cache read needs the same bytes, so a segment that moves on every turn
writes itself again on every turn. A "now" line in the system text would
rewrite the prefix every minute, so the clock rides the opening user
message. Unsorted rows and a running counter do the same, and nothing fails:
only the cache-write count rises. That is why a
test builds the prefix twice from the same input and compares bytes. A 1 h
cache lifetime keeps the prefix warm between a user's asks; the remaining
cold cost is the first ask after an hour away, about 1 s. Writing the prefix
when the agent's panel opens would cut it, and was measured but not built.

## Refs for long external ids

A calendar provider's event id is about 150 base64 characters, close to 100
output tokens each time the model writes one. A staging call naming four
events spent about 850 output tokens, roughly 5 s, on ids alone. Showing the
model a ref (a prefix and ten base32 characters) cut that to a few tokens
per event. The ref is a digest rather than a counter because a counter
numbers ids in the order a turn meets them, so the cached page would render
different bytes on the next turn. Expansion is limited to refs the turn
issued, so a ref the model invents, or one copied from an email, reaches the
capability as an unknown id and is refused there as any id is. An id inside
a link is left whole because the link would break; data that is shortened
must not render ids as `key=value`.

## A context index

An ask about something not on the open page spent a whole lookup round, 2
to 4 s, and once the model skipped the lookup and said wrongly that the
event did not exist. Reading the next 14 days of the user's events at
context assembly, one page under a 1.5 s wait in parallel with the page
read, put each likely target in the prefix: the staged act appeared on the
first model call and assembly took about 0.5 s. Each row carried the ref,
the version stamp a write needs, start, end, all-day, series and the subject
wrapped as external text, never body, location or attendees. A partial
index is worse than none, because a missing row reads as a missing event,
which is why a failed, slow or multi-page read leaves it out. The window,
the row cap and the wait are the app's constants; the same shape fits mail
(recent threads) and a CRM (open deals).

A cloud agent assembles its context from its transcript, read fresh before
each model call (`ARCH-21c`). That read is the cost of keeping text out of
durable state: a payload codec cannot tell which person a payload is about,
while a row carrying its sources can be erased alone and the task keeps
going. A record the agent derived earlier arrives wrapped `learned`
(`SEC-08`).

## Tool names a model reads

The invented name was `read_placeholder`, called right after staging, when
the prompt described checking open acts as `read_pending_*`. A probe run
reproduced the shape with `request_placeholder`, and another called a real
tool the turn was not offered because a description named it. A model treats
every name it reads as callable. Three things close it: name tools in full,
name only what this caller is offered under every scope set the turn runs
with, and describe acts reached elsewhere (a click in the app, a host's tool)
in words. The registry check holds the host projection; the adopter's own
test holds the agent's prompt, because only the app knows its offered set.

A call that still names an unknown tool costs one round: the model reads that
nothing ran and corrects itself. Ending the turn early instead dropped the
second half of a two-part request, so the round stays. Strict tool use at the
provider would remove the round, at the price of fitting every input schema
to the provider's strict subset; it was not needed once the cause below was
fixed. The refusal is logged so a rise in it is seen.

## A prose answer

With a structured output format on the answer, the model, after a tool result
that staged an act, emitted a short tool call (31 output tokens) with empty
input or an invented placeholder name instead of answering, in every probe
run. Rewording the instruction after staging did not change it. With the
format removed, the same asks answered on the next call with no unknown tool
in any run. Fields the app needs from a turn (a title, a label) come from a
finishing tool or from the app's own data; a conversation title can be the
user's first question.

## Timing every call

Without per-call lines the 25 s turn could not be split into calls, tools and
assembly, so the first fix would have been a guess. With them, one production
turn's lines showed six calls, an 81,000-token cache write on the first and
reads on the rest, which named both causes above.

## Showing a staged act at once

Showing the act the moment its staging commits put it in front of the user
within the first call or two instead of after the reply. The user can then
confirm while the turn's later rounds still run, which is safe only if no
later round can change what they are looking at. Two kinds broke that: a
request that later rounds kept adding items to, and a removal that a second
request could have extended. The first is shown only when the turn ends; the
second refuses the extension. A newer staging that supersedes an older one
must make the older one's confirmation fail, never quietly act on the newer.

## Asking the person

A model that cannot tell which record the person means, or needs a value
only they know, guessed or asked in prose before it had a tool for it. With
`ask_choice`, `ask_date`, `ask_fields` and `ask_confirm` offered, the model
probe ended every run in a valid tool call or a prose answer, with this
wording (`INTERACTION_TOOL_DESCRIPTIONS`, `QUESTION_DESCRIPTION`):

- `ask_choice`: "Ask the person to pick among records this turn showed you,
  when you cannot tell which one they mean. Pass the candidates' refs as
  options; the app shows each record's own name and details, so do not
  describe them in the question. Set multiple to true when they may pick
  more than one. The turn ends here and their pick comes back as this tool's
  result."
- `ask_date`: "Ask the person for a date or a date range you cannot work out
  yourself. mode is date or range; earliest and latest (YYYY-MM-DD) bound
  what they can pick. The app shows a date picker. The turn ends here and
  their answer comes back as this tool's result."
- `ask_fields`: "Ask the person for a few values at once (at most 6) that an
  act needs and only they know. Each field has a key, a short label and a
  kind: text, number, date, boolean, or select with options that are refs
  this turn showed. The app shows a small form. The turn ends here and their
  answers come back as this tool's result."
- `ask_confirm`: "Ask the person a yes or no question before you go on. Not
  for a staged act: the app already asks the person to confirm each one.
  The turn ends here and their answer comes back as this tool's result."
- The question: "One short plain-text question, shown above the control. No
  markup, no list of the options."

Three things made the difference. Telling the model the app shows each
record's own name stopped it from restating the options in the question.
Saying the turn ends there stopped it from carrying on as if answered. And
`ask_confirm` saying it is not for a staged act kept it from asking twice.

An app's own ask is the same three parts. An invoice app that asks which
account pays an invoice draws an `InvoiceSummary` card and offers
`ask_pay_from`:

```ts
const InvoiceSummary = defineCatalogComponent({
  name: "InvoiceSummary",
  props: { number: prop.text(40), amount: prop.text(40), document: prop.href() },
});
const catalog = createCatalog({
  id: "invoices:interactions/1",
  components: [...BASE_COMPONENTS, InvoiceSummary],
  hosts: ["files.invoices.example"],
});
const askPayFrom = defineInteraction({
  name: "ask_pay_from",
  title: "Ask which account pays an invoice",
  description: "Ask the person which account pays an invoice the conversation named. Pass the invoice and the accounts as refs.",
  input: z.strictObject({ question: z.string().min(1).max(200), invoice: z.string().max(200), accounts: z.array(z.string().max(200)).min(2).max(5) }),
  refs: (input) => [input.invoice, ...input.accounts],
  compose: (input, kit) => {
    const invoice = kit.record(input.invoice);
    return {
      components: kit.card({
        question: input.question,
        body: [
          { id: "invoice", component: "InvoiceSummary", number: invoice.label, amount: String(invoice["amount"]), document: String(invoice["document"]) },
          { id: "account", component: "Choice", label: "Account", options: input.accounts.map((id) => kit.option(id)), multiple: false, value: kit.bind("account") },
        ],
      }),
      answer: { account: null },
    };
  },
  answer: () => z.strictObject({ account: z.string() }),
  resume: (answer, input) => ({ kind: "pay_from", invoice: input.invoice, account: answer.account }),
});
```

`defineInteractionTools(registry, { store, interactions: [askPayFrom], catalog, labels, ... })`
makes it a capability; `labels` reads the invoice and accounts from the app's
records, so the card's number, amount and link are the app's, and a link off
`files.invoices.example` is refused before it is stored. The client draws
the card with `defineSurfaceRenderer(InvoiceSummary, ...)` in its
`createRendererCatalog`. The answer `option_1` comes back as `{ kind:
"pay_from", invoice: "inv_7", account: "acc_payroll" }`. The route that
takes the answer calls `answerInteraction` with the conversation's id as
`context_id`, so a question asked in another conversation is not found,
the same as another person's. The test
`packages/design-system/test/agent-surface.test.tsx` "an adopter's own card
and interaction" runs this end to end.

### Letting the person adjust a staged act

A staged act the person would rather change a little than deny, a forward's
recipient or a booking's date, shows those fields on its own surface
(`MCP-36`). The capability declares them beside itself, with the same field
kinds an ask takes:

```ts
const editor = defineActEditor({
  acts: [defineEditableAct(bookRoom, { room: actField.select("room_id", "Room"), on: actField.date("on", "Date") }, { identity: ["booking_ref"] })],
});
```

`identity` names the input paths that say which act this is, a forward's
message or a booking's reference: a field on one is refused when the
module loads, so an edit changes how an act is done, never which act it is.

The app shows its staging with `issueStagedActEdit`, passing each act's
capability input and, for a select, the record ids it offers; a field
shows only where its path is in the staged input, and a staged value its
own field would refuse (text past the field's length) is `422
staged_value_unfit`, naming the field. The apply press goes to a
capability of the app's that calls `reviseStagedAct` with the `context_id`
the surface was issued in, so an edit record from another conversation is
`404` as an answer from one is, and a `restage` that
runs the app's own staging again and supersedes the old one; its confirm
path reads the surface's approve with `readStagedActDecision`, and a
confirm that comes with no surface calls `requireEditsApplied`, so neither
runs past an edit the person made but did not apply. A select may be given
the whole directory: the surface offers at most 20 records, the act's own
always among them. The inbox example's
`revise_acts` is one, and `packages/capability/test/act-fields.test.ts`
runs an adopter's capability through it.

### An app's own staged-act card

A card the base `StagedAct` does not draw, a held send with an undo or a
year of history, is the app's (`MCP-37`). Define a component that declares
every `StagedAct` prop and its own, in safe types (`prop.lines` and
`prop.pairs` for long lists and facts, up to the ceilings), and pass
`{ component, props, actions }` as `card` to `issueStagedActEdit` or
`composeStagedAct`. `actions` names the app actions its buttons send
(`prop.action(["undo"])`); `readStagedActDecision` returns one as the
decision, and on a plain surface, which keeps no record, takes the same
list as `actions`. A field the base inputs cannot draw, a list of
addresses, is `actField.custom(path, label, { component, value })`: the
component takes a `value` binding, and `value` is the app's zod schema
for it: the field's value is any JSON that schema takes, a list of
`{ name, address }` objects included, within the ceilings. An edit that
loses a race to another on the same surface is `410 superseded` with the
new surface's id in `extensions.surface_id`, to retry against. Issue a card the person may answer after the turn in a context
per staging, with its own `ttl_seconds`. The fixture in
`packages/capability/test/act-fields.test.ts` "an adopter's own approval
card" builds one.

## Streaming the model's text

The option is `preview: "text"` (`CAP-13`). It pays where the user waits
seconds on prose the model writes, a drafted reply or a summary; a staged
act or a short answer gains nothing, because the user acts on the result.
Thinking and tool traffic stay off the stream: they carry ingested text,
and shown, they become something a user acts on. An ingress that buffers
turns the stream into one late write with nothing failing, so a production
pass checks that the first event arrives well before the last.

## The open page is a hint, and a turn out of rounds answers

The open page rides in the prefix as a hint, never the bound of the ask:
what the page does not hold, the agent fetches with its tools. A turn out
of rounds leaves its state (what it read and staged) and the next turn
resumes from it, never answering "ask again", which hands the user work the
agent could finish. A last round still offered tools called them, they ran
unread, and the turn ended with no reply; sent with none, it answers. With
no now line, the agent asked the user for today's date.

## Batches, throttles and recovery

One staged act holding hundreds of items (a daily event over a year) turned
a confirmation into a minute of provider calls inside one request, which an
ingress timeout or a host's tool timeout can cut. Small batches still act in
the request, so the user sees the result with the click; larger ones commit,
answer and drain on the scheduler with each item's progress on screen. A run
that started items past its budget overran the tick step and let item holds
lapse mid-run, so the budget and the hold are constants a timing test relates.

A provider throttle on one item was being recorded as a final failure, which
left an event the user confirmed in place with nothing retrying it. The
recovery sweep, due 30 s after the confirmation, also started taking items
of a large batch that its own delivery had not reached, adding requests to a
mailbox already at its concurrency limit.

## The model probe

The tool-name and answer-format causes were inferences until the real model
ran: twice a build reported the probe as written but not run, because no
model key was reachable from the build. One capped command that reads the key
for one child process made the probe something a builder runs, and eight runs
inside a cap of ten settled both causes. The probe and eval runner
(`WF-27`) answer tools from fixtures that validate input against the
capability's schema and refuse as production does; a fixture answering a
malformed call as success gave the model a reason to retry and hid real
behaviour.
