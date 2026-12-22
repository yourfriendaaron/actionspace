// SECURITY: shape-based redaction of logged and persisted text, `contracts/security.md` "Security-sensitive paths".
/**
 * Redaction for logged or persisted text (`SEC-05`); driver errors quote
 * connection strings. Never a reason to return text (`ERR-09`). Best effort by
 * shape; not a licence to log a body.
 */

const REDACTED = "[REDACTED]";

/*
 * The text may be a caller's, at any length, so each pattern reads it in time
 * that grows with its length: none starts again inside a run it has read.
 */

/** A dotted run; `redactJwts` finds the tokens in it. */
const DOTTED = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)+/g;
const AUTH_SCHEME = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]+=*/gi;
/** Runs to the last `@` before the path, so a password containing `@` is caught whole. */
const URL_PASSWORD = /(:\/\/[^\s:/@]*):[^\s/?#]*@/g;
/**
 * To its own END line. One cut off before it runs to the end of the text once
 * a line break, escaped or not, or key material follows the header; a sentence
 * that names the header is kept.
 */
const PEM_KEY =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----BEGIN )[^])*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|(?=\s*(?:[\r\n]|\\+[rn]|[A-Za-z0-9+/=]{20}))[^]*)/g;
/** A key and what parts it from its value; its closing quote may be escaped, in JSON carried as text. */
const KEY = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(?:\\*["'])?\s*[=:]\s*/g;
/** Anywhere in the key: `PGPASSWORD=…`, `accessToken: …`, `"pwd":"…"`. */
const SECRET_WORD = /password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key/i;
const OPENING_QUOTE = /(\\*)(["'])/y;
const BARE_VALUE = /[^\s;,&]+/y;

export function redactSecrets(text: string): string {
  return redactValues(
    text
      .replace(PEM_KEY, REDACTED)
      .replace(DOTTED, redactJwts)
      .replace(AUTH_SCHEME, `$1${REDACTED}`)
      .replace(URL_PASSWORD, `$1:${REDACTED}@`),
  );
}

function redactJwts(run: string): string {
  const parts = run.split(".");
  const kept: string[] = [];
  for (let n = 0; n < parts.length; n += 1) {
    const part = parts[n] ?? "";
    const at = parts[n + 1] && parts[n + 2] !== undefined ? part.search(/\beyJ[A-Za-z0-9_-]/) : -1;
    kept.push(at < 0 ? part : part.slice(0, at) + REDACTED);
    if (at >= 0) n += 2;
  }
  return kept.join(".");
}

/** Every value of a key that holds a secret word. */
function redactValues(text: string): string {
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  KEY.lastIndex = 0;
  for (let key = KEY.exec(text); key !== null; key = KEY.exec(text)) {
    if (!SECRET_WORD.test(key[1] ?? "")) continue;
    const start = KEY.lastIndex;
    const end = valueEnd(text, start, unclosed);
    if (end === start) continue;
    out += text.slice(from, start) + REDACTED;
    from = end;
    KEY.lastIndex = end;
  }
  return out + text.slice(from);
}

/**
 * Where the value at `start` ends. A quoted one ends at its closing quote, or
 * with its line when it has none. JSON carried in JSON escapes a quote with
 * 1, then 3, then 7 backslashes, so with `n` before the opening quote, a
 * closing one follows `n` more than a multiple of `2n + 2`: any others are
 * the value's own, escaped to the same depth. `unclosed` holds the quotes
 * already looked for and not found, which no later value finds either.
 */
function valueEnd(text: string, start: number, unclosed: Set<string>): number {
  OPENING_QUOTE.lastIndex = start;
  const [opening, escape = "", quote = ""] = OPENING_QUOTE.exec(text) ?? [];
  const depth = escape.length;
  if (opening !== undefined && Number.isInteger(Math.log2(depth + 1))) {
    if (!unclosed.has(opening)) {
      const inside = start + opening.length;
      for (let at = text.indexOf(quote, inside); at >= 0; at = text.indexOf(quote, at + 1)) {
        let run = at;
        while (run > inside && text[run - 1] === "\\") run -= 1;
        if ((at - run) % (2 * depth + 2) === depth) return at + 1;
      }
      unclosed.add(opening);
    }
    const line = text.indexOf("\n", start);
    return line < 0 ? text.length : line;
  }
  BARE_VALUE.lastIndex = start;
  return BARE_VALUE.test(text) ? BARE_VALUE.lastIndex : start;
}

/** A fixed code: a SQLSTATE (`23505`) or a system error's (`ECONNREFUSED`). */
const FIXED_CODE = /^[A-Z0-9_]{2,40}$/;

function fixedCode(err: unknown): string | undefined {
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  return typeof code === "string" && FIXED_CODE.test(code) ? code : undefined;
}

/**
 * A failed store write's error by name and fixed code, its own or its cause's.
 * Never the message: a database client can quote the statement and the row,
 * an effect's result included, in it (`OBS-09`).
 */
export function storeErrorLogFields(err: unknown): { error_name: string; error_code?: string } {
  const code = fixedCode(err) ?? (err instanceof Error ? fixedCode(err.cause) : undefined);
  return { error_name: err instanceof Error ? err.name : typeof err, ...(code === undefined ? {} : { error_code: code }) };
}

export const MAX_LOGGED_ERROR_MESSAGE = 500;

/** Redacted, then truncated, so a cut cannot split a secret out of its pattern. */
export function errorLogFields(err: unknown): { error_name: string; error_message: string } {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return {
    error_name: name,
    error_message: redactSecrets(message).slice(0, MAX_LOGGED_ERROR_MESSAGE),
  };
}
