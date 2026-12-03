// SECURITY: shape-based redaction of logged and persisted text, `contracts/security.md` "Security-sensitive paths".
/**
 * Redaction for logged or persisted text (`SEC-05`); driver errors quote
 * connection strings. Never a reason to return text (`ERR-09`). Best effort by
 * shape; not a licence to log a body.
 */

const REDACTED = "[REDACTED]";

const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const AUTH_SCHEME = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]+=*/gi;
/** Runs to the last `@` before the path, so a password containing `@` is caught whole. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s/?#]*@/gi;
/** A secret word anywhere in the key: `PGPASSWORD=…`, `accessToken: …`, `"pwd":"…"`. */
const KEY_VALUE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&]+)/gi;

export function redactSecrets(text: string): string {
  return text
    .replace(JWT, REDACTED)
    .replace(AUTH_SCHEME, `$1${REDACTED}`)
    .replace(URL_PASSWORD, `$1:${REDACTED}@`)
    .replace(KEY_VALUE, `$1$2${REDACTED}`);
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
