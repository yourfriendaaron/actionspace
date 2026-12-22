/**
 * as-fsy.7, the deploy-safety gate: every committed history (`histories/`,
 * recorded by `support/record-histories.ts`, J2's `lab-*` by
 * `support/record-lab-histories.ts`, J3's `repair-*` by
 * `support/record-repair-histories.ts` and J8's `purchase-*` by
 * `support/record-purchase-histories.ts`) replays against the workflow
 * code as it stands, so a change to the workflow that would break an agent
 * task in flight fails here before it lands. The next version's change
 * behind `patched()` replays them; the same change without it does not
 * (`ARCH-21c`). The transcript store is such a change: the history recorded
 * after `transcript-store-v1` replays beside the ones recorded before it,
 * and the store without the patch fails every history recorded before it,
 * at its first round. So is the closing round: the history recorded before
 * it ran the tool its last round proposed, and the closing round without
 * the patch fails it there.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { historyFromJSON } from "@temporalio/common/lib/proto-utils";
import { Worker } from "@temporalio/worker";
import type { WorkflowBundle } from "@temporalio/worker";
import { DeterminismViolationError } from "@temporalio/workflow";
import { beforeAll, describe, expect, it } from "vitest";
import { ACT_OVER_CAP_PATCH, BOUNDED_ROUND_PATCH, CLOSING_ROUND_PATCH, LATE_TRIGGER_PATCH, NO_CONSENT_PATCH, PAYEE_MISMATCH_PATCH, TRANSCRIPT_STORE_PATCH } from "../src/workflow-core.js";
import { WORKFLOWS, bundle, fixturePath, installQuietRuntime } from "./support/temporal.js";

const dir = fileURLToPath(new URL("./histories/", import.meta.url));
const histories = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ name, history: historyFromJSON(JSON.parse(readFileSync(`${dir}${name}`, "utf8"))) }));

let current: WorkflowBundle;
let patchedNext: WorkflowBundle;
let unpatchedNext: WorkflowBundle;
let unpatchedTranscript: WorkflowBundle;
let unpatchedClosing: WorkflowBundle;

beforeAll(async () => {
  installQuietRuntime();
  [current, patchedNext, unpatchedNext, unpatchedTranscript, unpatchedClosing] = await Promise.all([
    bundle(WORKFLOWS),
    bundle(fixturePath("workflows-next-patched.ts")),
    bundle(fixturePath("workflows-next-unpatched.ts")),
    bundle(fixturePath("workflows-transcript-unpatched.ts")),
    bundle(fixturePath("workflows-closing-unpatched.ts")),
  ]);
}, 120_000);

const replay = (workflowBundle: WorkflowBundle, history: unknown, name: string) =>
  Worker.runReplayHistory({ workflowBundle }, history, `replay-${name}`);

describe("the replay check over committed histories", () => {
  it("has histories of a completed wait, a trigger wake, a task mid-wait, a handoff, a take-over, J2's fleet paths and J3's contact paths", () => {
    expect(histories.map((h) => h.name)).toEqual([
      // A task at its round bound past `CLOSING_ROUND_PATCH`, whose last round ran nothing.
      "closing-round.json",
      "completed-after-wait.json",
      "handed-off-model-down.json",
      // J2 (as-8wp.9): a mandated orchestrator and its workers, a second writer, a wait past the mandate, the 21st run, own account, a task mid its 14-day review.
      "lab-orchestrated.json",
      "lab-over-budget.json",
      "lab-own-account.json",
      "lab-waited-past-mandate.json",
      "lab-waiting-review.json",
      "lab-worker-second-writer.json",
      // A trigger that arrived while the model gave its finish, read in another round (`LATE_TRIGGER_PATCH`).
      "late-trigger.json",
      // A list read's first page, the act over its set refused, the last page, the act (`MCP-32`).
      "list-read.json",
      // J8 (as-cvg.6): a payout the cumulative cap refused, a payout retried across its worker's kill, an over-cap payout staged and confirmed, a payee changed after signing.
      "purchase-cumulative-cap.json",
      "purchase-killed-mid-payout.json",
      "purchase-over-cap-confirmed.json",
      "purchase-payee-mismatch.json",
      // J3 (as-snp.8): a task resumed by its tenant's next message after a wait, and a reply refused for consent.
      "repair-no-consent.json",
      "repair-waited-resumed.json",
      // A task at its round bound before `CLOSING_ROUND_PATCH`, whose last round ran the tool it proposed.
      "round-limit-before-closing.json",
      // A person's stop while the model round was retried (`BOUNDED_ROUND_PATCH`).
      "stopped-mid-round.json",
      "taken-over.json",
      // Past `transcript-store-v1`: a read, a wait, a note and a finish, by id only.
      "transcript-store-v1.json",
      "waiting.json",
      "woke-by-trigger.json",
    ]);
  });

  it("holds the transcript-store-v1 marker in the histories recorded after the patch, and in no history recorded before it", () => {
    const markedWith = (patch: string) =>
      histories
        .filter(({ history }) =>
          (history.events ?? []).some((event) => {
            const data = event.markerRecordedEventAttributes?.details?.["patch-data"]?.payloads?.[0]?.data;
            return data != null && Buffer.from(data).toString("utf8").includes(patch);
          }),
        )
        .map((h) => h.name);
    expect(markedWith(TRANSCRIPT_STORE_PATCH)).toEqual([
      "closing-round.json",
      "late-trigger.json",
      "list-read.json",
      "purchase-cumulative-cap.json",
      "purchase-killed-mid-payout.json",
      "purchase-over-cap-confirmed.json",
      "purchase-payee-mismatch.json",
      "repair-no-consent.json",
      "repair-waited-resumed.json",
      "round-limit-before-closing.json",
      "stopped-mid-round.json",
      "transcript-store-v1.json",
    ]);
    // The bounded round's marker is in every history recorded past it, and the late trigger's in the task that read one alone.
    expect(markedWith(BOUNDED_ROUND_PATCH)).toEqual(["late-trigger.json", "stopped-mid-round.json"]);
    expect(markedWith(LATE_TRIGGER_PATCH)).toEqual(["late-trigger.json"]);
    // The consent handoff's marker is in the history of the reply refused for consent alone.
    expect(markedWith(NO_CONSENT_PATCH)).toEqual(["repair-no-consent.json"]);
    // The payee check's handoff marker is in the history of the payout refused for a changed payee alone.
    expect(markedWith(PAYEE_MISMATCH_PATCH)).toEqual(["purchase-payee-mismatch.json"]);
    // The cap handoff's marker is in the history of the payout the cumulative cap refused alone.
    expect(markedWith(ACT_OVER_CAP_PATCH)).toEqual(["purchase-cumulative-cap.json"]);
    // The closing round's marker is in the history of the task that reached its round bound past the patch alone.
    expect(markedWith(CLOSING_ROUND_PATCH)).toEqual(["closing-round.json"]);
  });

  it("runs the tool proposed on the last round of a task recorded before the closing round's patch, and none past it", async () => {
    const acts = (name: string) =>
      (histories.find((h) => h.name === name)?.history.events ?? []).filter((event) => event.activityTaskScheduledEventAttributes?.activityType?.name === "act").length;
    expect(acts("round-limit-before-closing.json")).toBe(2);
    expect(acts("closing-round.json")).toBe(1);
    // The closing round without `patched()` fails the history recorded before it, at its last round.
    const before = histories.find((h) => h.name === "round-limit-before-closing.json")?.history;
    await expect(replay(unpatchedClosing, before, "round-limit-before-closing")).rejects.toBeInstanceOf(DeterminismViolationError);
  });

  it("keeps a spent budget's reason on an act the ledger refused before the cap handoff's patch, and act_over_cap past it", async () => {
    const reasonOf = (name: string) => {
      const found = histories.find((h) => h.name === name);
      const data = (found?.history.events ?? []).find((event) => event.workflowExecutionCompletedEventAttributes != null)
        ?.workflowExecutionCompletedEventAttributes?.result?.payloads?.[0]?.data;
      return data == null ? undefined : (JSON.parse(Buffer.from(data).toString("utf8")) as { reason?: string }).reason;
    };
    // J2's 21st run, refused at the mandate's run count, was recorded before the patch: it replays to budget_exhausted.
    expect(reasonOf("lab-over-budget.json")).toBe("budget_exhausted");
    expect(reasonOf("purchase-cumulative-cap.json")).toBe("act_over_cap");
  });

  it("fails a history recorded before the patch against the transcript store without patched()", async () => {
    const found = histories.find((h) => h.name === "lab-orchestrated.json");
    await expect(replay(unpatchedTranscript, found?.history, "lab-orchestrated")).rejects.toBeInstanceOf(DeterminismViolationError);
  });

  it.each(histories)("replays $name against the current workflow code", async ({ name, history }) => {
    await replay(current, history, name);
  });

  it.each(histories)("replays $name against the next version's patched change", async ({ name, history }) => {
    await replay(patchedNext, history, name);
  });

  it("fails a history recorded past a wait against the same change without patched()", async () => {
    for (const name of ["completed-after-wait.json", "woke-by-trigger.json", "lab-waited-past-mandate.json"]) {
      const found = histories.find((h) => h.name === name);
      await expect(replay(unpatchedNext, found?.history, name)).rejects.toBeInstanceOf(DeterminismViolationError);
    }
    // A task still waiting has not reached the change: it replays either way.
    const waiting = histories.find((h) => h.name === "waiting.json");
    await replay(unpatchedNext, waiting?.history, "waiting");
    await replay(unpatchedNext, histories.find((h) => h.name === "lab-waiting-review.json")?.history, "lab-waiting-review");
  });
});
