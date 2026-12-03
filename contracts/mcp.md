# Agent surface contract

> Tier 1 contract · Status: stable
> Governs: an MCP tool, the agent projection, tool annotations, external
> text returned to a model, or an app's own agent: its prompt, the tools an
> agent turn is offered and its tool loop; an interaction the agent asks the
> person, its surface, or the action path that answers it
> Paths: `**/src/surfaces/**`

Each app's MCP server is generated from the registry and served by
`mcpHttpHandler`. Never write a tool handler or a transport; make a
capability. Rationale:
`guides/architecture.md` "The agent surface contract: rationale".

## Hard rules

1. `MCP-01` · [advice] **One agent server per app, in-process, at a well-known path.**
   No sidecar or aggregator; the kernel catalogs tools, never proxies.
2. `MCP-02` · [advice] **Tool name is `<app>_<capability name>`, derived, never
   authored.** `mountMcp` refuses one outside `^[a-z][a-z0-9_]{0,63}$` (no
   dots). Names are stable; a rename is breaking ("Versioning"). Never derive
   it from `audit_action`, dotted with a domain prefix (`CAP-09`).
3. `MCP-03` · **Emit four annotations per tool from `side_effects` and
   `invokes_destructive` (`CAP-08`):** `readOnlyHint` (neither `write`,
   `destructive` nor `invokes_destructive`), `destructiveHint` (`destructive`
   or `invokes_destructive`), `idempotentHint` (`idempotent`), `openWorldHint`
   (`external`). A tool reaching `destructive`, or a composed
   `write`, is never served as harmless. `external` carries `read` or `write`;
   `define()` refuses it alone.
4. `MCP-04` · **Every tool serves a `title`:** a sentence-case verb phrase
   naming the act ("Approve an invoice"), no app prefix, never matched on.
5. `MCP-05` · [advice] **Input and output schemas are the capability's.** Return
   conforming `structuredContent` (a JSON object; wrap arrays under a named
   key) beside the text content. `mountMcp` refuses a non-object input or
   output schema; a union or intersection of objects is an object. The
   published output schema leaves every object open, so a host holding an
   earlier tool list accepts a result with an added field (`API-15`); the
   input schema stays closed (`CAP-06`). A list tool pages as REST (`API-10`).
6. `MCP-06` · **Authenticate every request with a kernel JWT** (`JWT-06`). A
   missing, unverifiable or wrong-audience token gets `401 invalid_token`, an
   envelope, and `WWW-Authenticate: Bearer resource_metadata="<MCP-17 URL>",
   scope="<scopes>"`, `<scopes>` every scope the app's tools admit,
   space-separated, which `mcpHttpHandler` derives from the registry: a
   client asks once for the full set and the kernel narrows it to the
   person's grants (`JWT-17`). Never say which check failed (`JWT-07`).
   - **6a.** An app's agent endpoint is `mcpHttpHandler`'s answer, unaltered:
     no other code answers the path (`JWT-06`, `SEC-10`, `MCP-16b`, `MCP-20`).
7. `MCP-07` · [advice] **Filter `tools/list` per caller** by intersecting the caller's
   scopes with each `required_scope`, and for search with its resource
   types' read scopes (`CAP-07`). Advisory: the pipeline decides at call
   time, the only place visibility is resolved; row visibility (`AUTHZ-10`)
   never filters the list. The catalog is the request's scopes', so
   `tools.listChanged` is `false`. `IDN-11`'s report goes to the operator,
   never the client.
8. `MCP-08` · **Every call runs the one pipeline** (`capability.md` "The
   pipeline"). Raw arguments reach `invoke` unparsed so step 4 validates,
   refuses and audits; never let the SDK validate.
10. `MCP-10` · **One call returns bodies of ingested external text for at
    most one thread, record or document.** A list capability on `mcp` returns
    none. Search and a pack return cards; a card built from ingested
    external text is wrapped over the app's whole tag vocabulary (`SEC-08`).
11. `MCP-11` · **Write tools take explicit parameters, never free-text
    instructions,** and never write content echoed from another tool's output
    rather than supplied by the user. **Authored text arrives in arguments:**
    a reply, message, draft or profile text is an input the host supplies,
    never a product of the app's model and never recorded as the user's own
    typed input.
14. `MCP-14` · [advice] **No long-running work in a call:** enqueue and return a
    handle; a second capability reports status.
15. `MCP-15` · **Parity holds among the surfaces that share the app's model
    and the app's confirmation; on `mcp` the host holds both.** None is owed
    across that line, and no test requires it. An action offered on `mcp`
    completes on `mcp`, by the call or by the host's approval, never by a
    click in the app or a link to it; one that needs the app's click is
    absent from `mcp` whole (`confirmed_by: "app"`). No `mcp` tool records
    an act for a later click in the app: a tool that stages, proposes or
    queues another capability's input for an app confirmation is that
    confirmation by a link, and is refused by review. Staging (`CAP-30c`,
    `SEC-21b`) serves only callers no person approved: an app's own agent
    turn and a cloud agent. A capability that
    declares `inference` or `learning` cannot run unchanged for the host: the
    host gets a separate capability under `MCP-11`, never the app's model
    behind a tool. The derivation is `CAP-15`.

## Transport and authorization

These follow the MCP authorization specification at the revisions
`MCP-23` negotiates; a disagreement is a defect here.

16. `MCP-16` · **HTTPS only, development and private networks included.**
    Local satisfies this with a locally trusted certificate or
    a tunnel hostname
    (`guides/environments.md` "Connecting a real external client"); the one
    `http` URI allowed is a native client's loopback redirect (`JWT-16`),
    a listener on the client's machine, not a server.
    - **16a.** **Every resource of an environment manifest is `https`.**
    - **16b.** `Origin` is held to an exact allowlist on every request, a
      mismatch refused `403`; a request with none passes.
    - **16c.** **Behind an ingress that terminates HTTPS, exactly one
      `X-Forwarded-Proto: https` from a trusted hop meets it.** Config
      refuses a server key beside an ingress declaration, and an ingress
      with no trusted hop (`ingressTerminatedTls`).
17. `MCP-17` · [advice] **Publish protected resource metadata** at
    `/.well-known/oauth-protected-resource`, unauthenticated, naming this
    server's canonical resource URI and the kernel in `authorization_servers`.
    Generate it from config (`protectedResourceMetadata`).
20. `MCP-20` · **A session id is never authentication.** Where the transport
    uses one (`sessions`), it comes from a cryptographic random source, is
    bound to the verified principal at creation and checked against the
    request's principal on every use. One with no token gets `MCP-06`'s `401`.
21. `MCP-21` · **Client registration is closed.** No open dynamic
    registration: pre-register clients, or accept client metadata documents
    from allowlisted origins, and record which in
    `guides/platform-adapters.md`. An origin may hold one allowlist entry per
    app, each naming that app's resource and audience; the request's
    `resource` (RFC 8707) chooses the entry: `/authorize` refuses a request
    naming none `invalid_target` when the origin holds several, and `/token`
    may omit it, keeping the code's or the refresh token's app, or name a URI
    beneath that app's resource on its origin, such as the server URL, that
    is no listed audience; the token is minted for the bound app either
    way. An entry that
    lists exact client_id URLs admits only those, and an origin's entries all
    list them or none does. An entry that sets `identity_assertion: true`
    also takes the identity-assertion grant (`JWT-16`) from its clients;
    any other entry refuses it. Registrations are per environment
    (`WF-21`): a client registered in one is unknown in another.
    - **21a.** **What a manifest registers holds to `WF-21a`.**
22. `MCP-22` · [advice] **Map failures to JSON-RPC by this table, the envelope in
    `error.data`.** Every other refusal (invalid arguments, conflict, lock,
    rate limit) is an `isError` tool result carrying the envelope (`ERR-06`)
    as JSON in its text content, so the model reads it and corrects the call.
    It sends no `structuredContent`: a client checks that against the tool's
    output schema, which a refusal never fits.

    | Failure | JSON-RPC code | Envelope code |
    |---|---|---|
    | Unparseable body | -32700 | `bad_request` |
    | Malformed request | -32600 | `bad_request` |
    | Unknown tool or method | -32601 | `not_found` |
    | Requested row missing | -32002 | `not_found` |
    | Scope denied | -32603 | `forbidden` |
    | Internal fault | -32603 | `internal_error` |

    Never -32601 for a missing row (agents switch tools on it), never -32001
    (the SDK's request timeout, which a client may retry), and never the
    envelope code `internal_error` for an expected failure.
23. `MCP-23` · [advice] **Negotiate the protocol version; never pin it by hand.** Echo
    a supported `protocolVersion`, else answer the latest; refuse `400` an
    unsupported `MCP-Protocol-Version` header. The pinned SDK does all three,
    `2024-10-07` through `2025-11-25` (`packages/capability/test/mcp-protocol.test.ts`).
24. `MCP-24` · [advice] **A client connection is bound to the server URL.** Changing an
    app's hostname makes every user re-add the server; follow
    `guides/new-app-runsheet.md` "Changing an app's host".

Calling a third party on a person's behalf is a separate flow
(`connectors.md`); never merge the two.

## The app's own agent

An app's own agent is its model client running a tool loop over the app's
capabilities for a signed-in user, one agent turn per user message. The
tools it is offered are capabilities, run through the one pipeline
(`MCP-08`). Rationale and measurements: `guides/agent.md`.

A cloud agent's agent task is this loop made durable (`ARCH-21c`) and
bounded by its envelope (`IDN-14`), so `MCP-25` to `MCP-32` bind it. An external harness plugs into the same interface and acts
only through the pipeline.

25. `MCP-25` · **A model reads only the names of tools it is offered.** The
    agent's prompt, and every description and schema description of a tool
    it is offered, name a tool only where that tool is offered to the same
    caller in the same turn, under every scope set the turn can run with,
    and never by pattern (`withdraw_*`) or placeholder. An act the caller
    reaches by other means (a click in the app, a host's own tool) is named
    in words. `checkToolNames` holds the `mcp` descriptions: a named tool
    is on `mcp` and, under each scope set the app declares a caller holds,
    offered wherever the naming tool is. For the app's own
    agent, a test runs `toolNameFindings` over the prompt and the offered
    descriptions under each scope set (`templates/agent-tool-names.test.ts`).
26. `MCP-26` · **An unknown tool name is refused closed-world, and logged.** A
    tool call naming a tool the turn was not offered, registered or not,
    runs nothing and matches nothing by similarity: the model gets a tool
    result saying no such tool ran, and the app logs it as
    `agent_tool_refused` with `turn_id`, `round` and a fixed `reason`
    (`unregistered` or `unoffered`). The name rides the line only when it
    matches `MCP-02`'s name shape, because it is model output (`OBS-09`).
27. `MCP-27` · [advice] **An agent tool loop answers in prose.** A request
    that offers tools sets no structured output format on the answer; where
    the app needs fields from the turn, a finishing tool carries them.
28. `MCP-28` · **A ref lives only in what the model reads.** The agent
    projection may show the model a ref for a long external id: a fixed
    prefix and a digest of the id, never a counter, so one id renders the
    same bytes every turn. The turn expands each ref it issued back to its
    id in the model's tool input before the call reaches the pipeline; no
    capability, surface, log line or stored row sees a ref. Any other string passes
    through unchanged, so only an id the turn showed resolves (`SEC-21a`).
    An id inside a link stays whole, and a ref stays bound to the first id
    that issued it: a second id with the same digest stays whole. `packages/capability` ships the shortener.
29. `MCP-29` · **The prompt prefix is ordered segments of deterministic
    bytes.** Tools, then system text, then messages, cut into runs that each
    change at their own pace, each ending on a cache breakpoint, never more
    than the model provider allows (`guides/platform-adapters.md` "Model
    provider"). Each byte is a function of the inputs: rows sorted, one
    format per value, no counter. The clock rides every turn's opening user
    message, never the prefix: weekday, date, local time and IANA zone,
    from `nowLine`. The app's test runs `cacheBreakpointFindings` and
    `prefixDeterminismFindings` over its own builder
    (`templates/agent-prompt-prefix.test.ts`).
30. `MCP-30` · **A context index is the app's one fixed read, whole or
    absent.** At context assembly the agent may read one through a list
    capability, invoked through the pipeline under the turn's authority and
    admission, beside the page read and under a short wait. A read that
    fails, is refused or unoffered, outruns its wait or needs a second page
    leaves the index out, never partial. Each row is one deterministic line
    of what staging needs, with others' text wrapped (`SEC-08`), on the last
    segment. The system text says: stage directly from an index row, read
    before any change, and never say a target does not exist without a read
    covering where it would be. The app's code makes the read once per turn
    and the model cannot repeat it, so it is not charged to any bound on the
    model's own tool calls. `packages/capability` ships the reader;
    `OBS-05j` logs its outcome.
31. `MCP-31` · **A turn at a bound answers.** The round at `max_rounds` is
    sent with no tools (`tool_choice: none`) and a closing note, and a tool
    proposed on it never runs. A turn at any bound says what it did and what
    remains, never an error state (`templates/agent-bound-reply.test.ts`).
32. `MCP-32` · **A partial set says so.** A tool result that is not the
    whole set says so and carries its cursor; an act over a set stages only
    from a complete read.

## File intake

A file only the person's chat holds reaches a capability without its bytes
passing through a tool call. An app opts in by declaring an upload tool with
`defineFileIntake`; an app that declares none serves no upload route and
holds no ticket table.

33. `MCP-33` · **A file arrives by an upload ticket or a host file link, and
    a capability takes it by a file reference.**
    - **33a.** **The upload tool** (`SEC-29a`, `CAP-15`(a)) takes the file's
      name, size, type and SHA-256 and answers its file reference, the
      app's own upload URL with `PUT` and its headers, the expiry, a
      command template and a network hint. Its description carries
      `UPLOAD_TOOL_TEXT`: measure the file in the host's code sandbox, run
      the command there with `<path>` replaced, never put the bytes in a
      tool call. The template carries a `<path>` placeholder, never the
      model's file name or a host path. The network hint names the app's
      exact host to add to the AI app's allowed egress domains, never
      suggests allowing all domains, and says in one sentence that the
      person can instead attach the file on the record's page in the app.
      Where the app configures direct upload and the declared size is
      above its threshold (4 MiB by default), the template makes two
      requests: a bodiless `PUT` to the upload URL, whose `307` names the
      store's link (`curl -w '%{redirect_url}'`), then the body with every
      header the store requires to that link, so the bytes never pass
      through the app. The upload URL is still the app's own.
    - **33b.** **The upload route** checks the body against the ticket:
      size (`413` over, `422` short), SHA-256 (`422`) and the sniffed type
      against the kind's allowlist and the declared type (`415`,
      `SEC-23`). A used or expired ticket is `410 gone`. One unit spends
      the ticket and stores the file through the app's store port; a
      refused body spends it too. For a direct ticket the route checks only
      that the ticket is live, never reads the body, and answers `307` with
      the presigned PUT as `Location` and `Cache-Control: no-store`; the
      store holds the body to what that PUT signs (`SEC-29a`).
    - **33c.** **A consuming capability declares `fileRef(kind)`**, the
      field `{ file_ref, file_name, size_bytes }`, so the host's approval of
      the call shows what is attached, and resolves it with
      `intake.resolve`. A reference another principal uploaded, of another
      kind, not yet uploaded or unattached for 24 hours is `404
      not_found`; a name or size that differs from the stored file is `422
      invalid_input`. The first resolve attaches it. The first resolve of a
      direct ticket inspects the object at `<key_prefix><file_ref>`:
      absent is `404 not_found`; another length (`422`), or a sniffed type
      off the kind's allowlist or not the declared one, or an object stored
      with a `Content-Encoding` other than `identity` (`415`), refuses the
      ticket and removes the object; otherwise one unit spends the ticket,
      adopts the object through the store port and attaches it. An unspent
      direct ticket resolves up to 24 hours past its expiry, and prune
      removes the object of one that lapsed.
    - **33d.** **A host file link.** A `fileRef(kind, { host_file: true })`
      field also takes the host's `{ download_url, file_id }`. Where the app
      configures host file origins, the tool lists such top-level fields in
      `_meta["openai/fileParams"]`, and resolve fetches only on the agent
      surface, only from an exact configured https origin with no
      credentials in the URL, following no redirect, without retry, under
      the kind's size cap and a 30-second deadline; the bytes then take
      33b's checks and become an attached file reference.

## Asking the person

An app's agent asks the person for what a turn needs (a choice among
records, a date, a few values, a yes or no) through an interaction tool, and
the person answers on an interaction surface the app draws. The core ships
the framework and four interactions written with it: `ask_choice`,
`ask_date`, `ask_fields` and `ask_confirm`. An app adds its own with
`defineInteraction`, draws its own cards with `defineCatalogComponent`
(`DSN-30`), and gives a staged act its own card, actions and field kinds;
all take the same path as the built-ins, with no core change (`MCP-37`).
How to ask well: `guides/agent.md` "Asking the person".

34. `MCP-34` · **The model asks through an interaction tool and never writes
    the surface.**
    - **34a.** **An interaction tool's input holds refs and a short plain
      question.** A ref is a record id the app showed in that conversation;
      the input takes no record or option label, markup or URL. A field
      label is short plain model text, shown as text. The server composes
      the A2UI surface from the call and the app's own records: an option's label
      and every value a card shows come from the records the app reads for
      those refs, and the question is shown as plain text. A ref the app did
      not show is refused (`SEC-21a`).
    - **34b.** **The turn ends waiting on the person.** Their next message
      in that conversation supersedes the open interaction. Their answer
      resumes the turn as the tool's typed result, and an act that turn
      proposes waits on a confirmation, since an answer carries no words of
      theirs (`SEC-21b`).
    - **34c.** **A staged act's surface is composed from the staged record**:
      its title, consequence and one preview line per change, never model
      text. Its confirm path is the staged act's own (`SEC-21e`).
35. `MCP-35` · **The action path takes an answer only against the record the
    server stored when it issued the surface.** It accepts one message, the
    A2UI 1.0 renderer `action`, and reads its context, never the client's copy
    of the surface:
    - **35a.** A surface id the server never issued, or issued to another
      subject, is `404 not_found`; a superseded one is `410 superseded` and
      an expired one `410 expired`.
    - **35b.** A key the surface did not bind, an option key it did not
      issue, or a ref outside the record's issued refs is `422
      invalid_input`, checked before the interaction's own answer schema
      runs; a value that schema refuses is `422` with the schema's code.
    - **35c.** The first answer wins in one conditional write. The same
      answer again replays the stored result and resumes nothing; a
      different one is `409 conflict`.
    - **35d.** The runtime role writes only the answer's own columns of the
      stored record.
36. `MCP-36` · **A person adjusts a staged act only through the fields its
    capability declares, and the adjusted act is staged again.** A
    capability opts fields of its input in with `defineEditableAct`, of a
    built-in kind or the app's own (`actField.custom`, `MCP-37`); the
    staged act's surface, the base card or the app's own, is then an
    interaction record that shows each declared field present in the staged
    input, seeded from it, within the catalog's bounds; a staging whose
    fields no surface holds is `422 invalid_input` when it is shown:
    - **36a.** **The edit carries field values only, read against the
      record.** A field the act did not offer, an option it did not issue or
      a value the field or the capability's own input schema refuses is `422
      invalid_input`; a caller without the capability's scope is `403
      forbidden`. The client never writes the staged row.
    - **36b.** **The adjusted act is staged through the app's own staging**:
      admitted on its records (`SEC-21a`), previewed from the new record
      (`MCP-34c`), and waiting on a confirmation. The new staging supersedes
      the old one in one conditional write, so a decision or edit on the old
      surface, an edit that lost a race to the winning one included, is
      `410 superseded`, naming the edit surface that replaced it in its
      context as `surface_id`. The edit record is answered once
      (`MCP-35c`).
    - **36c.** **A confirm runs what its preview showed.** While a
      staging's edit record is open, its decision comes from that surface:
      an approve that does not carry every field value the staging was
      composed with, unchanged, is `409 conflict`, and so is an approve of
      the plain surface or a confirm by the staging's id alone. The two-step
      confirm of an irreversible act stays on the new staging.
37. `MCP-37` · **The interaction framework's boundary.** The core holds the
    A2UI wire format at its pinned version; the catalog and renderer
    definition API, with its safe prop types and the hard ceilings (20,000
    characters of text, 1,000 list items or keys, 1,000 characters per item,
    and for a structured value 8 levels deep and 200,000 characters
    serialized); the store of issued surfaces and the action path's checks;
    the turn's pause and resume; the staged act's decision and edit record,
    for the base card or an app's own card; the base components and Carbon
    renderers; and the four built-in interactions. Everything else is the
    app's, built in its own repository with `defineCatalogComponent`,
    `defineSurfaceRenderer`, `defineInteraction`, its own staged-act card
    and `actField.custom`, whose value is any JSON the app's schema takes
    within the ceilings; a value sent past one is `422 invalid_input` with
    the issue code `too_big`. The
    core changes only for a defect, an extension point an app cannot build
    without, or an A2UI version upgrade the director chooses.
    - **37a.** **An app action is checked against the surface, never the
      act.** A card declares the app actions its buttons send beside approve
      and deny; one it did not declare is `422 action_not_declared`. An app
      action is accepted on any surface still issued to that subject,
      including one already approved, and the core never runs the act: the
      app's own route decides what it does.
    - **37b.** **The core's checks are a floor.** The app's confirm path may
      refuse an approve for reasons of its own.
    - **37c.** **A superseded surface is `410 superseded` and an expired one
      `410 expired`**, on the interaction, edit and decision paths alike.
    - **37d.** **A staged act is decided through the app's own action route,
      with no paused turn.** An app keeps a card answerable past its turn by
      issuing it in a context of its own, such as one per staging, with its
      own ttl, so a later ask in the conversation does not supersede it.
      The lapse `SEC-21d` sets for an act staged on ingested content stays
      the app's to keep.

## The live catalog

A host may keep the tool list it fetched for up to a day and ignore
`list_changed`, so a tool added since stays out of its reach.

38. `MCP-38` · [advice] **Turn on `liveCatalog` where tools change faster than
    hosts refresh.** Every tool stays listed natively, and three fixed tools
    join them: `<app>_find_tools` (the caller's current catalog, filtered as
    `MCP-07` filters `tools/list`, with each tool's dispatcher),
    `<app>_run_read` and `<app>_run_write`, whose names, schemas and
    annotations never depend on the registry. A runner admits a tool only
    when the annotations it projects are no worse than the runner's own
    (`MCP-03`): `run_read` takes reads, external reads included;
    `run_write` takes writes that are neither destructive, nor
    `invokes_destructive`, nor `external`. Those, and a tool carrying host
    file parameters (`MCP-33`), stay native-only, so the host's
    confirmation still names the act; a new one reaches people when the
    host's copy turns over. A runner runs its tool through the one pipeline
    (`MCP-08`), authorized, validated and audited as that capability. An
    unknown-tool or `invalid_input` refusal names `find_tools` with the
    catalog on, and a connector refresh with it off. `mountMcp` refuses a
    capability whose tool name is one of the three. The three are served on
    the external agent surface only, never offered to the app's own agent.

## Versioning

Tools carry no version: a tool follows its capability (`API-15` tier 3,
`CAP-24`). An addition moves the registry digest (`AUD-06c`).
