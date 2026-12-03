# Design contract

> Tier 1 contract · Status: stable
> Governs: a UI, component, the design system, responsive layout, or
> user-visible state; the interaction catalog an agent's surface draws from
> Paths: `**/ui/**`

Procedure: `guides/design-system-runsheet.md`; rationale: its "Rule
rationale".

## Hard rules

1. `DSN-01` · **Tokens are the single source of truth:** Carbon v11's own
   (`@carbon/styles` Sass tokens and their `--cds-*` properties). Never an
   inline hex, font size, or spacing step; never a local redefinition. A token
   Carbon lacks is authored in the format of `templates/tokens.example.json`
   and recorded with what Carbon lacks: this platform's in
   `packages/design-system/`, listed in `GUIDE.md` "Deviations"; an adopter's
   in its own UI code, listed in its `doctrine-local/deviations.md`.
2. `DSN-02` · [advice] **Read `packages/design-system/GUIDE.md` before UI work**, with
   Carbon's usage guidance and Storybook beside it.
3. `DSN-03` · [advice] **Import the design system through the workspace package**,
   never copy values. `packages/design-system/` sets theme and fonts and
   declares `@carbon/react` a peer; the adopter installs Carbon at or above
   that floor, once for all its apps.
4. `DSN-04` · [advice] **Every app follows the system, the kernel's operator console,
   sign-in and consent screens included; a visual-language exception (color,
   type, spacing, component style) is enumerated under "Exceptions", never
   inferred**, with its reason. Information display (`DSN-07`, `DSN-08`,
   `DSN-13`) takes none.
6. `DSN-06` · [advice] **When the guide and your instinct disagree, the guide
   wins.**
7. `DSN-07` · **Never render a machine identifier as human-facing text** (in
   pickers, chips, cells, toasts, empty states, notifications, or outbound
   email). Render the human-readable field; an id-valued select maps value →
   label at the display site, and every enum reaching the interface goes
   through a label map. Exception: a diagnostic surface (the audit console, an
   error state's correlation id) shows it truncated with a copy affordance,
   through `DiagnosticIdentifier`.
8. `DSN-08` · [advice] **No page-title kickers** (the small uppercase label above a page
   heading). Section labels inside content, field and group
   labels, and breadcrumbs as real links are fine; a back link is never styled
   as a kicker.
9. `DSN-09` · [advice] **Every state is designed:** loading, empty, error,
   permission-denied, frozen (`423 locked`, `AUTHZ-08`) and over the limit
   (`429 rate_limited`, `CAP-17`, `API-17`). Render them with `ScreenState`,
   mapped by error code (`ERR-03`); a hand-rolled state is a defect.
   - Empty says what would be here and how to create the first one.
   - Error shows the correlation id.
   - Frozen says the operation is paused and retrying will not help.
   - Over the limit says when to retry, from `Retry-After`. It is
     `rate_limited` alone: a reached spend cap (`429 spend_cap_reached`,
     `CAP-18`) renders the error state with the refusal's detail, or the
     app's own wording for it.
   - Neither frozen nor over the limit reads as the caller's mistake.
10. `DSN-10` · [advice] **The interface holds no business logic.** It calls
    capabilities through the app's API (`api.md`). A validation rule only the
    UI enforces is not a rule.
11. `DSN-11` · [advice] **A borrowed design system must permit redistribution**, for
    styles, assets and icons as well as component code: read each package's
    license. Carbon is Apache 2.0, IBM Plex SIL OFL.
12. `DSN-12` · [advice] **Density is a token, not an exception.** Executive and
    operator surfaces share one palette, type scale and component set and
    differ only in density, through Carbon's own mechanism: component size
    props (`xs`–`xl`), the `body-compact` and `heading-compact` type tokens,
    and the `@carbon/styles` layout density utilities. No platform-built
    density axis.
13. `DSN-13` · [advice] **Disclose agent action where the reader meets the result**, not
    in settings or a footnote. The label says what the agent did. It opens onto
    the reasoning alone, never a repeat of the label; where the reasoning rests on
    web pages, they follow it as links (http and https only), and the reasoning
    opens onto the audit record: a control that copies the audit id, the id itself not shown
    (`DSN-07`), beside the console's record link where a console is configured.
    Use `AgentLabel` and `AgentDisclosure` (built on Carbon's `AILabel`); never
    re-implement them.
14. `DSN-14` · **Build on Carbon, not beside it.** Screens use `@carbon/react`
    components, Carbon's `Grid` and `Column`, and Carbon tokens. An in-house
    component only where Carbon ships nothing for the job, built from Carbon
    components, Carbon tokens and Carbon Sass (`@carbon/react/scss/*`). This
    platform's lives in `packages/design-system/`, listed in `GUIDE.md`
    "Deviations"; an adopter's lives in its own UI code, listed with what
    Carbon lacks in its `doctrine-local/deviations.md`. Never restyle a Carbon
    component to look different.
    Carbon's and Storybook's telemetry stay disabled (`GUIDE.md` "Telemetry").
15. `DSN-15` · **The page shows outcomes and the user's own choices, never
    system mechanics.** No freshness stamp, sync state, retry count,
    re-check button or provider error text: the system refreshes and
    retries by itself, and a failure the user must act on reads as what
    they can do. A mechanic appears at most in a tooltip. A spec line that
    shows system state is a finding before approval. Each error code
    renders a sentence for the person in place of the raw `problem.detail`, and a version
    conflict offers to re-read and confirm again (`CAP-22`). Lint:
    `no-raw-problem-detail`.
16. `DSN-16` · [advice] **A two-step confirm stays in place and ignores clicks
    for a short guard** after it arms, so a double click never confirms.
    Use the design system's two-step control.
17. `DSN-17` · [advice] **A new card, toast or confirmation reuses the app's
    existing component** for the job, never a second look for the same thing.
18. `DSN-18` · **An SPA stays current through
    `@yourfriendaaron/design-system/live`**, its own entry: a TanStack Query
    app through `LiveProvider`, TanStack Query a peer dependency, and any
    other data layer through `createLiveClient` and its `LiveQueryClient`
    slice. A query key starts with its `resource_type`, the convention a
    changed type invalidates by. A visible page reads
    `list_changes` every 10 s, jittered up to 2 s, on becoming visible, on
    regaining network and after its own writes; a changed type invalidates the
    queries keyed on it, which refetch through the API; a hidden page reads
    nothing. A different `Actionspace-Build` (`API-20`) schedules one reload:
    at once when idle 30 s with no dirty form, else at the next navigation or
    after save; a 426 (`ERR-14`) reloads at once after rescuing drafts. A
    failed lazy chunk (`vite:preloadError`) reloads once under a 60 s
    cooldown. Every reload waits a random 0-10 s, a 426 none. `useDraft(formId)`
    snapshots a dirty form's input to `sessionStorage`, never `localStorage`
    or a server, restores it after, then clears it, never a password field or
    `data-no-draft`. No service worker; nothing shows (`DSN-15`). Vitest tests
    with fake timers hold it.
    - **18a.** **The host revalidates a page's HTML on every load and serves
      previous builds' hashed assets for at least 24 hours after a deploy.**
      Neither the browser nor an edge cache answers for the HTML without
      asking the origin, so a reload fetches the new build, and a tab still
      on an older build loads its lazy chunks. It binds by its text, with no
      check in the core (`SCOPE-07`); each host's way is in
      `guides/platform-adapters.md` "Hosting platform".
19. `DSN-19` · **A keystroke renders only its field's subtree.** Typed text
    lives in the field or a store only the field subscribes to
    (`createFieldStore`), never in the frame or a context value built in
    render. Each text field in the frame has a render-cost test
    (`templates/ui-render-cost.test.tsx`). Lint: `react-hooks`,
    `no-constructed-context-value`.
20. `DSN-20` · **Every UI read has a deadline and is aborted when
    superseded.** It goes through the read path (`DSN-18`), which joins a
    default timeout to the caller's signal; no effect fetches. A poll is
    `pollWhenVisible`: on failure it waits a random draw up to its capped
    backoff, and waits out `Retry-After` up to the same cap. Lint:
    `fetch-with-deadline`, `no-effect-fetch`.
21. `DSN-21` · **Every screen fits 320 and 375 px with no horizontal
    scroll.** Floating layers stack by the layer tokens (dock, then drawer,
    then toast); a full-screen layer locks the scroll behind it
    (`useScrollLock`); the viewport meta carries
    `interactive-widget=resizes-content`. `expectNoSideScroll` runs at
    375 px on every story; check: `viewport-meta`.
22. `DSN-22` · **Motion honours `prefers-reduced-motion`, and nothing shifts
    the layout.** A loading state takes its loaded height and a field
    reserves its helper line. A reduced-motion Playwright test and
    `expectNoLayoutShift` hold it. Lint: `no-playwright-sleep`.
23. `DSN-23` · **Every screen and state passes axe at WCAG 2.1 AA in every
    theme.** Each page spec calls `expectNoAxeViolations`; check:
    `page-spec-axe`.
24. `DSN-24` · **Focus moves after the commit that renders its target**
    (`useFocusOnceRendered`). An app has one polite announcer
    (`AnnouncerProvider`); a toast is `aria-live="off"` and announces
    through it. Lint: `no-raf-focus`.
25. `DSN-25` · **Submit never drops text typed but not committed in a token
    field:** `TokenInput` commits it or refuses the submit with the text
    flagged inline.
26. `DSN-26` · **A time a person reads renders in their stored IANA zone**
    (`formatInZone`); a range across a clock change names each zone it
    spans. Lint: `no-zoneless-time-format`.
27. `DSN-27` · **External text renders through `ExternalText`, agent prose
    through `AgentProse`.** The first strips the `SEC-08a` wrapper to plain
    text; the second renders a safe subset as elements, never HTML. Lint:
    `no-untrusted-note-render`.
28. `DSN-28` · **An app holds a first-load JavaScript budget:** its entry
    and preloads, gzipped at level 9, stay under its recorded
    ceiling, and each lazy page keeps its own chunk
    (`templates/ui-bundle.test.ts`).
29. `DSN-29` · **A pointer act draws no focus ring;** `:focus-visible` and
    text fields keep Carbon's (WCAG 2.4.7), and an app rings only
    `:focus-visible` (`templates/pointer-focus.spec.ts`).
30. `DSN-30` · **The interaction catalog bounds what an agent's surface can
    draw.** A surface names only components its catalog holds: the base
    catalog's (`BASE_COMPONENTS`) and those the app adds with
    `defineCatalogComponent`. A component's props are the catalog's prop
    types (`prop.*`) alone: plain text, rendered as a text node, enums,
    numbers, dates, children, bindings into the answer, issued options and
    actions. A link or an image is `prop.href` or `prop.image`: a same-origin
    path, or https on a host the catalog lists. No prop takes HTML,
    markdown, a script or any other URL. An unknown component or prop, or a
    value off its type, is refused when the server composes the surface and
    again when the client renders it, by the one reader both share
    (`Catalog.read`). Every component is drawn by a renderer the app
    registers (`createRendererCatalog`), refused at load when one is
    missing, and a surface takes one press (`MCP-35`).

## Exceptions

None.
