# Error contract

> Tier 1 contract · Status: stable
> Governs: any failure a caller sees: the error shape, a code, a refusal, or a
> validation error

Rationale: `guides/security.md` "Rationale: errors.md".

```json
{
  "type": "https://acme.com/errors/invalid_input",
  "title": "Invalid input",
  "status": 422,
  "detail": "The request body failed validation.",
  "code": "invalid_input",
  "correlation_id": "cor_01HQX9K3M2N4P5R6S7T8V9W0X1",
  "errors": [
    { "path": "firm.country", "code": "invalid_enum", "message": "Unsupported country code." },
    { "path": "firm.name",    "code": "too_short",    "message": "Must be at least 1 character." }
  ]
}
```

## Hard rules

1. `ERR-01` · [advice] **Build every error with `problemDetails`** from
   `@yourfriendaaron/capability`; never hand-roll the JSON. Every failure a
   caller sees, on every surface, has the one shape: RFC 7807 Problem Details
   plus `code`, `correlation_id`, `errors[]` and `extensions` (`ERR-13`),
   and `retry_after_seconds` on a failure a retry can cure (`API-17`), so
   an MCP or CLI caller learns the wait a REST caller reads from
   `Retry-After`. An
   internal throw that crosses no boundary stays plain until the pipeline
   converts it. Exception: OAuth
   endpoints (`/authorize`, `/token`, `/revoke`, client registration) emit
   the RFC `{ error, error_description }` shape, still minting a correlation id for
   logs.
2. `ERR-02` · [advice] **Mint `correlation_id` once per request boundary** (surface
   entry, job start, tool dispatch), honoring an inbound one with the platform
   prefix (`API-09`). Pass it explicitly to the error helper and the audit
   emitter; the helper stays pure, with no ambient context.
3. `ERR-03` · [advice] **Map every failure to the standard code set:** `bad_request`
   (400), `invalid_token` (401), `forbidden` (403), `not_found` (404),
   `method_not_allowed` (405), `conflict` (409), `gone` (410),
   `superseded` (410), `expired` (410),
   `payload_too_large` (413), `unsupported_media_type` (415),
   `invalid_input` (422), `locked` (423), `client_outdated` (426),
   `rate_limited` (429), `spend_cap_reached` (429), `internal_error` (500),
   `bad_gateway_upstream` (502),
   `service_unavailable` (503), `gateway_timeout_upstream` (504),
   `indeterminate` (504). `STATUS_BY_CODE` is this list. App-specific codes
   are `<app>.<code>` and pass `status` explicitly. A capability declares its own per `CAP-21`.
   `superseded` and `expired` are the 410 of an interaction surface a newer
   one replaced or whose time ran out (`MCP-37`).
   On an event stream (`API-07`) a failure after the first event keeps its
   code and status inside the envelope, which travels as the `problem`
   event inside the `200` already sent.

   `ERR-03a` · **3a.** `indeterminate` means the outcome is unknown: an external call was
   sent and never answered. Every other 5xx asserts the request did not take
   effect, so never use one for a call that may have. Audit half: `AUD-17`.
4. `ERR-04` · [advice] **Return every validation issue, not the first,** in `errors[]`
   with dotted `path`, snake_case `code` and `message`. Omit the offending
   value wherever it could carry a secret.
6. `ERR-06` · [advice] **HTTP envelopes use `Content-Type: application/problem+json`.**
   On MCP the envelope is the text content of an `isError` result, or where
   `MCP-22` puts it. On a `text/event-stream` response, once the first event
   is sent, the envelope is the JSON data of the `problem` event inside the
   `200`, and the stream ends there.
7. `ERR-07` · **No secrets in the envelope:** no stack trace, token content,
   raw database error, internal hostname, or personal data beyond what the
   caller supplied. The helper does not strip; producers are responsible.
8. `ERR-08` · [advice] **`title` is stable per `code`; `detail` varies per instance.**
9. `ERR-09` · **A `500` returns a generic detail plus the correlation id.**
   The real message goes to any persisted error column through
   `redactSecrets`. Redaction makes text safe
   to store, never to return. It removes secrets, not personal data: a logged
   message can carry what a caller supplied, so log retention and log access
   are what govern it
   (`guides/security.md` "Data classification and retention").

   **9a.** The real message goes to logs (`errorLogFields`: class plus
   redacted, bounded message). runtime-pg's
   logger redacts every string field.
11. `ERR-11` · **Never swallow an error.** A `catch` handles it or rethrows;
    an empty or log-only catch is forbidden. Two narrow exceptions: a cleanup
    failure (a rollback) swallowed so the original error is the one rethrown,
    and a documented fail-closed fallback that logs (`OBS-06`) and takes the
    safe answer (the freeze read, `AUTHZ-08`). Lint: `no-empty-catch`.
12. `ERR-12` · **Retry an indeterminate external call only under the key it
    already sent** (`DATA-14`), never a fresh one. Resolve it by re-sending
    under that key, asking the provider about that key, or leaving it for
    reconciliation (`AUD-08`'s `external` field).
13. `ERR-13` · [advice] **A refusal may carry `extensions`,** one flat member mapping
    snake_case names to identifier strings a caller needs to act on it (the
    id of the record that blocks it): `"extensions": { "pending_send_id":
    "pss_01" }`. Never personal data or secrets (`ERR-07`); withheld on a
    `500` with the detail (`ERR-09`). Pass them as `DomainError`'s
    `extensions`, which refuses a name or value outside that shape at the
    throw site, and name them in the failure's `when` text (`CAP-21`).
14. `ERR-14` · **`client_outdated` (426) means the caller's compatibility
    level is below the server's** (`API-15`, `API-20`). The refusal precedes
    authentication and names the server's level, never token detail; the live
    layer reloads at once (`DSN-18`). A REST test holds it.
