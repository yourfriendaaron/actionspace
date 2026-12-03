# Getting changed tools to people already connected

Question: an app's tools change often, and Claude keeps serving each
connected person an old copy of the tool list. How do we get the change
to every person with no click from them? Reader notes:
`notes-clients.md`, `notes-servers.md`, `notes-spec.md`,
`notes-evidence.md`. Grades: A controlled or large n, B one team or small
n, C anecdote, V vendor guidance or production code.

## What the hosts do

1. **claude.ai keeps its own copy of a connector's tool list, and no
   server action replaces it.** These have all been tried with no effect:
   `notifications/tools/list_changed`, `ttlMs: 0` with
   `cacheScope: "private"` on a 2026-07-28 server (TS SDK 2.3.1), and a new
   `serverInfo.version`. "Refresh tools list", Disconnect/Connect and
   remove-and-re-add can all be no-ops for hours: the toast still says
   refreshed while the server log shows `tools/list` returning the new list
   (claude-ai-mcp #1044, read in full; B, server logs from four teams).
2. **The copy does turn over on its own, on no schedule a server can
   predict.** Observed: about 20 minutes, 3 to 15 hours, and up to about
   24 hours (#1044, #45). Anthropic staff said the cache is 1 hour (#45,
   2026-02-10, V). There has been no staff statement since 2026-05-06, and
   the "Clear cache" button promised in #45 has not appeared (C).
3. **What the copy is keyed by is unresolved.** In several reports a
   never-seen URL string (`/mcp?v=2`) gave a fresh list at once. In one
   report a URL change did nothing and renaming every tool did (#1044,
   2026-11-06). Every route would also make each person re-add the
   connector, so it is no fix either way (C).
4. **Claude Code on a claude.ai connector shares that copy.** The same
   server added directly in `.mcp.json` refreshed (claude-code #108596, B,
   via reader notes).
5. **claude.ai hides custom-connector tools behind its tool search.** The
   model sees bare names (`mcp__<DisplayName>__<tool>`) until it searches,
   and `_meta["anthropic/alwaysLoad"]` is ignored there. In 298 chats, a
   descriptive connector display name raised the share of chats that
   reached the connector from 31% to 66% (#1105, read in full; B).
6. **The other hosts behave the same way.** ChatGPT freezes an approved
   app's list; Enterprise admins press Refresh (V, OpenAI staff). Cursor
   caches on purpose and calls it a known bug with no date (V, Cursor
   staff, read in full).

**Inference:** a catalog that never changes is the only thing a server
controls that reaches every connected person, in every host, today.

## What production servers do

| Server | Design | Source |
|---|---|---|
| Fingerprint | Every tool stays listed. Three fixed tools are added: `list_tools` (read-only), `call_tool` (read-only; refuses any tool that changes state) and `call_write_tool` (`destructiveHint: true`). The code comment gives the reason: "Some clients bind a conversation's tool catalog when the conversation starts and never refresh it ... list_tools and call_tool never change, so they stay in every catalog." | `tools_dispatch.go`, read in full (V) |
| Atlassian Rovo MCP v2 | A few tools marked Primary stay listed. The rest sit behind `discover` and run through `executeRead`, `executeWrite` or `executeDestructive`, split by risk "to apply agent-level confirmation". Stated reason: "new tools become available without the client needing to reconnect". | Atlassian support page, read in full (V) |
| Zapier agentic mode | `execute_zapier_read_action` and `execute_zapier_write_action`. | Zapier docs, highlights only (V) |
| Twenty CRM | A single `execute_tool` was marked destructive, which put a prompt on every call. The merged fix (PR #24995) set `destructiveHint: false`; it did not split the tool. | PR, read in full (B) |
| GitHub MCP | Shipped dynamic toolsets that relied on `list_changed`, then removed them on 2026-05-20. A user wrote "agents constantly cannot discover tools". The maintainer's reason was different: progressive discovery is moving to the host and model API (tool search, code mode), and "server-specific progressive discovery of MCP tools feels increasingly outdated". That is counter-evidence to any server-side discovery layer. | #275, read in full (B) |
| Sentry MCP | Moved most tools behind `search_sentry_tools` and `execute_sentry_tool` in June 2026, then listed every tool directly again on 2026-11-03, because Claude Code, Codex and Cursor defer MCP schemas behind their own tool search, and the gateway "hides tools from the harness" (`create_project` could not be found). The day after, its own count was 8,900 rejected calls in 21 hours to the two removed names. | getsentry/toolkit #1868, PR description read in full (B); #1952 count via a third-party write-up (C) |
| Context4 | `search_tools` plus `execute_read`, `execute_write` and `execute_destructive`; a tool of the wrong class is refused with the executor it needs. | Product docs (V) |

The MCP client best-practices page describes the same three layers as the
host's job (catalog, inspect, execute) (V). Spec work on tool manifests
and tool search (SEP-2636, SEP-2564, SEP-1821) was closed. The roadmap
lists progressive discovery and ETag caching with no dates (V). Nothing
coming would fix this on a known date.

Sentry's failure does not apply to this plan: it hid tools behind the
gateway, and this plan keeps every tool listed natively, so a host's own
tool search still finds each one. Its other lesson does apply: names
clients have cached keep being called after they are gone, so a dispatcher
name, once shipped, is kept for good. **Inference.**

The cache itself still holds on 2026-11-25: anthropics/claude-ai-mcp #45 is
open (staff: "we cache the list for 1h"; observed 15 to 24 hours, and a new
release reaching new chats up to an hour late on 2026-11-02), and Claude
Code's claude.ai-hosted connectors never re-fetch after `list_changed`
(anthropics/claude-code #108596, open, 2026-11-20). (B)

## What it costs, and how it failed elsewhere

- **The model has to know to look.** If a new tool exists only behind
  `find_tools`, the model reaches it only when it chooses to search. In
  claude.ai the model first sees bare tool names only (finding 5), so the
  name `<app>_find_tools` and the connector's display name are the whole
  signal; no description is read before that search. A dev.to reply names
  the same failure: with plausible core tools visible, "the model can settle
  for a close-enough core tool and never search" (C). This is the open
  question, and only a trial answers it (see "Outside check").
- **Host approval becomes per tier, not per tool.** Cursor staff agreed
  that a `call_tool` wrapper "bypasses the harness checks for tool
  confirmation" (V). With a tier split, an "Always allow" on the write
  dispatcher covers every future write tool, including ones the person
  has never seen. It also overrides a per-tool "Needs approval" the person
  set on an existing write tool, because the model can reach that tool
  through the dispatcher too. **Inference:** the server cannot tell which
  tools a host already lists, so it cannot refuse those. A split keeps the hints honest, and Fingerprint's code
  says why: one proxy "could not be honestly annotated for either" (V).
- **More round trips.** Vendor benchmarks report several times as many
  tool calls and longer wall time for meta-tool designs (B, via reader
  notes; figures not checked against the originals, so none quoted here).
- **Argument mistakes cost retries.** A dispatcher's `arguments` is one
  open object, so the host checks nothing inside it. The pipeline
  validates instead (MCP-08), and a bad call costs one more round trip
  (B, via reader notes).
- **Permissions reset on change.** A tool-list change reset every tool's
  "Always allow" in claude.ai (#1044, C). A fixed catalog avoids that.

## What changes, and what each fix covers

| Change to a tool | Today, for a person holding the old copy | With a fixed catalog beside the native tools |
|---|---|---|
| Added | Invisible until the copy turns over (20 minutes to about 24 hours). | Reachable as soon as the model calls `find_tools`. |
| Optional input or description changed | Nothing fails, so nothing tells the model. It keeps using the old shape and never learns the new option (#1044, release A). | **Not delivered.** No refusal fires, so the model has no reason to look. Arrives at turnover. |
| Input narrowed or made required | The model sends old arguments, and the pipeline answers `invalid_input` with `isError`. | The same, but the refusal can point the model to `find_tools` for the current schema, and the retry goes through the dispatcher. |
| Output field added | **Breaks in the TS SDK client.** AS projects every output object with `additionalProperties: false` (`z.toJSONSchema` with `io: "output"`, checked locally). The pinned SDK 1.32.2 client, holding the old schema, rejected a result with one added field: `-32602 Structured content does not match the tool's output schema: data must NOT have additional properties` (measured, throwaway script). Spec issue #3554 reports Claude Code and ChatGPT rejecting results after removed required fields. claude.ai: unknown. | The dispatcher returns no fixed output schema, so nothing breaks there. The native tool still breaks until the schema is opened up (below). |
| Removed or renamed | `-32601 not_found` (MCP-22). MCP-02 already treats a rename as breaking. | The same, and the refusal points to `find_tools`. |

## Options

| Option | Delivers with no click | Cost |
|---|---|---|
| Cheapest layer: change tools only by adding, give each connector a descriptive display name, and wait for turnover | No: 20 minutes to about 24 hours, unpredictable | Nothing to build. A new output field still breaks every result (see the table above). |
| Fixed catalog beside the native tools (Fingerprint's design) | Additions only, for the tiers it serves, and only if the model chooses to look: reached on claude.ai in one trial, rate unmeasured | One extra call the first time. Host approval is per tier for the tools it serves. One doctrine amendment. |
| Fixed catalog only, with nothing listed natively (Muster, Stainless dynamic mode) | Yes | Gives up per-tool annotations and approvals for everything, and adds the discovery miss on every task. Rejected. |
| Server push (`list_changed`) or `ttlMs` | No: claude.ai ignores both | `ttlMs` needs TS SDK 2.x (1.32.x speaks only up to 2025-11-25). Worth doing at the SDK upgrade, not for this. |

## Plan

Recommended, opt-in per app (`mcp: { liveCatalog: true }`), with today's
behaviour as the default:

1. **Keep every tool listed natively, as today.** Each keeps its own
   annotations and per-tool approval.
2. **Add fixed tools that never change, built through the one pipeline:**
   - `<app>_find_tools` returns the caller's current catalog, filtered by
     MCP-07: name, title, schemas, tier, and which dispatcher runs each
     tool. The model reaches it from its name alone in claude.ai (finding
     5), so the name and the connector's display name carry the signal;
     its description only matters once loaded.
   - `<app>_run_read` runs a `read` capability by name, external reads
     included.
   - `<app>_run_write` runs a `write` capability. It refuses one that is
     `destructive`, `invokes_destructive` or an `external` write.

   Fixed MCP-03 annotations, each the worst case of what the tool reaches:

   | Tool | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
   |---|---|---|---|---|
   | `find_tools` | true | false | true | false |
   | `run_read` | true | false | false | true |
   | `run_write` | false | false | false | false |


   Each dispatcher refuses a capability outside its tier. Authorization,
   validation and audit name the inner capability (MCP-08, CAP-07,
   AUD-06c), and the dispatcher serves no output schema.
3. **Destructive and outward tools stay native-only.** A new one reaches
   people when the copy turns over. The threat model's confirmation before
   an irreversible or outward act stays per tool. A `run_destructive` tier
   (Atlassian's design) is the alternative, at the cost that one "Always
   allow" covers every future destructive tool.
4. **Capabilities with host-file parameters (MCP-33) stay native-only.**
   Their `_meta` cannot ride a generic tool.
5. **Make refusals point to the fix.** An `invalid_input` or
   unknown-tool refusal on an app with the catalog on names `find_tools`.
   With the catalog off, its detail says to refresh the connector.
6. **Open up projected output schemas** (landed as as-0au9). Drop `additionalProperties: false`
   from output schemas, on every app, so that adding an output field never
   breaks a host holding the old copy. **Inference:** this is a defect fix
   (SCOPE-01 1a). `API-15` documents an added field as non-breaking, and
   `CAP-06` keeps output objects open (`z.object()`, which strips), yet
   the schema the projection publishes is closed.
7. **Doctrine.** One amendment to `contracts/mcp.md`: a `[advice]` rule for
   the catalog and its tiers, and the output-schema rule. MCP-25 holds:
   `find_tools` is offered wherever the tools it names are.

## SCOPE-01 verdict

- **1a:** item 6 is a defect. The rest is a change.
- **1b:** a candidate. Every adopter on Claude, ChatGPT or Cursor hits
  this gap using the core as documented.
- **1c:** neutral. No vendor is named in the mechanism.
- **1d:** opt-in per app. Today's behaviour stays the default.
- **1e:** a mechanism in `packages/capability` that extends `mountMcp`,
  plus an `[advice]` entry. No binding rule.

## Outside check, and the spike that comes first

The likeliest failure is that the model never calls `find_tools`, so the
new tool stays out of reach even though the server serves it. This runs
before the build and before the tier question, because a failed spike
makes the tier question moot:

- Throwaway server with the fixed catalog, behind one public HTTPS
  endpoint, added as a custom connector on a claude.ai
  account.
- Control arm: a tool listed natively, asked for by its job in 20 fresh
  chats that name neither the tool nor the dispatcher. Count chats where
  it runs.
- Test arm: once the connector holds its copy, add a capability served
  only through the dispatcher, then run the same 20 prompts for its job.
  Count chats where it runs.
- Record what the approval prompt shows for a dispatched write: the
  inner tool name and arguments, or only `run_write`.
- Pass: the test arm reaches the tool about as often as the control. A
  wide gap means iterating on names before building, or stopping.

The output-schema fix (item 6) needs no spike: `mountMcp` publishes output
schemas open (MCP-05), and `mcp-real-transport.test.ts` proves a client
holding the earlier list accepts an added field.

### Spike result: claude.ai reaches a dispatched tool

One trial of each arm's shape passed on a Cloudflare Worker on `workers.dev` (port 443), with
No sign-in. The Worker is the same Fleet Ops catalog with a hand-written
JSON-RPC handler, and its request log (`wrangler tail`) is the record
(grade B: one account, one trial each):

| Step | What claude.ai sent |
| --- | --- |
| Add | `initialize` (python-httpx), then from `Claude-User`: `server/discover` (protocol `2026-07-28`, answered "method not found"), `initialize`, `notifications/initialized`, `tools/list`. The connector showed Connected |
| "What are the tire readings for van-12?" | `fleet_get_vehicle`, `fleet_find_tools`, then `fleet_run_read` with `fleet_get_tire_readings`, a tool its list never held. The answer used the readings |
| "Book the inspection for van-12 on 2026-12-02" | `fleet_run_write` with `fleet_schedule_inspection`, run in Auto mode with no confirmation. The UI named only "Run a Fleet Ops write tool" |

The earlier failures were the hosts, not the catalog:

- **Quick tunnel:** `initialize`, then nothing. The same stall is open
  upstream for quick tunnels (#1214, #1241, #1328), and tunnel domains are
  being refused outright (#1353: `srv.us`), so `trycloudflare.com` is the
  likeliest cause (**Inference**).
- **Tailscale Funnel on 8443:** no request at all. claude.ai dials port 443
  only (grade V: the Claude help centre's "Network requirements", and a
  maintainer closing #470; grade B: #521 and #1261, where the same server
  connected once moved to 443).

So a spike or local test against claude.ai runs on a hosted 443 host,
never a quick tunnel or a non-443 port. The Worker redeploys in seconds
(`wrangler deploy` from the spike's scratch copy).

The 20-chat arms then ran on the same host, one fresh chat per prompt,
prompts naming neither the tool nor the dispatcher (grade B: one account,
one model, scored from the Worker's request log):

| Arm | Reached the tool | Called `fleet_find_tools` |
| --- | --- | --- |
| Control: `fleet_list_overdue_services`, listed natively | 20 of 20 | 0 |
| Test: `fleet_get_tire_readings`, served only through `fleet_run_read` | 20 of 20 | 20 |

In 14 test chats the model first tried a listed tool (`fleet_get_vehicle`
in 13), found no tire data, then called `fleet_find_tools`; six went
straight to it. The pass criterion holds: the test arm reaches the tool as
often as the control. The cost is one or two extra calls, a few seconds,
the first time.

The write trial shows what the tier choice trades: through `run_write`,
claude.ai's permission prompt sees the runner's annotations, not the
target's, and the user is shown the runner's title alone.

## Call

**Proceed** with the plan: reads and non-destructive writes through the
catalog; destructive, outward and host-file tools native-only, so the
host's prompt still names them. Atlassian, Fingerprint and Context4 run the same catalog; this plan is
stricter, since all three also send destructive tools through a
dispatcher. It keeps every tool listed (Sentry's failure) and splits by
tier (Twenty's prompt on every call). Item 6 is already fixed (as-0au9).
The 20-chat arms measured reads only; the write path rests on one trial,
and whether the expanded write step names the inner tool is unchecked:
that is the first check once a real app has the catalog on.
