/**
 * The kernel's request identifiers: the `req_` request id and the `cor_`
 * correlation id an audit row's `request` carries (`AUD-06`). One definition
 * each, so the envelope, the error and the log line of a request agree
 * (`AUD-07`). Both are a prefix over a canonical ULID (`id/ulid.ts`).
 */

import { ulid } from "./id/ulid.js";

/** The `req_` request id `AUD-06` carries. */
export function newRequestId(): string {
  return `req_${ulid()}`;
}

/** A fresh `cor_` correlation id, for a call that arrives with none (`AUD-07`). */
export function newCorrelationId(): string {
  return `cor_${ulid()}`;
}
