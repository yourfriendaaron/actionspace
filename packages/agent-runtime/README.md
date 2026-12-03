# @yourfriendaaron/agent-runtime

Cloud agents do work that takes days or weeks: watch a grant until it
closes, chase a supplier every Monday. This package is what lets that work
survive crashes and deploys while holding no compute between steps. An app
installs it and runs a small worker process beside its serverless surfaces;
everything an agent does still goes through the app's own capabilities,
permission-checked and audited like any other call.

It is for app builders on the actionspace core who add a cloud agent to
their app.

## What it gives you

- **Triggers that are never lost.** A record change, a schedule's fire or a
  mention is written to the app database first, once per source
  (`recordChangeTrigger`, `scheduleTrigger`, `defineMentionTrigger`). A
  scheduled drain (`drainTriggers`) starts or resumes one agent task per
  trigger. If the engine is down, triggers wait and start on the next run.
- **Timers on a record's own time.** A definition's `timers` name a field
  holding an instant, such as an offer's expiry. Where the app records a
  changed record, `armTimers` arms the agent's timer from it, moves it when
  the time moves and disarms it when the record goes. Given the timer store,
  the drain fires each timer once, at its time, as a `timer` trigger.
- **Durable agent tasks.** Each agent task is a Temporal workflow
  (`./workflows`). It can wait 14 days on a timer, survive a killed worker
  and pick up after a deploy at its last completed step.
- **Acts that happen once.** Every tool call gets a fresh token from the
  kernel for that act and calls the capability through the pipeline, keyed
  by a business operation id, so a retry never repeats the effect.
- **A harness you can swap.** The native harness (`createNativeHarness`)
  offers the model only the capabilities the agent's envelope allows, by
  their tool names; it reserves each model call against the kernel's spend
  ledger. Any loop that implements `Harness` plugs in instead. Its request
  to the model binding carries no clock, so the binding writes the clock
  line (capability's `nowLine`) into each turn's opening user message
  (`MCP-29`).
- **People stay in charge.** Round and time limits, backoff on a failing
  model provider, then a handoff to the person who asked. A stop signal ends
  the task; a take-over revokes the agent's authority and records a handoff.
- **Traces.** Every task, model call and tool call writes an OpenTelemetry
  span with the GenAI attribute names (`spans.ts` is the one place they
  live).

## Running it

```ts
import { NativeConnection } from "@temporalio/worker";
import { createAgentTaskActivities, createAgentWorker } from "@yourfriendaaron/agent-runtime";

const activities = createAgentTaskActivities({ registry, invoke, verifier, authority, store, harness, logger });
const worker = await createAgentWorker({ connection: await NativeConnection.connect({ address }), activities });
await worker.run();
```

An agent that acts over a set, such as closing every overdue invoice a list
read returned, names each such act with its list capability in `set_acts`,
with `set_key`, a secret of at least 32 bytes from the app's secret store:
`createAgentTaskActivities({ ..., set_acts: { close_invoice: "list_invoices" }, set_key })`.
Both capabilities must be on the agent act surface, distinct, and the list
capability's output a list (`listOutput`, `searchOutput` or
`continuationOutput`); the activities refuse anything else, and a missing
or short key, when they are built. The act is refused `incomplete_read`,
and the model reads on, unless the task's latest read of that list ran
from its first page, page after page, to the end, and no other set of it
the task read is unfinished; a wait forgets every set (`MCP-32`). The
workflow history holds each source read's place as digests keyed with
`set_key`, never the list's input (`ARCH-21c`). Hand the same `set_acts`
and `set_key` to the fault-injection runner on the composition, so its
partial-read row drives the act as the app wires it, `{}` where the app has
none, and the same `set_acts` to `runEvalSet`, so an eval refuses what
production refuses.

Rolling out the 7.0 guard: replace every workflow worker and every activity
worker together, before any new agent task runs an act. The workflow
follows the sets and the act activity holds the act to them, so a worker of
either kind from before 7.0 runs the weaker guard, which takes only a
source's latest read as the whole set, and a task that lands on it can
stage from a partial set. A read's place in another release's shape counts
as no set: the act is refused until the list is read again. Rolling back
below 7.0 is unsupported.

`agentWorkerOptions` keeps workflows cached and sets a short sticky
schedule-to-start timeout (`AGENT_WORKER_STICKY_TIMEOUT`), so a task on a
dead worker moves to a live one within seconds. The PostgreSQL stores are
runtime-pg's `createPgAgentTaskStore`, `createPgAgentTriggerStore` and
`createPgAgentTimerStore`, over the tables `renderAgentTasksMigration`
creates. An app whose committed agent-tasks migration predates timers
commits `renderAgentTriggersTimerMigration`'s upgrade as its next one.

An agent task's live view is `defineReadAgentTask` (`read_agent_task`, under
`<app>:agent_tasks.read`), read through runtime-pg's `createPgAgentTaskView`
and admitted by `createPgAgentTaskRelations`: its requester sees each step's
line, and the agent's sponsor and maintainer the outline. Those two are on
the task's row from its start: spread `agentPeopleOf(envelope)` into the task
spec the trigger route builds. An app whose committed agent-tasks migration
predates them commits `renderAgentTasksViewersMigration`'s upgrade.
Locally, dev-stack's
`temporalDevServerCommand` starts the engine.

## Changing the workflow

`test/histories/` holds recorded agent-task histories, and the replay test
runs them against the workflow code on every check. A change that would
break a task already in flight fails there. Put the change behind
`patched()` (see `test/fixtures/workflows-next-patched.ts`); re-record the
histories (`node --import ./test/support/ts-loader.mjs
./test/support/record-histories.ts` from this directory) only when no task
recorded by the old code can still be running.

## Tests and the CI cache

The tests run in the `test-node-engine` vitest project, in forked processes
(`pnpm test` at the root runs it beside `test-node`; here, `pnpm test`), on
Temporal's time-skipping test server, plus one test on a
real dev server for the sticky-queue case. Both are binaries the SDK
downloads on first use into `temporal-test-server/` under the user's cache
directory (`$XDG_CACHE_HOME`, else `~/.cache`; about 230 MB together), one
file per SDK version, so every worktree shares one download. The CI runner
mounts the repository's own cache directory there, so a job downloads only
after an SDK upgrade.
