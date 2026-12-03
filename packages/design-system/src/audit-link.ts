/**
 * The audit-console record URL, built from a configured base (`AUD-12`).
 *
 * The console is the kernel's and may be on another host, so the base is a
 * parameter, never assumed same-origin. Validation here is the trust boundary:
 * a relative base, credentials, a query or fragment, a non-`https` scheme
 * (loopback `http` excepted) or `..`, literal or percent-encoded, is refused
 * before any href exists. The id is encoded into one path segment. `GUIDE.md`
 * §Agent disclosure has the contract.
 */

import { DesignSystemRefusal } from "./refusals.js";

/** Hosts a plain-`http` base may name: local development only. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * One record's URL. The base is an origin with an optional mount path; the id
 * is `AUD-06`'s `id` or the `AUD-07` correlation id.
 */
export function auditRecordUrl(auditConsoleBaseUrl: string, auditId: string): string {
  if (typeof auditId !== "string" || auditId.trim() === "") {
    throw new DesignSystemRefusal(
      `auditRecordUrl() requires a non-empty \`auditId\`. AUD-12: the link names ` +
        `one audit record, and an empty id would link at the console's root while ` +
        `reading as a record.`,
    );
  }

  // `encodeURIComponent` leaves dots alone, and `/audit/..` resolves to the root.
  if (auditId === "." || auditId === "..") {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a dot-segment \`auditId\`. Received ` +
        `${JSON.stringify(auditId)}. AUD-12: a dot segment resolves out of the ` +
        `path, so the link would leave the record it names.`,
    );
  }

  let url: URL;
  try {
    url = new URL(auditConsoleBaseUrl);
  } catch {
    throw new DesignSystemRefusal(
      `auditRecordUrl() requires an absolute console base URL. Received ` +
        `${JSON.stringify(auditConsoleBaseUrl)}. AUD-12: a root-relative base is ` +
        `a same-origin assumption the architecture does not guarantee — the ` +
        `console is the kernel's and may not share this app's host.`,
    );
  }

  if (url.username !== "" || url.password !== "") {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a console base carrying credentials. AUD-12: a ` +
        `credential in a link is a credential on the page, and the console ` +
        `authenticates its own callers.`,
    );
  }

  if (url.search !== "" || url.hash !== "") {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a console base with a query or fragment. ` +
        `Received ${JSON.stringify(auditConsoleBaseUrl)}. AUD-12: the only thing ` +
        `appended is the record's id, so a base that already carries one is not a base.`,
    );
  }

  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses the \`${url.protocol}\` scheme for ` +
        `${JSON.stringify(url.host)}. AUD-12: the console is reached over ` +
        `\`https\`, with plain \`http\` allowed only on a loopback host for local ` +
        `development.`,
    );
  }

  // The raw string: URL parsing has already folded `..` away.
  if (auditConsoleBaseUrl.includes("..")) {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a console base containing \`..\`. Received ` +
        `${JSON.stringify(auditConsoleBaseUrl)}. AUD-12: the base is an origin ` +
        `and an optional mount path, and a parent segment is not part of either.`,
    );
  }

  // The parser keeps `%2e`, `%2f` and `%5c` as-is in the pathname, so they pass
  // the raw check above; a console that decodes the path once the link arrives
  // reads the same dot segments and separators that check refuses.
  if (/%2e|%2f|%5c/i.test(url.pathname)) {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a percent-encoded dot, slash or backslash in ` +
        `the console base. Received ${JSON.stringify(auditConsoleBaseUrl)}. ` +
        `AUD-12: \`%2e\`, \`%2f\` and \`%5c\` decode to the dot segments and path ` +
        `separators the check above refuses.`,
    );
  }

  // Decoded once, the read a console that decodes the path makes: the same
  // dot-segment and separator refusals hold on that form, which a second layer
  // of encoding (`%252e`) reaches past, and a path that does not decode at
  // all is refused rather than left to a decoder that guesses.
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a console base path that does not decode. ` +
        `Received ${JSON.stringify(auditConsoleBaseUrl)}. AUD-12: an invalid ` +
        `percent sequence has no one meaning, and a decoder that guesses could ` +
        `read the dot segments and separators the checks above refuse.`,
    );
  }
  if (
    decodedPath.includes("..") ||
    decodedPath.includes("\\") ||
    /%2e|%2f|%5c/i.test(decodedPath)
  ) {
    throw new DesignSystemRefusal(
      `auditRecordUrl() refuses a console base whose decoded path carries \`..\`, ` +
        `a separator or a further-encoded one. Received ` +
        `${JSON.stringify(auditConsoleBaseUrl)}. AUD-12: the base decodes to an ` +
        `origin and an optional mount path, and a parent segment, a second ` +
        `separator form or a second layer of encoding is part of neither.`,
    );
  }

  // One trailing slash is tolerated, so `/audit/` never doubles into `//`.
  const path = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;

  return `${url.origin}${path}/audit/${encodeURIComponent(auditId)}`;
}
