/**
 * Every live test sends one query at a time on a client. pg 8 queues a query
 * sent while another runs on the same client and warns that pg 9 removes the
 * queue; pg 9 refuses it. Code that awaits store calls together on one unit
 * (`Promise.all`) does exactly that, so each such query is recorded with the
 * stack that sent it, and the test that sent it fails.
 */
import pg from "pg";
import { afterEach, expect } from "vitest";

const overlapping: string[] = [];
const query = pg.Client.prototype.query;

pg.Client.prototype.query = function (this: pg.Client & { _activeQuery?: unknown; _queryQueue?: unknown[] }, ...args: unknown[]) {
  if (this._activeQuery != null || (this._queryQueue?.length ?? 0) > 0) {
    overlapping.push(new Error("query sent while another runs on this client").stack ?? "");
  }
  return (query as (...rest: unknown[]) => unknown).apply(this, args);
} as typeof pg.Client.prototype.query;

afterEach(() => {
  const sent = overlapping.splice(0);
  expect(sent, "a query was sent while another ran on the same pg client: await each in turn").toEqual([]);
});
