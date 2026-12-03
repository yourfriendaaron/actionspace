/**
 * The audit chain: canonical serialization, hashing, and the verifier (`AUD-13`).
 *
 * The hash uses the platform's one canonicalizer (`AUD-16`). The verifier walks
 * stored `prev_hash` links and treats `seq` only as an ordering: rollbacks burn
 * sequence draws, so gaps are expected.
 *
 * SECURITY: the hash covers the envelope as stored; nothing re-serializes a
 * stored envelope, so any rewrite fails recomputation.
 */

import { canonicalize, sha256Hex } from "@yourfriendaaron/capability";
import type { AuditEnvelope } from "@yourfriendaaron/capability";

/** The first row's `prev_hash`: SHA-256 of the empty string, a value rather than `null`. */
export const GENESIS_PREV_HASH: string = await sha256Hex("");

/** A stored audit row: the envelope plus the three kernel-assigned fields. */
export interface AuditRow {
  id: string;
  seq: number;
  prev_hash: string;
  hash: string;
  envelope: AuditEnvelope;
}

interface ChainPayload {
  envelope: AuditEnvelope;
  prev_hash: string;
}

/**
 * SHA-256 over the canonical `{ envelope, prev_hash }` (`AUD-13`). The payload
 * shape is fixed: changing what the hash covers needs a new chain version.
 */
export async function chainHash(envelope: AuditEnvelope, prevHash: string): Promise<string> {
  const payload: ChainPayload = { envelope, prev_hash: prevHash };
  return sha256Hex(canonicalize(payload));
}

/** A verification result, with the row the verifier names on a mismatch. */
export interface ChainVerification {
  ok: boolean;
  /** The first row failing recomputation, when `ok` is false. */
  broken_at?: { seq: number; id: string };
  /** The last row examined, for the anchor comparison. */
  head: { seq: number; hash: string } | undefined;
  /** Rows examined, in stored-link order. */
  rows: number;
}

/**
 * Verify a chain by walking stored `prev_hash` links (`AUD-13`). `rows` arrive
 * in `seq` order; gaps in `seq` are not findings. With `from_anchor`, the first
 * row must link to the anchor's `head_hash` (`AUD-14`).
 */
export async function verifyChain(
  rows: readonly AuditRow[],
  from_anchor?: { head_hash: string },
): Promise<ChainVerification> {
  let head: { seq: number; hash: string } | undefined;
  let previous: AuditRow | undefined;

  for (const row of rows) {
    if (previous === undefined) {
      const expectedPrev = from_anchor ? from_anchor.head_hash : GENESIS_PREV_HASH;
      if (row.prev_hash !== expectedPrev) {
        return {
          ok: false,
          broken_at: { seq: row.seq, id: row.id },
          head,
          rows: rows.length,
        };
      }
    } else {
      if (row.prev_hash !== previous.hash) {
        return {
          ok: false,
          broken_at: { seq: row.seq, id: row.id },
          head,
          rows: rows.length,
        };
      }
    }
    if (row.hash !== (await chainHash(row.envelope, row.prev_hash))) {
      return { ok: false, broken_at: { seq: row.seq, id: row.id }, head, rows: rows.length };
    }
    head = { seq: row.seq, hash: row.hash };
    previous = row;
  }

  return { ok: true, head, rows: rows.length };
}
