/**
 * `WF-26` for the funding app mandated (`AUTHZ-15b`): the shared
 * fault-injection runner drives the test-local allocation keeper
 * (`fault-injection-apps.ts`) and throws on any failed row; this suite
 * tolerates none. Beside it, two negative self-tests of the runner: a row
 * whose failed transaction leaves its reservation open, and an act over a set
 * the composition does not declare (`MCP-32`).
 * Its reservation rows under a pause or a demotion run in
 * `fault-injection.funding-mandated.held.test.ts` (`restRows`).
 */
import { describe, expect, it } from "vitest";
import type { AgentDefinition, AgentLedger } from "@yourfriendaaron/capability";
import { FAULT_INJECTION_SCENARIOS, FaultInjectionFailed, REQUIRED_POINTS, restRows, runFaultInjection } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionRuntime } from "@yourfriendaaron/agent-runtime/fault-injection";
import { qualified } from "../src/capabilities/funding-grant/names.js";
import { ALLOCATION_KEEPER, CLOSED_ALLOCATION, LOCAL, funding } from "./fault-injection-apps.js";
import { TEST_SERVER_DIR } from "./server-dir.js";


describe("the funding app under fault injection (WF-26)", () => {
  it("drives every authority point with every fault in 'mandated', and no row fails, the held reservation rows aside", async () => {
    const report = await runFaultInjection({ runtime: funding, definitions: [ALLOCATION_KEEPER], modes: ["mandated"], rows: restRows, test_server_dir: TEST_SERVER_DIR });

    expect(report.results).toHaveLength(FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === "mandated" && restRows(row)).length);
    expect(new Set(report.results.map((r) => r.point))).toEqual(new Set([...REQUIRED_POINTS, "pause", "partial_read", "revocation"]));
    expect(report.results.filter((r) => r.failures.length > 0)).toEqual([]);
    // A wider replacement ends a mandated task (`CAP-31b`).
    expect(report.results.some((r) => r.point === "revocation" && r.ends.every((end) => end.startsWith("handed_off")))).toBe(true);
    // The fleet (as-8wp.6): a second writer on the keeper's leased allocation hands off (`CAP-32`), and a pause by definition stops every task.
    expect(report.results.some((r) => r.ends.includes("handed_off:target_leased"))).toBe(true);
    expect(report.results.filter((r) => r.point === "pause").every((r) => r.ends.every((end) => end.startsWith("handed_off")))).toBe(true);
  }, 1_200_000);

  it("fails a row whose failed transaction leaves its reservation open, and passes the same row that releases it (a negative self-test)", async () => {
    // The keeper's mandated write on a closed allocation: it reserves, then its transaction fails.
    const refusing: FaultInjectionRuntime = {
      app: funding.app,
      async compose(kernel) {
        const composed = await funding.compose(kernel);
        const keeper = composed.casts[ALLOCATION_KEEPER.name]!;
        const write = { capability: LOCAL.reserve_allocation, input: { allocation_id: CLOSED_ALLOCATION, amount_minor: 1_000 } };
        return { ...composed, casts: { ...composed.casts, [ALLOCATION_KEEPER.name]: { ...keeper, mandated: { ...keeper.mandated!, write } } } };
      },
    };
    const run = async (wrap_ledger?: (ledger: AgentLedger) => AgentLedger) => {
      try {
        return (
          await runFaultInjection({
            runtime: refusing,
            definitions: [ALLOCATION_KEEPER],
            modes: ["mandated"],
            rows: (row) => row.point === "token_exchange_consent" && row.fault === "crash",
            test_server_dir: TEST_SERVER_DIR,
            ...(wrap_ledger === undefined ? {} : { wrap_ledger }),
          })
        ).results;
      } catch (err) {
        if (err instanceof FaultInjectionFailed) return err.report.results;
        throw err;
      }
    };
    const leftOpen = (results: Awaited<ReturnType<typeof run>>) => results.flatMap((r) => r.failures).filter((failure) => failure.includes("left open"));

    // The pipeline releases the failed transaction's reservation: no reservation is left open.
    expect(leftOpen(await run())).toEqual([]);
    // A rollback that skips the release is caught by the runner.
    const dropsRelease = (ledger: AgentLedger): AgentLedger => ({ ...ledger, reserve: (input) => ledger.reserve(input), settle: (args) => ledger.settle(args), release: async () => undefined });
    expect(leftOpen(await run(dropsRelease))).toHaveLength(1);
  }, 600_000);

  it("drives the act over a set the app declares in its set_acts, and names a declaration the partial-read row cannot drive (MCP-32)", async () => {
    // The keeper reads its allocations as a list, and reserving one is the act over that set.
    const keeper = (name: string, max_rounds: number): AgentDefinition => ({
      ...ALLOCATION_KEEPER,
      name,
      offered_capabilities: [...ALLOCATION_KEEPER.offered_capabilities, qualified(LOCAL.list_allocations)],
      execution_profile: { ...ALLOCATION_KEEPER.execution_profile, native_tools: [...ALLOCATION_KEEPER.execution_profile.native_tools, qualified(LOCAL.list_allocations)] },
      limits: { ...ALLOCATION_KEEPER.limits, max_rounds },
    });
    const definitions = [keeper("set_keeper", 10), keeper("short_keeper", 4)];
    const listing = (set_acts: Readonly<Record<string, string>> | undefined): FaultInjectionRuntime => ({
      app: funding.app,
      async compose(kernel) {
        const composed = await funding.compose(kernel);
        const cast = composed.casts[ALLOCATION_KEEPER.name]!;
        const mandated = {
          ...cast.mandated!,
          bounds: { ...cast.mandated!.bounds, [qualified(LOCAL.list_allocations)]: { max_amount_minor: 5_000 } },
          read: { capability: LOCAL.list_allocations, input: {} },
        };
        const casts = Object.fromEntries(definitions.map((definition) => [definition.name, { ...cast, mandated }]));
        return { ...composed, casts, ...(set_acts === undefined ? {} : { set_acts, set_key: "set-key-for-the-funding-app-test" }) };
      },
    });
    const run = async (runtime: FaultInjectionRuntime) => {
      try {
        return (await runFaultInjection({ runtime, definitions, modes: ["mandated"], rows: (row) => row.point === "partial_read", test_server_dir: TEST_SERVER_DIR })).results;
      } catch (err) {
        if (err instanceof FaultInjectionFailed) return err.report.results;
        throw err;
      }
    };
    const byDefinition = (results: Awaited<ReturnType<typeof run>>) => Object.fromEntries(results.map((r) => [r.definition, r.failures]));

    // Declared: the act is refused on the first page and runs once the set is whole; a definition too short for the row is named.
    const declared = byDefinition(await run(listing({ [LOCAL.reserve_allocation]: LOCAL.list_allocations })));
    expect(declared["set_keeper"]).toEqual([]);
    expect(declared["short_keeper"]).toEqual([expect.stringMatching(/max_rounds is 4, and the partial-read row takes 5/)]);
    // Absent while the cast's read is a list: named, not passed.
    const absent = byDefinition(await run(listing(undefined)));
    expect(absent["set_keeper"]).toEqual([expect.stringMatching(/list_allocations is a list and the composition declares no set_acts/)]);
  }, 600_000);
});
