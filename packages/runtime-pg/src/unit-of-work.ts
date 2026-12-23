/**
 * A reference `DomainHandles` (`DATA-05`, `DATA-14`): one transaction per
 * unit, `BEGIN READ ONLY` for a read, and the domain's role (`roleFor`)
 * assumed with `SET LOCAL ROLE`. Without `roleFor` every unit runs as the
 * connecting role and the per-domain grant is the app's to arrange.
 *
 * A write unit holds one connection from its first statement until it ends.
 * `begin` takes no connection: the first `handle.query` takes one and sends
 * `BEGIN`, the role and whatever was set to run first
 * (`pgBeforeFirstStatement`), then the statement. So a handler that reaches a
 * model before it writes, or reads only through other capabilities, holds no
 * transaction and no pooled connection across the call. A unit that ran no
 * statement commits and rolls back with nothing sent.
 *
 * A read unit releases its connection between statements (`DATA-14`): each
 * statement takes a connection, opens its own read-only transaction with the
 * role and the settings set to run first, runs, commits and returns the
 * connection. So a read capability that invokes another, or calls a vendor
 * between two reads, holds nothing while it waits, and nested reads cannot
 * hold the pool between them. A releasing unit runs one statement at a time,
 * in the order they were issued: statements awaited in parallel on one unit
 * take one connection after another, never one each, so a fan-out cannot take
 * the pool. Under `READ COMMITTED` each statement of a
 * held transaction reads its own snapshot anyway, so releasing loses only
 * transaction-local state. A read that needs one snapshot declares it:
 * `begin({ ..., snapshot: true })` holds one connection for the whole unit in
 * one `REPEATABLE READ` transaction, so every read agrees. A group that needs
 * one transaction alone (a transaction-local setting and the statement that
 * reads it) runs in `pgOneTransaction(handle, run)`, through the session it
 * is given: the unit's handle queried inside the group is refused, since its
 * statement would wait behind the group. A handle that decorates an issued one
 * (a recorder, a tracer) forwards what the issued one carries with
 * `forwardGroup(wrapper, inner)`, so its groups stay one transaction.
 *
 * A connection that cannot be taken fails the statement that asked for it; a
 * full pool fails it with `ServiceUnavailable` and logs `pool_exhausted`
 * (`ARCH-21d`, `openConnection`).
 *
 * `openAt: "begin"` opens the unit at `begin` instead and holds its
 * connection, so units on one enclosing connection (`enclosedIn`) take their
 * savepoints in the order they began and end in stack order.
 * `readOnly: "ignored"` begins every unit read-write and reports it
 * `read_only: false`, for an app with one runtime role whose read
 * capabilities still write their audit row in the unit (`AUD-10`).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { DomainHandles, Logger, UnitHandle, UnitOfWork } from "@yourfriendaaron/capability";
import { commitOn } from "./commit.js";
import { assertIdentifier } from "./identifier.js";
import { openConnection } from "./pool.js";
import { UNIT_SAVEPOINT } from "./transaction.js";
import type { Queryable, RuntimePgConnection } from "./types.js";

export interface PgDomainHandlesConfig {
  /** A pooled connection: one per write unit, held until it ends; one per statement of a read unit. */
  connect: () => Promise<RuntimePgConnection>;
  /** The role a unit assumes. Must be a lowercase identifier the connecting role may `SET ROLE` to. */
  roleFor?: (args: { domain: string; read_only: boolean }) => string;
  /** When a unit takes its connection and sends `BEGIN`. Default `"first_statement"`. */
  openAt?: "first_statement" | "begin";
  /**
   * `"ignored"`: every unit is read-write and reports `read_only: false`. Default `"enforced"`.
   * A savepoint cannot be read-only, so units on an enclosing connection (`enclosedIn`) run `"ignored"`.
   */
  readOnly?: "enforced" | "ignored";
  /** Where a full pool's `pool_exhausted` line goes (`ARCH-21d`). */
  logger?: Logger;
}

/** What a unit's `begin` takes: `snapshot: true` holds one connection for a read unit's whole life (`DATA-14`). */
export interface PgUnitArgs {
  domain: string;
  read_only: boolean;
  snapshot?: boolean;
}

export interface PgDomainHandles extends DomainHandles {
  begin(args: PgUnitArgs): Promise<UnitOfWork>;
}

/** Handles this module issued, so `pgHandleOf` refuses anything else. */
const issued = new WeakSet<object>();
/** How each issued handle sets a statement to run first in its transaction. */
const deferred = new WeakMap<object, (text: string, values: readonly unknown[] | undefined) => Promise<void>>();
/** How each issued handle runs a group of statements on one connection. */
const grouped = new WeakMap<object, <T>(run: (session: Queryable) => Promise<T>) => Promise<T>>();
/** Issued handles, and the wrappers that forward one (`forwardGroup`): each runs in a unit's transaction. */
const ofUnit = new WeakSet<object>();
/** Issued handles of read units that release between statements: no lock they take outlives its statement. */
const releasing = new WeakSet<object>();

/** Whether `handle` is a unit's, issued by `createPgDomainHandles` or forwarding one that was. */
export function isUnitHandle(handle: unknown): boolean {
  return typeof handle === "object" && handle !== null && ofUnit.has(handle);
}

/** Whether `handle` is a read unit's that releases its connection between statements. */
export function releasesBetweenStatements(handle: unknown): boolean {
  return typeof handle === "object" && handle !== null && releasing.has(handle);
}

/**
 * Thrown when a statement is still in flight on the unit, so a statement set
 * to run before the unit's first statement would land behind it instead.
 */
export class FirstStatementInFlight extends Error {
  constructor() {
    super(
      "runtime-pg: a statement is already in flight on this unit of work, so one set to run before the unit's first statement is refused.",
    );
    this.name = "FirstStatementInFlight";
  }
}

const unitEnded = (): Error => new Error("runtime-pg: this unit of work has ended.");

/** The releasing unit group the current async context runs in: its unit's handle is refused there, and a nested group runs on its session. */
interface OpenGroup {
  readonly unit: object;
  readonly session: Queryable;
  /** False once the group settled: a context that outlives it runs a nested group as a new one. */
  open: boolean;
}
const inGroup = new AsyncLocalStorage<OpenGroup>();

const groupSettled = (): Error =>
  new Error("runtime-pg: this pgOneTransaction group has settled and returned its connection; await every statement and nested group inside it.");

const handleInGroup = (): Error =>
  new Error("runtime-pg: query the session pgOneTransaction gives, not the unit's handle: its statement would wait behind the group.");

export function createPgDomainHandles(config: PgDomainHandlesConfig): PgDomainHandles {
  return {
    async begin(requestedArgs: PgUnitArgs): Promise<UnitOfWork> {
      const args =
        config.readOnly === "ignored"
          ? { domain: requestedArgs.domain, read_only: false }
          : { domain: requestedArgs.domain, read_only: requestedArgs.read_only };
      const requested = config.roleFor?.(args);
      const role =
        requested === undefined ? undefined : assertIdentifier(requested, `role for domain "${args.domain}"`);
      // A read unit releases between statements unless it holds one snapshot, or opens at `begin`.
      const snapshot = args.read_only && requestedArgs.snapshot === true;
      const releases = args.read_only && !snapshot && config.openAt !== "begin";
      const opener = snapshot ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : args.read_only ? "BEGIN READ ONLY" : "BEGIN";
      let ended = false;
      let connection: RuntimePgConnection | undefined;
      let opening: Promise<RuntimePgConnection> | undefined;
      /** Statements issued on the handle and not yet settled. */
      let inFlight = 0;
      const first: { text: string; values: readonly unknown[] | undefined }[] = [];

      /** A connection in a transaction, with the role and the first statements sent. */
      const session = async (): Promise<RuntimePgConnection> => {
        const taken = await openConnection(config.connect, config.logger);
        try {
          await taken.query(opener);
          if (role !== undefined) {
            const assumed = assertIdentifier(role, "role");
            await taken.query(`SET LOCAL ROLE ${assumed}`);
          }
          for (const statement of first) await taken.query(statement.text, statement.values);
        } catch (error) {
          await taken.query("ROLLBACK").catch(() => undefined);
          await taken.release();
          throw error;
        }
        return taken;
      };
      /** One opening for a holding unit, whoever asks first: statements awaited in parallel share it. */
      const opened = (): Promise<RuntimePgConnection> =>
        (opening ??= session().then((taken) => {
          connection = taken;
          return taken;
        }));

      /** A releasing unit's statements: their own transaction on their own connection, returned once they ran. */
      const onOwnConnection = async <T>(run: (held: Queryable) => Promise<T>): Promise<T> => {
        const held = await session();
        let result: T;
        try {
          // `ended` again once the connection is taken: a unit that ended meanwhile runs nothing more.
          if (ended) throw unitEnded();
          result = await run(held);
          await commitOn(held);
        } catch (error) {
          await held.query("ROLLBACK").catch(() => undefined);
          await held.release();
          throw error;
        }
        await held.release();
        return result;
      };

      /** The tail of a releasing unit's statements: each runs once the one before it settled. */
      let tail: Promise<unknown> = Promise.resolve();
      const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
        const turn = tail.then(run);
        tail = turn.catch(() => undefined);
        return turn;
      };

      const tracked = <T>(statement: Promise<T>): Promise<T> => {
        inFlight += 1;
        const ran = () => {
          inFlight -= 1;
        };
        statement.then(ran, ran);
        return statement;
      };

      // A released connection belongs to the pool's next caller.
      const handle: Queryable = {
        query: (text, values) => {
          if (ended) return Promise.reject(unitEnded());
          if (releases) {
            if (inGroup.getStore()?.unit === handle) return Promise.reject(handleInGroup());
            return tracked(inTurn(() => onOwnConnection((held) => held.query(text, values))));
          }
          // `ended` again once the opening resolves: a unit that ends while its
          // first statement is still opening must not query past its end.
          return tracked(opened().then((held) => (ended ? Promise.reject(unitEnded()) : held.query(text, values))));
        },
      };
      issued.add(handle);
      ofUnit.add(handle);
      if (releases) releasing.add(handle);
      deferred.set(handle, (text, values) => {
        if (ended) return Promise.reject(unitEnded());
        // A statement is still in flight: the setting would run behind it, not
        // before the unit's first statement, so it is refused, not queued.
        if (inFlight > 0) return Promise.reject(new FirstStatementInFlight());
        // Open already, or opening: the statement runs now, behind the opening,
        // and not past the unit's end if it lands there first.
        if (opening !== undefined) {
          return opened()
            .then((held) => (ended ? Promise.reject(unitEnded()) : held.query(text, values)))
            .then(() => undefined);
        }
        // A releasing unit sends it at the start of every later statement's transaction.
        first.push({ text, values });
        return Promise.resolve();
      });
      grouped.set(handle, <T>(run: (held: Queryable) => Promise<T>): Promise<T> => {
        if (ended) return Promise.reject(unitEnded());
        if (releases) {
          // A group inside a group of this unit is part of it: one transaction, on the outer group's session.
          const outer = inGroup.getStore();
          if (outer?.unit === handle && outer.open) return run(outer.session);
          return tracked(
            inTurn(() =>
              onOwnConnection(async (held) => {
                // The session refuses once the group settled: its connection is the pool's next caller's.
                const session: Queryable = {
                  query: (text, values) => (group.open ? held.query(text, values) : Promise.reject(groupSettled())),
                };
                const group: OpenGroup = { unit: handle, session, open: true };
                try {
                  return await inGroup.run(group, () => run(session));
                } finally {
                  group.open = false;
                }
              }),
            ),
          );
        }
        // A holding unit is one snapshot already: the group runs on its connection.
        return run(handle);
      });
      const end = async (statement: "COMMIT" | "ROLLBACK"): Promise<void> => {
        if (ended) return;
        ended = true;
        // No statement ran, or each ran in its own transaction: nothing to end, no connection to return.
        if (opening === undefined) return;
        try {
          await opening;
        } catch (error) {
          // The opening failed and released its connection. The statement that asked for it already
          // rejected; a commit must not report as kept what never ran.
          if (statement === "COMMIT") throw error;
          return;
        }
        const held = connection as RuntimePgConnection;
        try {
          if (statement === "COMMIT") await commitOn(held);
          else await held.query(statement);
        } catch (error) {
          if (statement === "COMMIT") await held.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          await held.release();
        }
      };
      // Opened now, a connection or `BEGIN` that fails fails `begin`, and the opening released it.
      if (config.openAt === "begin") await opened();
      return {
        domain: args.domain,
        read_only: args.read_only,
        handle,
        savepoint: async (work) => {
          if (ended) throw unitEnded();
          // Each statement is its own transaction: a failed one aborts nothing after it.
          if (releases) return work();
          // On an unopened unit it waits for the work's first statement, so work that sends none takes no connection (`DATA-14`).
          const take = { text: UNIT_SAVEPOINT.take, values: undefined };
          if (opening === undefined) first.push(take);
          else await handle.query(take.text);
          const unsent = (): boolean => {
            if (opening !== undefined) return false;
            first.splice(first.indexOf(take), 1);
            return true;
          };
          try {
            const result = await work();
            if (unsent()) return result;
            // Refused when `work` caught a failed statement of its own: that is its failure too.
            await handle.query(UNIT_SAVEPOINT.release);
            return result;
          } catch (error) {
            if (unsent()) throw error;
            await handle.query(UNIT_SAVEPOINT.rollback);
            await handle.query(UNIT_SAVEPOINT.release);
            throw error;
          }
        },
        commit: () => end("COMMIT"),
        rollback: () => end("ROLLBACK"),
      };
    },
  };
}

/**
 * Sets a statement to run first in the unit's transaction, after `BEGIN` and
 * the role and before the unit's first statement, without opening the unit:
 * a transaction-local setting the unit's statements read. A read unit that
 * releases between statements sends it at the start of each later
 * statement's transaction. On a holding unit already open it runs at once;
 * with a statement of the unit still in flight it is refused
 * (`FirstStatementInFlight`), because it would land behind that statement,
 * not before the unit's first statement. Returns `false` for a handle
 * `createPgDomainHandles` did not issue, which the caller then queries itself.
 */
export function pgBeforeFirstStatement(handle: unknown, text: string, values?: readonly unknown[]): Promise<void> | false {
  const defer = typeof handle === "object" && handle !== null ? deferred.get(handle) : undefined;
  return defer === undefined ? false : defer(text, values);
}

/**
 * Runs `run` with statements that share one transaction (`DATA-14`), so a
 * transaction-local setting reaches the statement after it: on a read unit
 * that releases between statements, one connection taken for the group and
 * returned when it settles, in turn with the unit's other statements; on a
 * holding unit, the unit's own connection. Inside `run`, the unit's handle is
 * refused on a releasing unit: query `session`; a group nested in it runs on
 * the same session, part of the one transaction. Once the group settles, its
 * session, and so a nested group still running, refuses every statement. A handle
 * `createPgDomainHandles` did not issue, and that does not forward one it did
 * (`forwardGroup`), is passed through as it is: the handle must be the issued
 * handle or one wrapped with `forwardGroup`, or the settings run apart from the
 * statement.
 */
export function pgOneTransaction<T>(handle: unknown, run: (session: Queryable) => Promise<T>): Promise<T> {
  const group = typeof handle === "object" && handle !== null ? grouped.get(handle) : undefined;
  return group === undefined ? run(handle as Queryable) : group(run);
}

/**
 * Makes `wrapper`, a handle that decorates `inner`, carry what `inner`
 * carries: its group (`pgOneTransaction`), its first statements
 * (`pgBeforeFirstStatement`) and whether it releases between statements.
 * Without it a wrapper is a foreign handle, and a group on a releasing read
 * unit would run each statement in its own transaction, a setting apart from
 * the statement that reads it. `decorate` gives the group's session the
 * wrapper's decoration. A wrapper of a handle that carries nothing is left as
 * it is. Answers `wrapper`.
 */
export function forwardGroup<W extends Queryable>(wrapper: W, inner: unknown, decorate: (session: Queryable) => Queryable = (session) => session): W {
  if (typeof inner !== "object" || inner === null) return wrapper;
  const group = grouped.get(inner);
  if (group !== undefined) grouped.set(wrapper, (run) => group((session) => run(decorate(session))));
  const defer = deferred.get(inner);
  if (defer !== undefined) deferred.set(wrapper, defer);
  if (releasing.has(inner)) releasing.add(wrapper);
  if (ofUnit.has(inner)) ofUnit.add(wrapper);
  return wrapper;
}

/** Throws on a unit `createPgDomainHandles` did not issue. */
export function pgHandleOf(unit: UnitHandle): Queryable {
  const handle = unit.handle;
  if (typeof handle !== "object" || handle === null || !issued.has(handle)) {
    throw new Error("runtime-pg: this unit's handle was not issued by createPgDomainHandles.");
  }
  return handle as Queryable;
}
