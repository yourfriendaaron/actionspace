# API contract

> Tier 1 contract · Status: stable
> Governs: a route, HTTP status, naming, versioning, pagination, idempotency,
> or an unauthenticated route
> Paths: `**/src/surfaces/**`

Rationale: `guides/architecture.md` "The API contract: rationale".

## Hard rules

2. `API-02` · **The registry is the API description.** The committed registry
   snapshot (`CAP-14`) carries every binding, `rest` offered or not: it is
   the reviewed record of every route. No hand-written API document, OpenAPI
   document or typed client.
3. `API-03` · [advice] **Version every path from the first commit: `/v1/...`.**
   `define()` refuses any other prefix.
4. `API-04` · **Project a domain intent as a `POST` to a sub-resource of what
   it acts on:** `POST /v1/rounds/{round_id}/close`. The parent is a plural
   noun; the last segment names the intent. This is the ordinary shape
   (`CAP-20`). Three others:
   - Plain create/read/replace/delete over a plural noun
     (`GET|POST /v1/firms`, `GET|PATCH|DELETE /v1/firms/{firm_id}`): the
     fallback, only for a capability that passes `CAP-20`'s tests as a single
     record write.
   - A singleton, a resource the caller has exactly one of: a singular noun
     with no id (`GET|PATCH /v1/profile`, an intent as
     `POST /v1/profile/erase`).
   - A read whose input does not fit a query string: a `POST` to a
     sub-resource named for the read, declared `read`
     (`POST /v1/contacts/lookup`). Never a `GET` with a body.

   Never a verb that restates the method (`/v1/getFirm`, `/v1/firms/create`).
5. `API-05` · [advice] **Nest at most one level.** Deeper than
   `/v1/firms/{firm_id}/contacts`, address the leaf directly
   (`/v1/notes/{note_id}`) and filter by parent with a query parameter.
   `define()` refuses more than two path parameters or four segments after
   `/v1/`.
6. `API-06` · **Standard method semantics wherever a method is used.** `GET`
   never mutates (not even a last-viewed timestamp), except the single
   sign-out hop, `GET /auth/sign-out`: it revokes only on a `same-origin` or
   `same-site` arrival and redirects only to the kernel's `/sign-out`. `PUT` replaces and is
   idempotent. `PATCH` partially updates. `DELETE` is idempotent: an
   already-deleted resource returns `204`, not `404`. A `PATCH` whose body is
   one status field is a named intent and projects per `API-04`. `define()`
   refuses a `GET` that writes and a `PUT`, `PATCH` or `DELETE` that doesn't.
7. `API-07` · [advice] **Status comes from the capability outcome:** `200` read or
   update · `201` create, with `Location` where derivable · `202` async work,
   with a status handle · `204` delete or empty success · errors per `ERR-03`.
   `define()` refuses any other `rest.success`, and `204` on an output with
   fields.

   **A capability declaring `preview: "text"` (`CAP-13`) answers with an
   event stream:** `200` and `text/event-stream`, carrying exactly four
   events: `preview` (text to show), `reset` (discard the preview so far),
   `result` (the output, once) and `problem` (the error envelope, once),
   and one of the last two ends it. Keepalive comment lines are allowed.
   Thinking and tool traffic never stream. A client disconnect does not
   cancel the invocation: its result still lands as any other does. A
   production pass checks that the ingress does not buffer the stream.
8. `API-08` · [advice] **Every error response is an envelope with
   `Content-Type: application/problem+json`** (`ERR-06`), including framework
   fallbacks: unmatched route (404), known path with another method (405 with
   `Allow`), body over `RestDeps.maxBodyBytes` (413, default 1 MiB), non-empty
   body not declared JSON (415), and an unhandled throw. On an event stream
   a failure before the first event is such a response, and one after it is
   the `problem` event inside the `200`, whose other events are `preview`,
   `reset` and `result`.
9. `API-09` · [advice] **Every response carries `x-correlation-id`**, success and
   failure. Honor an inbound one only if it is `cor_` plus 1 to 60 of
   `[A-Za-z0-9_-]`; otherwise mint (`ERR-02`).
10. `API-10` · **Lists page the way Carbon's `Pagination` does.** Input `page`
    (integer ≥ 1, default 1) and `page_size` (one of `PAGE_SIZES`, default the
    first); response `{ items, page, page_size, total_items }`. Build both with
    `listInput()` and `listOutput(item)` from `@yourfriendaaron/capability`. A page
    past the end returns `items: []` with the real `total_items`, which counts
    the caller's visible set only (`AUTHZ-06`). Order by the declared sort
    (`API-12`), then the primary key as unique tiebreaker; a concurrent write
    may skip or repeat a row at a page boundary, and that is accepted. A
    list takes no `offset`, `skip` or `limit`, and no `cursor` outside the
    continuation form. Lint: `page-pagination`, which accepts the two forms
    below. The change read (`CAP-29`) is no list: its `cursor` is a
    transaction horizon, not a page.

    **Search pages by rank and returns no exact total:** its response is
    `{ items, page, page_size, more }`, where `more` says whether another
    page exists.

    **The continuation form,** for a list with no stable page numbers. Its
    descriptor declares `continuation: { reason }`, the reason one of a closed
    set: `append_only` (a feed that only grows, such as an audit feed) or
    `vendor_cursor` (a connector list the vendor pages by its own cursor).
    Input `{ cursor?, page_size }`, output `{ items, page_size, next }`, with
    `next: null` on the last page; build them with `continuationInput()` and
    `continuationOutput(item)`. The cursor is opaque and server-issued
    (`encodeCursor()`, `decodeCursor()`): base64url JSON carrying a version,
    its issue time and a fingerprint of the query (filter, sort, owner),
    signed with HMAC-SHA256 under a key the app supplies and verified in
    constant time before it is parsed. A cursor that fails verification, has
    expired or belongs to another query is `bad_request` (400), never a 500.
    Authorization runs on every page; a cursor never grants.

    **The bounded-set form,** for a set that cannot outgrow one page: output
    `{ items }` with no paging fields, its items schema declaring a maximum
    (`.max(n)`) at or below the largest of `PAGE_SIZES`. No descriptor field.
11. `API-11` · **A list response is an object, never a bare array.** Lint:
    `no-bare-array-response`.
12. `API-12` · **Declare filtering and sorting in the input schema**, never
    parse the query string ad hoc. Sort is `sort` (closed enum of sortable
    fields) plus `order` (`asc` | `desc`) via `listInput({ sort })`, always
    server-side: a screen sends its sort header and never re-sorts the page it
    holds. Reject an unknown query parameter with `invalid_input` (`CAP-06`).
13. `API-13` · **Deduplicate when a key arrives, in pipeline step 4a, never
    in a surface.** Which capability takes a key and how each surface
    carries it: `CAP-23`.
    A keyed capability with no idempotency store wired is refused. A key is 1 to
    255 printable ASCII characters with no whitespace; any other value, the
    empty string included, is `400 bad_request`, audited at step 4a; over MCP
    the same refusal is a `bad_request` tool result. A surface passes a
    non-string key (an MCP `_meta` number, say) to step 4a as the empty
    string, refused and audited the same way. The stage:
    - runs after input validation, so a malformed request never burns a key;
    - claims the key per capability, acting principal (`AUD-06`) and key;
    - hashes the parsed input and the effective principal (`acting_for`) into
      the claim, and answers `409 conflict` to a reused key carrying a
      different request or a different effective principal, and to a key whose
      request is still running, never a replay;
    - replays the stored response, re-validated against the output schema,
      for a repeat;
    - **13a.** its store commits the claim before the work, with a lease
      above the longest invocation and a claim token completion and release
      must present; commits the completion record inside the business
      transaction (`DATA-14`); and keeps the response at least 24 hours, until
      a scheduled prune removes it at the end of its retention.
14. `API-14` · [advice] **Wire formats:** timestamps are RFC 3339 UTC with explicit
    offset; money is `DATA-12`'s pair, the code ISO 4217;
    enums are lowercase snake_case strings; identifiers are opaque strings.
15. `API-15` · [advice] **Within `/v1/`, change by addition; a breaking change follows
    the consumer's tier.** Additive: an optional field, an endpoint, a
    capability. Breaking: removing or renaming a field or capability,
    tightening validation, narrowing an enum, making an optional input
    required. No breaking change in place except under tier 1, and none opens a
    new path version.
    1. **The same app's own UI, deployed with its API:** change API and UI in
       one pull request; keep the old shape working across one deploy for open
       tabs. No deprecation. This tier is binding (`15a`).
    2. **Other apps of the same system, deployed separately:** expand, migrate,
       contract across deploys (`DATA-07` is the schema half). Add the new
       capability beside the old, deprecate the old (`CAP-24`), move the
       callers, remove the old once nothing in the repository references it.
    3. **MCP tools, the CLI, any consumer outside the system:** the tier 2
       sequence, with the old capability kept until its clients have moved.

    A capability takes the strictest tier among its surfaces and callers; one
    on `mcp` or `cli` is tier 3.

    **15a.** **Tier 1 is binding.** A breaking change raises the app's
    compatibility level (`CAP-14`) in the same pull request; the snapshot check
    refuses an unchanged level beside a breaking delta, naming the delta
    (`CAP-14`).
17. `API-17` · [advice] **Answer a limit (`CAP-17`, `CAP-18`, `CAP-25`) with `429` and
    `Retry-After`.** Code `rate_limited` carries the per-principal limiter's
    number, else `60` (the batch bound); code `spend_cap_reached` carries the
    seconds to the spend window's reset. A `503`
    from an unreadable control plane carries `Retry-After: 5`, the floor
    `AUTHZ-08` sets.
18. `API-18` · **Authenticated `GET` responses send
    `Cache-Control: private, no-store`.**
    - **18a.** So does a hand-answered one on a non-capability path.
19. `API-19` · [advice] **Merge a request into one input by precedence: path
    parameter, query string, body.** A collision resolves by that order, never
    refused. Coerce the string-only parts (path, query, CLI arguments) against
    the input schema with the shared helper (`coerceScalars`): top-level
    numbers, booleans and big integers only; a malformed value passes through
    for step 4 to refuse with `invalid_input`; an array of scalars reads one
    comma-separated value; nested objects and unions stay alone. Never coerce a
    JSON body or an agent tool call.
20. `API-20` · **Every response names the running build and compatibility
    level.** `Actionspace-Build` carries `AUD-06c`'s stamp and
    `Actionspace-Compat` the positive integer `CAP-14` records, on every
    response, edge refusals included; the bundle sends both as
    `Actionspace-Client-Build` and `Actionspace-Client-Compat`. A request
    below the server's level is refused `426 client_outdated` before
    authentication (`ERR-14`); one with no level is served. The REST tests
    hold it.

## Non-capability paths

| Path | Auth | Purpose |
| --- | --- | --- |
| `/health` | none | Liveness. Static; touches no database, reveals no version. |
| `/ready` | none | Readiness. May check the database; returns no diagnostic detail. |
| `/.well-known/oauth-protected-resource` | none | Points agent clients at the kernel (`MCP-17`). |
| The app's MCP endpoint (`MCP-01`) | kernel JWT (`MCP-06`) | Transport for the generated agent surface. |
| `PUT /v1/uploads/<ticket>`, only where the app declares file intake (`MCP-33`) | the upload ticket in the path, a single-use bearer (`SEC-29a`) | Takes one declared file from the host's code sandbox, past the proxy (`SEC-25`). `mountRest` serves it from the registry; no app hand-mounts it or lists it. |
| Kernel only: JWKS, discovery, `/authorize`, `/token`, `/revoke`, the device-authorization route (`/device_authorization`), the sign-in callback, client registration | protocol-defined (`JWT-16`; `guides/kernel-runsheet.md` Stage 2) | The OAuth and OIDC protocol endpoints. `/revoke` is RFC 7009 revocation, the server half of sign-out (`SEC-22`): the client authenticates as at `/token` and presents a refresh token, the kernel revokes its family when issued to that client, answers `200` either way, and audits a person family's subject as `acting_for`; a display's family ends the same way, records `logout` on its rows and writes no audit row. |

An app's `README.md` lists every other path it serves, in these columns
under this heading (`SEC-01a`). A channel's webhooks are among them
(`CONN-20`).
