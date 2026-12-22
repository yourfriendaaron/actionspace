# Design system guide

> The deep dive `DSN-02` points to: the
> composition rules the tokens cannot express. Carbon's published usage
> guidance and its own Storybook sit alongside it.

The design system is IBM Carbon v11, adopted whole through `@carbon/react` and
declared here as a peer the adopter installs (`DSN-03`). There is no token pipeline and no
component set of our own. What is authored in this package is the theme, the
fonts, the gap components Carbon does not ship, and the Storybook and pixel-check
loop that renders them — and it is authored once, as a configurable foundation:
an adopting system supplies its themes, its fonts, its brand assets and its
baselines as configuration, and changes no mechanism. The procedure is
`contracts/guides/design-system-runsheet.md`; the configuration seam is
[§Configuration](#configuration) below.

## Design decisions

The Stage 0 answers, set by the director.

| Decision         | Answer                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| Theme            | **White** is the product theme.                                                                 |
| Dark-mode posture| **Both themes, live now:** white and g100. Every surface follows the device and the viewer picks Light or Dark with the header's Theme control; Storybook switches them too. Every screen is seen in both. |
| Accent           | **Stock Carbon blue.** No brand accent overrides it.                                            |
| Typeface         | **IBM Plex**, Carbon's default, under the SIL Open Font License, self-hosted.                    |

**Why both themes from the start.** In v11 a theme is a switch over `--cds-*`
custom properties, so retrofitting the second theme after screens exist means
auditing every colour for contrast. Deciding it before the first screen is the
cheap moment. `DesignSystemProvider` takes a `theme` and a `config` and defaults
to the configured product theme. Every surface renders in the configuration's
light or dark theme (`themePair`) by the viewer's choice (`ThemeChoiceProvider`,
below), so no surface ships in one theme only; Storybook exposes a toolbar switch built from
`BASELINE_THEMES`, so a story is reviewed in white, g10 and g100 without a code
change. Contrast is a director's-eye check in both themes
(`contracts/guides/enforcement.md`: whether an interface is any good is not a
machine check); the mechanism that makes both themes reachable is this package.

## Configuration

The package is a mechanism; an adopting system supplies four things as
configuration, and this repository's own answers to all four are the worked
example of each. Nothing below is edited in a mechanism file.

| Input            | Where                                        | What an adopter supplies                                                       |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------------------------ |
| Themes           | `src/config.ts` (ADOPTER CONFIGURATION)      | `themes` (which are live, in order) and `productTheme` (the default). The light and dark pair every surface renders in is `themePair`'s: `productTheme` for its kind, the first listed theme of the other kind, and Carbon's `white` or `g100` for a kind the list lacks. `DesignSystemProvider` validates it at runtime — non-empty, no duplicates, a valid v11 token each, and the product theme in the list — and every story renders inside it; the axe run reads the same pair, and the Storybook toolbar and the shipped stories' baselines read `BASELINE_THEMES` (`src/stories/index.ts`), which holds it and g10. Replacing this one file re-themes a whole system. |
| Font faces       | `_fonts.config.scss` (ADOPTER CONFIGURATION) | The `@font-face` blocks the app serves from its own origin. `styles.scss` (the mechanism) imports this partial and turns Carbon's own emitter off. |
| Font files       | `fonts/`                                     | The woff2 files the faces point at, and their license text.                     |
| Story baselines  | `baselines/`, `test/visual/__screenshots__/` | The committed reference PNGs: a shipped story's in `baselines/`, one per `BASELINE_THEMES` theme; an example page story's beside its spec, one per configured theme. A story tagged `no-baseline` (`NO_BASELINE_TAG`) has none: it renders a kept story's markup. |

The mechanism is split so the arrows run one way: `src/theme-config.ts` holds
the token set, the `DesignSystemConfig` type and the validation, React-free;
`src/theme.tsx` holds `DesignSystemProvider`; `src/config.ts` is data. A
type-only edge from the data back to the provider would be a cycle, which is why
the vocabulary lives in its own module (`ARCH-01`).

**Density (`DSN-12`).** No component branches on density. Full-page density
modes are Carbon v12 work and are taken upstream when they ship rather than
built here.

**Layout is Carbon's (`DSN-14`).** `Grid` and `Column` carry the page, the UI
Shell carries the frame. No in-house layout primitives, and no CSS with raw
values: an agent assembling a screen composes components, it does not write
`margin-top: 13px`.

## Composition rules

`DSN-02` points here for what tokens cannot express. A token can say "16px"; it
cannot say "this needs more room rather than another size step". These are the
rules an agent assembling a screen should read once, then not think about again.

**The accent is for the one thing you want pressed.** Stock Carbon blue, no
brand override (Stage 0). It marks the primary action on a screen, the active
navigation item, a focus ring, a link. It never names a state: danger, warning
and success are status colours, and the accent never borrows them, because a
reader who has learned that blue means "the thing to click" is misled the first
time blue means "this failed". If two things on a screen are blue, one of them
is wrong.

**Weight before size.** A hierarchy that needs another type size usually does
not have one; Carbon's scale is fixed and the gap between two of its sizes is
not a tool. Reach for `semibold` against body weight, then for more room around
the thing, and only then for a different token. A token Carbon lacks is a
recorded departure (`DSN-01`), so the first answer is what is there with more
room around it: Carbon's spacing scale, expressed as a `Stack` gap, a
`Grid`/`Column` span, or Carbon's own component size props, never a
hand-picked number.

**A thing needs room proportional to what it is.** A page section is separated
from the next by space, not by a divider. A control sits its own height from its
neighbour. When a layout looks wrong the usual cause is not enough room rather
than a wrong value, and the fix is the next step on the scale, not a number
between two steps.

**No page-title kickers** (`DSN-08`). Put the context in the heading or in a
breadcrumb rendered as real links.

### The blocks a page is built from

The bar is IBM's own Carbon products: the
[Turbonomic entity page](https://ifdesign.com/en/winner-ranking/project/ibm-turbonomic/753094),
the [Instana observability dashboard](https://ifdesign.com/de/winner-ranking/project/ibm-instana-observability/769312),
the [Concert arena dashboard](https://aws.amazon.com/blogs/ibm-redhat/announcing-ibm-concert-saas-availability-on-aws-marketplace/)
and the [watsonx.governance home page](https://ifdesign.com/es/winner-ranking/project/ibm-watsonxgovernance/690400).
A page reaches it with four blocks, each built from Carbon's components and
tokens:

- **`PageTemplate` frames the page.** Breadcrumb, then the title with at most
  one status mark beside it, a one-line summary, the page actions at the
  right in line with the title, and the tabs with their counts. The page has
  exactly one filled button, its primary action; the others are tertiary,
  two at most.
- **`KeyNumberStrip` leads with the headline numbers.** One full-width row
  on one layer, its `StatTile` cells sharing the width. The number is
  `heading-06`, IBM Plex Light, the largest thing on the page, under its label;
  its unit and comparison are quiet secondary text; the label links to the
  records behind it.
- **`TitledTile` holds each block of content.** The layer token sets it
  apart from the page and a hairline parts its header from its body: no
  border, no shadow, no rounded box. A view switch is a small, low-contrast
  `ContentSwitcher` in the header's right, never a full-width bar, so the
  content outweighs its control. A chart's plot sits on the tile's layer.
- **One hue unless colour carries a category.** A series not cut by a
  dimension is drawn in Carbon Charts' first palette colour with no legend;
  colour enters only when it tells groups apart, with its legend, which reads
  and does not filter. Ticks stand level and whole; the axis title names the
  grain, the tile title what is counted.
- **`FilterBar` narrows every panel at once.** One row under the page
  header (`PageTemplate`'s `filters`) of Carbon's inline `Dropdown` and
  `MultiSelect` and a range `DatePicker`, all `sm`, with the page's count at
  the row's right and the applied filters read back under it as removable
  tags with "Clear filters". A change is a new question to the data source,
  never arithmetic in a component: every panel shows the new answer, and
  filters that leave nothing show one empty state in place of the panels.
- **Each panel offers the readings its data suits.** A trend tile switches
  between bars, line, area, stacked bars and its table (`MetricChart`'s
  `kinds`); a ranking or a breakdown with an order of its own is a
  `BarList`; a key number carries its trend as a `Sparkline` under it. A
  number column is right-aligned in tabular figures (`as-ds-numeric`), in
  every table.
- **Dense, on a condensed grid.** A page meant to be read all day lays its
  tiles on Carbon's condensed `Grid`, a hairline apart, with `sm` charts
  three to a row and Carbon's `xs` and `sm` table rows; a records table
  offers its row sizes in its toolbar.

The levers, in the order to reach for them: one primary action per page;
the numbers larger and lighter than the headings; quiet text for everything
that qualifies a value; layer and hairline instead of borders; the tiles on
one grid whose edges are the page header's text edges, a gutter apart in
both directions. `Dashboard` lays its panels out by these rules, so a screen that
renders one inside a `PageTemplate` tab meets them with no layout of its own.

**Nothing is styled locally.** A `cds--` class is Carbon's, and restyling it is
the defect `DSN-14` names; an inline style, a hex value, or a spacing number off
Carbon's scale is the defect `DSN-01` names. The registered lint rules
`no-arbitrary-style-value` and `no-carbon-primitive-token` find them
(`contracts/guides/enforcement.md`, "Lint rule catalog"); what they cannot
reach (a banned value through a variable, Sass and CSS files) this paragraph
still forbids.

## States

`DSN-09` requires six states on every screen, `DSN-15` adds the version
conflict, and they are shared renderings rather than per-screen work.
`ScreenState` in this package renders all seven, an error boundary maps
`ERR-03`'s `code` onto one with `stateForCode`, and a screen that hand-rolls
its own state is the defect. Per-screen cost is zero.

The state is a closed discriminated union, so the two states whose rule requires
a value cannot be constructed without it. The kinds are camelCase — `loading`,
`empty`, `denied`, `error`, `frozen`, `overLimit`, `conflict` — and
`SCREEN_STATES` is the list, exported so a boundary enumerates rather than
restates it.

**A refusal's `detail` is never the person's sentence** (`DSN-15`). It is
written for an API or model caller. A state built from a refusal carries its
`code`, and `ScreenState` renders the code's sentence (`errorSentences`,
`sentenceForCode`) in place of the detail; where the state's own copy already
says it (`frozen`, `overLimit`, `conflict`) it renders that alone. A state with
no `code` renders the app's own `detail`. **A conflict offers to re-read**: the
`conflict` state requires `onReread`, which reads the record again so the
person reviews it and confirms again (`CAP-22`); it renders the one button
`ScreenState` carries.

What each one says, and none of the six is interchangeable:

| State       | What it says                                                                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loading`   | Nothing yet, because there is nothing to say. The container (`data-state="loading"`) renders at once at the indicator's height, and Carbon's `InlineLoading`, with its live region and description, shows only once the wait has run 200 ms, so a load that settles sooner flashes nothing and the page does not jump either way. The hold is a CSS step in `styles.scss` as well as a timer, so a server render holds it unseen and `motionSettled` waits for the indicator. |
| `empty`     | What would be here, and how to create the first one. `of` names the subject ("capabilities") and `firstStep` is the sentence that creates the first one — both required. |
| `error`     | The request did not finish, and the correlation id to quote. `correlationId` is required; `null` is the one deliberate exception, for a failure with no minted id (a request that never reached a server, or a fault on the page), and the notice says so. |
| `denied`    | Access is not granted. The second line is the app's `detail`, which is who to ask (`DSN-10` keeps the package from guessing). It does not blame the reader: no "you are not allowed". |
| `frozen`    | An operator paused the operation and retrying will not help, because a freeze is somebody's deliberate act and it will be lifted.                                        |
| `overLimit` | When to retry, from the `Retry-After` seconds the response already carries. "Slow down" is not the sentence; "try again in 45 seconds" is.                               |

**The last two are not errors.** `423 locked` is a freeze the pipeline read at
step 3 and `429 rate_limited` is a per-principal limit or the batch bound
(`CAP-17`, `CAP-25`, `API-17`). Neither is the caller's mistake, so neither reads as one:
both render in Carbon's `info` tone, while `denied` and `error` render in
`error`. There is no warning tone — a warning is the other way to tell a reader
they did something wrong without using a word.

**The correlation id is a diagnostic surface, not prose** (`DSN-07`). It is
shown truncated, in mono, with a copy affordance — never woven into the sentence
and never a link label. `correlation_id` is threaded through the error
envelope and the audit row (`ERR-02`, `AUD-07`); what that buys is
`contracts/guides/design-system-runsheet.md` Stage 4.
`DiagnosticIdentifier` is that display, and it is the only place an
identifier is allowed to reach a screen.

**A notice carries no controls.** Carbon's `InlineNotification` asserts at
runtime that its text holds no interactive node and throws on one, so the copy
affordance and anything else clickable render *beneath* the notification rather
than inside it. `ScreenState` does that for you, and a screen's own line about
what failed arrives as the union's `detail` and lands there too.

**The code map lives in `error-codes.ts`.** `stateForCode` maps `forbidden` →
`denied`, `conflict` → `conflict`, `locked` → `frozen`, `rate_limited` →
`overLimit`, and every other `ERR-03` code to the generic error.
`screenStateForRefusal` turns a refusal read from the error envelope (its
`code`, `correlation_id` and `retry_after_seconds`) into the state a screen
renders: a standard code carries itself so the person reads its sentence, an
app's own code is the error state with its correlation id, and an over-limit
refusal with no seconds waits a minute. A screen that maps a refusal itself is
the defect.
`spend_cap_reached` (`CAP-18`) is one of those: a spent budget is not a request
rate, so it does not borrow the over-limit sentence; the generic error shows its
sentence, or the app words it itself. `not_found` is deliberately not a state of
its own: a 404 says "this resource is not here", which is not the empty state's
sentence, and inventing another state would widen `DSN-09` on this package's
authority. An app that keeps its own not-found page maps that code itself.

## Agent disclosure

`DSN-13` requires the interface to say where an agent generated content or took
an action, and requires the label to open onto the reasoning and the reasoning
onto the audit record. The steps are ordered, and the order is the
requirement:

1. **What was decided**, on the surface, where the reader meets the result.
   Carbon's `AILabel` sits at that point, and its text is the statement that an
   agent did the thing, at the result rather than in a settings page or a
   footnote. The popover never repeats it.
2. **Why it was decided**, one level down, in `AILabelContent`: what was read,
   what rule or tolerance applied, and what was not read. It is the popover's
   one paragraph.
3. **The sources**, between the reasoning and the audit record, only where the
   reason rests on web pages: `sources: { title, url }[]` on the reasoning. Each
   renders as a Carbon link in a list, the title as text with the host (no
   `www.`) beside it, opening in a new tab with `rel="noopener noreferrer"`.
   Only `http` and `https` render; any other scheme or an unparsable URL is
   dropped. An absent or empty list renders nothing.
4. **The audit record**, below the sources, for anyone checking the data and
   the process: a small "Copy audit id" link that writes the whole correlation
   id to the clipboard and confirms it in its own wording. The link says so
   when the copy fails ("Copy failed"), where the page has no clipboard or
   the browser refuses the write. The id is not shown,
   because the popover is prose and `DSN-07` keeps a machine identifier out of
   prose. When the app passes a configured console base, the record's link
   stands BESIDE it: a real anchor with a navigable `href`, not a button,
   because it is navigation into the audit console and a person checking
   evidence opens it in a new tab. Without a configured console the copy link
   stands alone.

`AgentDisclosure` is the label that must explain itself: its types require the
decision, the reason and the correlation id. `AgentLabel` is the indicator, and
takes the same reasoning as an optional `disclosure`, so the bare "AI" badge on
a result that already says what was done opens the same popover.

Carbon's `AILabel`, with `AILabelContent`, is the component; nothing is
re-implemented and Carbon for AI's own styling is untouched. Agent authorship
is not a warning, and styling the label as a status colour teaches readers to
dismiss it.

**Where the label sits decides whether it can grow.** A label carrying a phrase
renders Carbon's inline chip, which sizes to its text. In the flow it is held to
its container's width (`styles.scss`), wraps, and grows downward, so what
follows it starts below it at every width, and a word breaks only where the
word alone is wider than the container. Carbon's `decorator` slots (a `Tile`'s
corner, a form field's edge) are positioned over their component and reserve
room for the badge alone, so a phrase placed there lies over the content when it
wraps: a decorator takes the bare `AgentLabel`, with its `disclosure` when the
result needs explaining, and a phrase goes in the flow.

**The audit-link contract, and it is a trusted base rather than a mount path.**
`auditRecordUrl(auditConsoleBaseUrl, auditId)` in `src/audit-link.ts` builds
`<base>/audit/<id encoded>` from a console base the app supplies as
configuration. `AUD-12` makes the kernel console the only audit view, and it
need not share the app's host, so a root-relative path would bake in a
same-origin assumption the architecture does not make. **The base is validated
as trusted**: it must be an absolute `https` origin (loopback `http` allowed for
local development) with no credentials, query, fragment, `..` or
percent-encoded dot, slash or backslash (`%2e`, `%2f`, `%5c`, which decode back
into path traversal once the console reads them). Anything else
is refused with `DesignSystemRefusal` at render rather than rendered as a
plausible link pointing somewhere else — the base is configuration, and
configuration is where a mistake becomes a link the reader trusts. The record id
is appended `encodeURIComponent`'d, so it cannot escape its path segment, and
an id shown beside a link goes through `DiagnosticIdentifier`: truncated,
copyable, and whole in the URL where `DSN-07` says identifiers belong.

## Agent screens

An app's own agent shows four things a person acts on: an act waiting on
their word, a question the agent asks them, a reply that streams in, and the
change the act will make. Each
is one component, built on Carbon and this package's own pieces, and each
renders inside the app's `AnnouncerProvider`, because each speaks through
the app's one announcer (`DSN-24`). Every text prop renders as a text node
(`DSN-27`); a caller passes external text through `unwrapExternal` first.

**`ApprovalCard` holds one staged act inline, never in a modal.** `title` is
the act ("Send this reply to 3 people"), `consequence` one sentence of what
follows, `children` the preview (a `DiffView`, a list), and `approveLabel` the
act's own verb ("Send reply"): a bare "OK", "Okay", "Yes" or "Approve" is
refused, as is an empty label. `state` moves it:

- `pending` says "Nothing happens until you approve." Nothing in the card acts
  by itself: no timer and no auto-approve, ever.
- `working` disables both buttons and shows `InlineLoading` with the act.
- `failed` keeps the proposal and both buttons, with `outcome` as the error
  (`role="alert"`), so the person can try again or decline.
- `approved` and `denied` collapse to one row: the act and its `outcome`.
- `superseded` removes the buttons and says a newer version replaced it. A
  newer staging must make an older one's confirm fail, never act on the newer
  (`contracts/guides/agent.md` "Showing a staged act at once"), so the older
  card has nothing left to press.

`irreversible` puts approve behind the two-step confirm
([§Two-step confirm](#two-step-confirm)): the button holds both labels in one
cell, so it keeps its width when it arms. The announcer says "Waiting for your
approval: <title>" when a card mounts pending and the outcome when it
resolves; a card that mounts decided says nothing, and no card takes focus on
mount. When focus was in the card as its buttons go, including a button that
`working` disabled under it, it moves to the resolved row.

**`StreamingReply` shows the reply as it arrives** (`preview: "text"`,
`CAP-13`). `text` is all the text so far, rendered through `AgentProse`;
`status` is `streaming`, `complete`, `stopped` or `failed`. The reply is not
a live region, so a screen reader is never read each token: it carries
`aria-busy` while it streams, and the announcer says its edges, "Writing
<label>", "<label> complete, N words" and "<label> stopped". A failure is
`error` under the reply as a `role="alert"`. The Stop button shows while it
streams and `onStop` is given, and the partial text stays on stop and on
failure; when Stop had focus, focus moves to the reply. The caret is drawn by
`styles.scss` as a decoration with no text, takes no width, so its going
moves no line, and holds still under `prefers-reduced-motion` (`DSN-22`).

**`DiffView` shows the change before it is made.** `before`, `after` and
`label` (what changes); a summary line comes first ("3 lines added, 1
removed", or "No changes"). A changed line has a visible `+` or `-` and a
spoken "Added:" or "Removed:", so colour, the support colours' tint, is never
the only signal. An unchanged run longer than twice `context` (default
`DIFF_CONTEXT_LINES`, 3) keeps `context` lines beside each change and folds
the rest behind "Show N unchanged lines", which shows them and moves focus to
the first. Lines wrap, anywhere if they must, so the view fits 320 px
(`DSN-21`). `diffLines(before, after)` is the diff alone, a pure function
returning `{ kind: "same" | "added" | "removed", text }[]`, each run of
changes its removed lines then its added ones. It is Myers's shortest edit,
in-house; a middle needing more than a thousand edits is shown as all removed
then all added, still true and never a search that holds the page.

**`AgentSurface` draws an interaction surface** (`DSN-30`): the A2UI
messages the server composed for a question the agent asks, or for a staged
act. `messages` are read by the catalog's own reader, the one the server
composed them with, so a component or prop outside the catalog is refused
here too: the surface shows "This step could not be shown." with the code
and answers nothing. `catalog` is a `RendererCatalog`, by default
`BASE_RENDERER_CATALOG`; an app that adds components builds its own with
`createRendererCatalog(catalog, [...BASE_RENDERERS, defineSurfaceRenderer(Component, render)])`,
which refuses a component left without a renderer. A press calls `onAction`
once with the A2UI `action` message the app posts to its answer capability;
the surface then holds its controls until a new surface arrives. The base
`StagedAct` component is drawn with `ApprovalCard`. An app's own staged-act
card and field components are its renderers like any other (`MCP-37`): a
renderer sends an app action with `kit.send(props.undo)`, and the kit
refuses a name no `prop.action` of that component admits.

## Two-step confirm

A confirm that asks for a second press stays where the first press landed.
`useTwoStepConfirm(copy, { onConfirm })` drives one Carbon `Button`: spread
`buttonProps` on it and `statusProps` on a `cds--visually-hidden` element
beside it. The first press arms it and the button's text becomes
`confirmLabel`; the second press, on the same button, confirms. Nothing else
on the page appears, moves or changes size between the two presses: a confirm
that opens a new box, or moves the button, puts the second click somewhere the
first did not aim. Give both labels room for the longer one, so the button's
width does not change.

**The guard.** For `TWO_STEP_GUARD_MS` (400 ms) after arming, a press is
ignored, so a double click arms and then lands its second click inside the
guard, and deletes nothing. Holding Enter or Space presses once: the key's
repeated keydowns are swallowed. A press after the guard and inside the window
(`TWO_STEP_WINDOW_MS`, 5 s) confirms once. Escape, the button losing focus,
the window passing and the hook's `cancel()` disarm it, a press after the
window included, and the next press arms again from the start.

**Keep it.** A "Keep it" button beside the confirm backs out with
`onClick={confirm.cancel}`: a press that moves no focus (Safari's click, a
tap) never blurs the confirm, so blur alone would leave it armed. `cancel()`
moves no focus and is a no-op while disarmed. Draw Keep it from the start,
before the confirm, and never disable it: one that appears on arming moves
the page between the two presses, and one disabled while it holds focus
drops focus to the page (story `Forms/TwoStepConfirm`). While armed, the status region (`role="status"`, `aria-live="polite"`)
says `armedStatus`, so a screen reader hears that a second press is needed.

It is a hook, not a component, because the button is Carbon's (`DSN-01`): its
kind and size are the app's, and what this package adds is the timing Carbon
does not ship. `createTwoStepConfirm` is the same machine without React, for a
test that drives a clock. A new card, toast or confirmation reuses the app's
existing one rather than a second of its own.

**`expectNoDrift` holds a screen to its approved look.** In a Playwright test,
`expectNoDrift(page, "invoice-confirm")` from
`@yourfriendaaron/design-system/drift` is `toHaveScreenshot` under the pixel
check's own options (`NO_DRIFT_SCREENSHOT`: animations off, caret hidden, no
pixel allowance) against `invoice-confirm.png`, wherever the project's
`snapshotPathTemplate` puts it. Point it at the screens a prototype approved,
and at a two-step confirm before and after its first press: a confirm that
moved fails as an image diff naming the screen. Pass `mask` for regions whose
content is the data's, a date or a generated id. A drift is a soft failure: the test is marked failed and goes on, so one run names every screen that drifted; `soft: false` throws at the drift instead. The baseline is written with
`--update-snapshots` only when the approved look was meant to change, and
reviewed like the stories' baselines ([§The visual loop](#the-visual-loop)).
`test/visual/drift.spec.ts` proves it passes on the approved screen and fails
on a one-pixel move. The package declares no Playwright peer, so Playwright
never rides an install that imports only the components; `./drift` loads the
`@playwright/test` the importing test's package installs.

**`./layout` holds a screen to a phone, still motion and axe.** From
`@yourfriendaaron/design-system/layout`, beside `expectNoDrift` in a page
spec: `expectNoSideScroll(page)` fails a screen that scrolls sideways at 320
or 375 px (`widths` to choose) and names what sticks out (`DSN-21`);
`expectInViewport(locator)` fails a popover, menu or toast that crosses the
viewport's edge; `expectNoLayoutShift(page, action, budget?)` fails a change
that shifts the layout, as a loading state that does not take its loaded
height does (`DSN-22`); `expectNoAxeViolations(page, { themes? })` runs the
package's axe-core at WCAG 2.1 AA in every Carbon theme, swapping the theme
class on the provider root or calling the spec's `applyTheme` (`DSN-23`).
Each waits for `motionSettled(page)` first, as `expectNoDrift` does, so a spec
never sleeps. A sweep that captures a screen as it loads calls
`motionSettled(page, { untilLoaded: true })` first, which also waits until no
visible Carbon skeleton remains; a loading state's own spec leaves it off. `test/visual/layout.spec.ts` proves each fails on the screen it
exists to catch; the `phone`, `a11y` and `motion` projects run them over every
story. A full-screen layer calls `useScrollLock(open)` (`src/overlay.ts`), and
a floating layer stacks by `z-index: var(--as-layer-dock | -drawer | -toast)`
from `styles.scss`, never a number of its own.

## Deviations

The record `DSN-01` and `DSN-14` require: what this platform adds to Carbon, and
what it deliberately leaves to it. An in-house component is admissible only
where Carbon ships nothing for the job and is named with what Carbon lacks
(`DSN-14`). This list is the platform's own: its components live here. An
adopting system builds its own in its UI code from Carbon components, tokens
and Sass (`@carbon/react/scss/*`), never restyling a Carbon component, and
lists each in `doctrine-local/deviations.md` with what Carbon lacks; a token
Carbon lacks follows the same split (`DSN-01`).

- **`ScreenState` (`src/states.tsx`).** `DSN-09` requires six states as shared
  renderings and Carbon ships no state panel, only the pieces
  (`InlineLoading`, `InlineNotification`, typography, spacing). This composes
  them with the copy the rule fixes per state, as a closed discriminated union
  so a state missing what its rule requires cannot be constructed. Its
  sub-parts — the per-state copy table and the runtime refusal — are
  module-private and are not separate components.
- **`DiagnosticIdentifier` (`src/diagnostic-identifier.tsx`).** Carbon has no
  "truncate an identifier and offer a copy" component, and both of `DSN-07`'s
  diagnostic surfaces need exactly that: the correlation id in an error state
  and the audit record id beside an audit link. It takes its configuration —
  label, the optional audit-console route, and the display behaviour — as a
  typed seam, because an adopter configures each surface it appears on. Its
  row is a block wrapper around a horizontal `Stack`, so the copy control stays
  beside the id in any container, and the `Stack`'s `as-ds-diagnostic-identifier`
  class is the one `styles.scss` rule that centres the id on the control.
  The copy button carries the whole id as `data-cf-value`, so a page rendered
  to a string and never hydrated copies through `./diagnostic-copy`
  (`src/diagnostic-copy.ts`), a browser module with no imports that the page
  serves from its own origin as `<script type="module">`; the kernel's admin
  pages serve it at `/admin/diagnostic-copy.js`.
- **`AgentLabel` and `AgentDisclosure` (`src/disclosure.tsx`).** `DSN-13`
  requires the disclosure at the point the reader meets the result, opening
  onto the reasoning, the sources it rests on and then the audit record. Carbon ships
  `AILabel`/`AILabelContent` but not the platform's ordering or the audit
  record's copy link, so this is the thin composition of both rather than a
  re-implementation. `styles.scss` holds two rules for it: `as-ds-agent-label`
  keeps the chip within its container's width, and `as-ds-audit-copy` applies
  Carbon's own button reset to the `Link` rendered as a `button`.
- **`DesignSystemProvider` (`src/theme.tsx`) and the seam beside it
  (`src/theme-config.ts`).** Every screen renders inside a theme root, and
  Carbon's `GlobalTheme` (context only) plus `Theme` (the class on a real
  element) do not compose themselves. The provider composes them, paints
  `--cds-background` through `styles.scss`, and validates the adopter's theme
  configuration at runtime. The token set and the validator are a React-free
  module so the adopter's `src/config.ts` can import the type without a cycle.
- **`auditRecordUrl` (`src/audit-link.ts`).** Authored surface rather than a
  component: `DSN-13` needs the audit link to have one URL shape, `AUD-12`
  makes the console cross-host, and nothing in this template ships a console
  path to import. It takes the console base as configuration and validates it
  as trusted. §Agent disclosure records the contract it enforces.
- **`MetricChart` (`src/metric-chart.tsx`).** Carbon Charts
  (`@carbon/charts-react`, Apache 2.0) draws the line and the bars; what it
  lacks is a table a keyboard or screen reader can walk beside the chart (its
  toolbar's table is a modal, turned off here) and any reading of a metric's
  output. This composes the chart with Carbon's `DataTable` behind a
  `ContentSwitcher`, both views reading one set of rows (`src/metric-rows.ts`),
  so the table carries the chart's numbers. It is a `TitledTile` with the
  switch, size `sm` and low-contrast, at its header's right; the chart is 16rem
  high (12rem at `size="sm"`) and draws one hue with no legend unless a
  dimension cuts the series. `kinds` offers several readings by name (bars,
  line, area, stacked bars) before the table, and a changed `kind` is drawn
  unless the reader is on the table; a label two dimension values share is
  numbered from the second on, since the chart groups by it; `dimension.tone` draws a status
  dimension in Carbon's support colours (`TONE_COLOR`) instead of the
  categorical palette; `format` prints the axis and the table as the page
  prints its numbers (`Intl.NumberFormat` options, a compact currency). A
  series with more buckets than its labels fit (a 60-day daily series) thins
  the bottom axis's labels to the chart's measured width and relabels on a
  resize: a daily axis labels every day, every other day, each week, each
  fortnight or each four weeks, a monthly one each month, two, three, six or
  twelve, and the year stays on the first label and where it turns. Carbon
  Charts' `ticks.number` acts only on a linear or time axis, so the chart
  passes the labels it keeps as the axis's `ticks.values`. Every bucket keeps
  its bar or point and tooltip, the table keeps every row, and no prop or app
  CSS sets the density. The tooltip names its value row by the metric's label
  and its group row by the dimension's name, shows the moment a mark is
  hovered, and drops the swatch row on a series no dimension cuts; Carbon
  names the value row by the left axis's title, so the left axis carries the
  label with its title text hidden. Carbon Charts writes the tooltip, the
  legend and the axis titles as HTML, so the chart escapes every label it
  hands them (the metric's label, the dimension's name and each value's
  label) and turns off Carbon's cut at 16 characters, which counts the
  escaped text: a label shows whole, as the text it is, and markup in one a
  user wrote draws no element. The
  switch sizes to its labels (`.as-ds-tile__aside` in `styles.scss`), as
  Carbon's own buttons stretch to the switcher's width. The
  chart's theme is the Carbon theme in context, and its plot sits on the tile's
  layer: `charts.scss` sets Carbon Charts' own `--cds-grid-bg` token to
  `--cds-layer-01` inside a `MetricChart`, so no plot box shows inside the tile. The states are `ScreenState`. A screen that draws a
  `MetricChart` imports the charts entry after `styles.scss`
  (`import "@yourfriendaaron/design-system/charts.scss"`); without it the chart
  renders unstyled. An app built by `buildAppUi` carries it by default and
  leaves it out with `charts: false`. `charts.scss` `@use`s Carbon Charts' prebuilt stylesheet,
  whose every rule is scoped under its chart holder and which carries no font
  face or remote URL. It is opt-in because it adds 231,877 bytes of compressed
  CSS (21,554 gzipped) to the 1,252,448 (117,347 gzipped) `styles.scss` compiles
  to, nearly a fifth again that an app with no chart would carry for nothing, and
  because an app's own Sass importer then never resolves
  `@carbon/charts-react/styles` unless the app draws a chart.
- **`Calendar` (`src/calendar/`, the `./calendar` entry).** Carbon ships no
  calendar. This one is FullCalendar 7 (`@fullcalendar/react`, MIT) with its
  forma theme, whose variables and type sizes `calendar.scss` maps to Carbon
  tokens, so it follows the theme in context, light or dark. It offers day,
  work-week, week and month views in that order (`views` narrows them; with
  one the switcher is not drawn) and opens on `defaultView`, the month when
  none is given; a work week that would hide today opens as the week. The
  toolbar holds Today (tooltip "Today (t)"), previous and next named with
  their keys, the title, the view switch (a select under 42rem) and, after
  it, the app's own `toolbar` controls. `t`, `[` and `]` go to today, back and
  forward and put focus on the title; `d`, `w` and `m` switch to the day, work
  week (the week when it is not offered) and month and put focus on that
  view's control. Moving to other dates or another view runs in a transition
  and crossfades the grid, only where the reader allows motion. A time grid
  draws half-hour rows of 24 px over the working hours (`workingHours`, nine
  to five Monday to Friday when missing or unreadable) and two hours either
  side, widened to every timed event shown, so the page scrolls and the grid
  never does. A month day lists its events in time order, all-day first, up to
  `dayMaxEvents` (three) before "+N more" opens the rest; FullCalendar draws
  that popover at the end of the body, so it carries the surrounding Carbon
  theme's class and `calendar.scss` sets the colours on its own class as well
  as the calendar's; the calendar turning compact closes it. A block with room shows its title
  on up to two lines, then its time; a short block, an all-day chip and a
  month line show one line. An event's name is its words, then its day and
  time and "Repeats" for a series (`repeats`), and `color` takes one of
  Carbon's tag colours. An event's `hint` (or its title) shows at once in a
  tooltip over the event on hover and on keyboard focus, and is said in the
  event's name; the tooltip sits on the side of the event it fits, or the
  roomier one cut to that room and scrolling. It stays while the pointer rests
  on it, and goes on Escape wherever focus is, on a resize or when
  the grid draws other dates or events; the calendar sets no native `title`
  on events or on "+N more".
  A piece of an event that began in an earlier week shows "From <day>". Layers
  with no colour of their own mark their events with Carbon's categorical
  colours, in order, in every view, the agenda included, and the legend is
  the key; `layersLabel` names it ("Activity"). An event with an `href` is a link (in a new tab, said
  to a screen reader, with `newTab`); any other calls `onEventSelect` (with
  the occurrence's start for an occurrence of a series), and with
  `eventPanel`, or an action a loaded feature offers for it, also opens its
  popup: a dialog beside the event, named by
  its title, that takes focus and shows the time, the `secondary` line, the
  series mark and the app's own content and actions for it. Escape and Close hand
  focus back to the event; a press elsewhere, focus moving on, other dates or
  the event leaving `events` close it. A chip is one link or one button and
  holds no actions of its own: they live in the popup. An event nothing
  answers, with no `href`, `onEventSelect`, `eventPanel` or `onEventChange`,
  is never a button, and in the grid a note that takes focus to show its hint. An event with no title
  reads "(No title)"; one with no start or end it can read, or a timed one that
  ends before it starts, is left off and reported once through `reportError`.
  The month grid keeps one tab stop, the focused day: arrows, Home, End, Page
  Up and Page Down move it, Enter on a first and then a last day selects the
  days between, Shift with an arrow extends the selection, and a pointer
  selects by click or drag. Each step is spoken through the app's one
  announcer (`useAnnounce`, `DSN-24`), so it renders inside
  `AnnouncerProvider`. Under the grid, where the skip link lands, the
  calendar names the zone its times are in and any clock change on the dates
  shown, and writes out its keys. View, date and selection are controlled
  when their props are given. Every day boundary is the team's: `timeZone`
  (an IANA zone, the `ZoneProvider`'s by default, `DSN-26`) places each event
  and today. With no `now`, a calendar left open turns to the new day within a
  minute of the team's midnight: Today, its mark and `shadePast` follow, and
  the dates shown stay where they are until the reader moves. Below 42rem of its own width the month shows a count per day
  (hidden from assistive tech, which reads the day's label) and lists the
  focused day's events under the grid (`DSN-21`). `empty` words the empty
  state; `loading` on new dates holds the grid's place and, once the wait
  runs 300 ms, shows a skeleton in the view's shape and says it is loading,
  while `loading` as the dates drawn are re-read keeps the grid and its last
  events, marked busy; `failure` (an
  error, denied, frozen or over-limit state) takes the grid's place, so an
  empty grid never stands for free time. `shadePast` tints the days before
  today. When the last read is from (`DSN-15`) is the app's, in a tooltip on
  its own `toolbar` control. FullCalendar renders under `react-dom/server`
  and hydrates without a mismatch once `now` is fixed. A screen that draws one
  imports `@yourfriendaaron/design-system/calendar.scss` after `styles.scss`;
  an app built by `buildAppUi` carries it with `calendar: true`, and draws a
  placeholder in the toolbar's and grid's shape until its chunk loads. It is
  opt-in for the same reason as `charts.scss`: an app with no calendar
  carries none of FullCalendar's CSS.

  `onRangeChange` hears the drawn days once after mount and on each change,
  with the days a step either side to fetch ahead, and `shortcuts` binds the
  calendar's keys page-wide (`j`, `k`, a letter per view, `?` for the list),
  leaving alone a key typed in a field, a menu or a dialog. Everything else
  beyond the views above is an opt-in feature, turned on by its own prop:
  recurring events (`repeat`), layers with a legend (`layers`), the agenda and
  year views (naming them in `views`), moving, resizing and creating events
  (`onEventChange`, `onCreate`), a mini month (`miniMonth`) and a second zone
  (`secondZone`). Each loads with `import()` only when its prop is given, so a
  calendar given none of them loads none of their code and draws as above;
  `research/calendar/FEATURES.md` is the contract each one meets.
- **`StatTile` (`src/stat-tile.tsx`).** Carbon ships no stat tile, no
  component for one big number with its change against the previous period.
  This composes `Tile`, Carbon's type classes and a `Tag` coloured green, red or
  gray by whether the move is good news for the metric's declared better
  direction, with the move in words beside it so colour is never the only
  signal. The number is `heading-06` (Plex Light), its unit and comparison in
  `--cds-text-secondary` (the `as-ds-quiet` class in `styles.scss`), and its
  label, above, is a Carbon `Link` when `href` names the records behind it.
  Inside a `KeyNumberStrip` it draws no `Tile` of its own. It shows the number
  and its change only: no freshness or sync text (`DSN-15`). `format` prints
  the number and its change alike (a compact currency), and `trend` takes a
  `Sparkline` of the same metric, drawn at the cell's foot so the lines of a
  strip share a baseline.
- **`Sparkline` (`src/sparkline.tsx`).** Carbon ships no sparkline. This is
  Carbon Charts' `AreaChart` with its axes, grid, legend, tooltip and toolbar
  off, 2.5rem high, in the one-colour pairing; hidden from a screen reader,
  as the number beside it and the metric's chart carry every value. A series
  cut by a dimension is refused.
- **`BarList` (`src/bar-list.tsx`).** Carbon ships no bar list, and its
  `ProgressBar` is a task's progress to a screen reader. This is a list of
  named amounts, each label a Carbon `Link` when `href` is given, its value at
  the right in tabular figures, and an SVG bar under it on
  `--cds-icon-secondary`, or Carbon's support colour for its `tone`, scaled to
  the largest item or `max`. A `target` draws one tick across every bar at
  that value, for a list measured against a goal. Items keep the caller's
  order.
- **`FilterBar` (`src/filter-bar.tsx`).** Carbon's filtering pattern names
  the parts and ships no bar that lays them out. This lays the page's own
  controls (`children`) and its `summary` in one wrapping row, and the
  `applied` filters as `DismissibleTag`s with a ghost "Clear filters" under
  it, the row drawn only when something is applied. Below `md` the controls
  fold behind one "Filters" button that counts the applied filters, so the
  key numbers stay above the fold on a phone; they open and close on a row
  of their own through `Collapse`, hidden and still mounted while
  folded, and the fields wrapper carries `data-open` while they show.
  It filters nothing.
- **`KeyNumberStrip` (`src/key-number-strip.tsx`).** Carbon ships no row of
  key numbers. This is one element on the layer token whose cells share the
  width and wrap below 15rem each, a wrapped last row filling the width; a
  strip of six or more wraps below 11rem instead, so six numbers hold one row
  at 1280 px. A cell's `trend` sits at its foot, so a row's trends line up
  whatever its change line's length. `styles.scss` lays it out, with a
  context that tells a `StatTile` it is a cell.
- **`TitledTile` (`src/titled-tile.tsx`).** Carbon's `Tile` has no header
  region, and drawing one inside its padding would restyle it (`DSN-14`).
  This is a block on `--cds-layer` with a header row (title left, an aside
  right) over its body, parted by a `--cds-border-subtle` hairline, laid out
  by `styles.scss` on Carbon's spacing scale.
- **`PageTemplate` (`src/page-template.tsx`).** Carbon's page header
  (`preview__PageHeader`) is deprecated in `@carbon/react` and continues in
  `@carbon/ibm-products`, which this package does not depend on. This
  composes `Breadcrumb`, `Heading`, `Tag`, `Button` and `Tabs` into the same
  header: crumbs, the title with an optional status mark, a quiet summary,
  the actions at the right (one primary, at most two tertiary, more refused)
  and tabs with counts; `filters` takes the page's `FilterBar` as the
  header's last row. A tab panel's content steps back over Carbon's panel
  padding (`as-ds-page__panel` in `styles.scss`), so a `Grid` in it, a
  `Dashboard`'s among them, keeps the header's left edge.
- **"What this counts" (`src/metric-provenance.tsx`), on `StatTile` and
  `MetricChart`.** Not a component of its own: Carbon's `Toggletip` beside the
  metric's label, holding the metric's definition, its owner and version,
  "Counts the <unit> you can see" or "Counts all <unit>" by the result's
  visibility, or "Counts only the records you can see" or "Counts every record"
  where its unit is empty, and "As of" the result's `as_of` in the reader's time
  zone (the components' `timeZone`). Carbon ships the toggletip and nothing that
  reads a metric's provenance; this is the one place a metric's freshness shows, as
  `DSN-15` allows a mechanic in a tooltip and nowhere else.
- **`Dashboard` (`src/dashboard.tsx`).** Carbon ships no dashboard: nothing
  that lays a set of metric panels out on its `Grid` and lets each load and
  fail alone. This takes `describe_dashboard`'s answer, one answer per panel
  (loading, a metric result or a refusal) and the screen's words per metric
  (its empty state and any dimension labels), and renders each panel as
  `StatTile`, `MetricChart` or `MetricChart`'s table view by its view. A
  panel's loading, empty, error and denied states are its own `ScreenState`,
  headed by the metric's label; a refused or failed `describe_dashboard` is the
  whole page's state, mapped by code (`screenStateForRefusal` in `error-codes.ts`).
  The tiles are the cells of one `KeyNumberStrip` across the page; the charts
  and tables follow two to a row on a wide screen, each a `TitledTile`, on one
  `Grid` with Carbon's row gap, the width of its gutter. `titled={false}` drops its own
  title and summary inside a `PageTemplate`, which carries them. It fetches and
  computes nothing (`DSN-10`); a page that draws one imports `charts.scss`.
- **`Toast` and `AnnouncerProvider` (`src/announce.tsx`).** Carbon's
  `ToastNotification` is its own `role="status"` live region, so two toasts,
  or a toast and a status line, speak over each other, and Carbon ships no app
  announcer. `AnnouncerProvider` holds the app's one polite region (Carbon's
  `cds--visually-hidden`), `useAnnounce` speaks through it, messages given
  close together said in turn, half a second each, and `Toast` is
  Carbon's toast with `aria-live="off"` that announces through it (`DSN-24`).
  Carbon's toast also appears and goes in one frame, so `Toast` moves on
  `usePresence` (`_presence.scss`): it slides up over `$duration-moderate-02`
  on the entrance curve, and on its close control or its `timeout` drops
  away over `$duration-fast-02` on the exit curve, `inert`, then unmounts
  and calls `onClose`; under reduced motion it does neither. `open`
  (`true` unless given) is the screen's own close: `open={false}` plays the
  same exit and then calls `onClose`, so a screen clearing its toast (on
  Back) keeps it mounted with `open={false}` instead of unmounting it, and
  `open` turning `true` during the exit reopens it. It runs its
  own timer, as Carbon's unmounts the toast with no exit and never pauses:
  the `timeout` stops while the pointer is over the toast or focus is
  inside it and resumes with the time it had left (WCAG 2.2.1). An
  `action` (`{ label, onClick, keepOpen? }`, an Undo) makes it Carbon's
  `ActionableNotification` in its toast form, `role="status"` and
  `aria-live="off"` like the plain one rather than Carbon's default
  `alertdialog`, which takes and traps focus, and under Carbon's
  `enableFocusWrapWithoutSentinels` flag, so no invisible sentinel joins
  the tab order. Focus never moves to it, so its announcement names the
  action after the message, "Moved the review to Thursday. Action
  available: Undo.", a full stop added to a title without one, and says so
  again when a refusal offers it again; the busy label is not announced.
  The action button is in the tab order; pressing it runs
  the action and closes the toast through the same exit before `onClose`,
  unless `keepOpen`. An `onClick` that returns a promise is the action's
  request: while it runs the toast stays open, its timeout held, and the
  button reads `busyLabel` ("Undoing…"; "Working…" unless given), marked
  `aria-disabled` rather than disabled so keyboard focus stays on it, and
  takes no second press. Resolved, the toast closes through its exit and
  announces the sentence the request resolved to, if any ("Restored.");
  rejected or thrown, the same toast turns `error`, titled "<label> did not
  go through." over the refusal's sentence, and offers the action again,
  its timeout held until the person acts or closes it. The sentence is the
  action's `refusalSentence` when it returns one (an app's own code, or a
  standard code it words its own way), else the `errorSentences` line for
  a rejection carrying an `ERR-03` `code` (an `ApiError` or any refusal
  envelope), else `internal_error`'s, which a throwing `refusalSentence`
  also reads; never the error's own text (`DSN-15`). A `SignInRedirect`
  frees the button and shows no refusal while the browser goes. A toast
  that has gone forgets its refusal, so opening it again shows its own
  message. `keepOpen` keeps the toast open once the action
  is done, its action offered again and its timeout counting afresh: the
  close control, Escape or `open={false}` closes it. Escape pressed with
  focus inside either kind of toast closes it through the same exit and
  `onClose`, as its close control does (Carbon's plain toast has no Escape
  of its own); Escape elsewhere on the page leaves it. The calendar's Undo
  toast is this `Toast`.
  `useFocusOnceRendered` (`src/focus.ts`) is the hook beside it: Carbon moves
  focus inside its own modals only.
- **`usePresence`, `RecordModal` and `RecordSidePanel` (`src/presence.ts`,
  `src/record-overlays.tsx`, `_presence.scss`).** Carbon animates a modal
  between its closed and open classes, so a modal mounted with `open`
  already true draws open in one frame, and one unmounted on close has no
  exit; Carbon's React package ships no side panel. `usePresence(value)`
  takes what an element shows, or nothing, and returns `mounted`, `shown`,
  `settled` (open and its entrance ended), `leaving`, the `value` to
  render and a `ref`: the element mounts drawn
  closed and opens on the next commit, and on nothing it stays mounted with
  its last value while every finite animation and transition on and inside
  it runs out (`getAnimations`, filtered by `awaitsAnimation` in
  `src/settling.ts`, the predicate `motionSettled` also reads, so a paused
  or scroll-driven animation never holds it), then unmounts. `{ appear: false }` draws a first render's element open at once.
  Destructure the result: `react-hooks/refs` takes an object one of whose
  members is passed as a JSX `ref` for a ref and flags `presence.shown` and
  every other read of it in render, whatever the member is named. A test
  DOM has no `getAnimations`, so the element unmounts on the commit that
  closes it; `holdAnimation(element)` from `./testing` holds it leaving
  until the test's `finish()`, in a test DOM with `document.timeline` and a
  global `DocumentTimeline` (happy-dom; jsdom has neither, so there it holds
  nothing).
  `RecordModal` is Carbon's `Modal`, every prop but `open` passed through,
  taking `value: T | null`, a `modalHeading` that may read the record and a
  body that reads it; it keeps the last record drawn, closed and `inert`,
  through Carbon's `$duration-moderate-02` exit. `RecordSidePanel` takes the
  same `value`, a `heading` read from the record (its accessible name),
  the body and `onRequestClose`: a region at the inline end on the drawer
  layer under the `AppHeader`'s real height (48px, 96px with its second tab
  row: `--as-app-header-block-size`, which `styles.scss` sets on the root
  from which rows are on the page), 30rem wide and the full width of a
  phone, sliding in and out over `$duration-moderate-02` (productive
  entrance and exit), focus moving to its heading on open, Escape and its
  close control asking to close, and focus going back to what held it when
  it closes. Under reduced motion neither moves, and `_presence.scss` also
  holds the exit fade and lift Carbon's modal keeps under that preference.
- **`Collapse` (`src/collapse.tsx`, `_presence.scss`).** Carbon's
  `Accordion` animates its own items only, so a section an app's own
  expand/collapse control opens (a record's secondary details, a filter
  row) would change height in one frame. `Collapse` takes the `id` its
  control's `aria-controls` names, `open`, and its content: the element
  stays on the page open or closed, its content stays mounted (as
  Carbon's `Accordion` keeps a closed item's, so a field keeps what was
  typed) unless `mount="open"` mounts it only while open or closing (on
  each open, fresh after a settled close, unmounted once the close settles,
  so a fold that fetches loads when opened and a reply opens empty; the
  default is `"always"`), and it grows and shrinks over Carbon's `$duration-moderate-01`,
  height and opacity together, through one grid row going from `0fr` to
  `1fr` (no measured height, so content that changes size while open is
  followed). Its content is clipped only while it opens or closes: once
  still it is marked `as-ds-collapse--settled` and unclipped, so a Carbon
  `Dropdown` or `MultiSelect` menu inside shows whole, as Carbon's open
  `Accordion` item lets it. While it closes its content stays drawn and
  `inert`, and is `hidden` when the transition ends, out of the
  accessibility tree and the tab order, and the region leaves the layout
  (`display: none`), so a `Stack`'s or grid's gap does not count a closed
  one. Open on its first render it draws open
  with no motion, and under reduced motion it changes in one frame. The
  control is the app's: a Carbon `Button` with `aria-expanded` and
  `aria-controls`.
- **`AppHeader` (`src/app-header.tsx`).** The one header every surface wears.
  Carbon's UI Shell `Header` has no brand slot for a logo beside a name, no
  second tab row and no side menu that opens with no script, so every
  adopter would write the same composition. This composes `Header`,
  `HeaderMenuButton`, `HeaderName`, `HeaderNavigation`, `HeaderMenuItem`, `HeaderMenu`,
  `HeaderGlobalBar`, `SideNav`, `SideNavItems`, `SideNavLink`,
  `SideNavHeaderItems`, `Tag` and `Button`: the logo (an `<img>` 16 px high, inverted in the dark
  themes) and the lowercase name linking home, centred as boxes, or on one
  text baseline when `brand.logoDescent` names the wordmark's descent below
  its glyph baseline (px at 16 px high, 0 to 8, kept to the half pixel as one
  of `styles.scss`'s classes, since the pages' `style-src 'self'` refuses an
  inline length); below 480px a long name ellipsizes, or with
  `compactName="hide"` (which takes a logo) is hidden from sight and kept as
  the link's accessible name, for a logo that carries the brand alone; the top tabs with Carbon's
  current-page underline and an optional count (Carbon's gray tag, or its red
  tag with `tone: "alert"`, colour only, so `countLabel` says what it means),
  an optional second tab row,
  then a marker, the surface's actions, the settings gear, the Theme control
  and Sign out (a form POST), the gear and Sign out only when the surface
  passes their paths. The Theme control is on every header, immediately
  before Sign out or last without it, so its place never changes between
  surfaces and it stays in the bar at every width: a `HeaderGlobalAction`
  labelled Theme whose icon shows the current choice (a screen, a sun, a
  moon), opening Match device, Light and Dark, the current one pressed and
  checked, in an HTML `popover` set under the bar's right end, so it opens
  with no script. In a client bundle a choice applies through `mountApp`'s
  `ThemeChoiceProvider`; a server-rendered page React never hydrates passes
  `themeForm` (`action`, `returnTo`, `current`), which makes each choice a
  same-origin form POST of `theme` and `return` that its server keeps (the
  kernel's pages, in a cookie). `styles.scss`
  holds its layout rules: the header sits in the page's flow in a sticky
  wrapper rather than fixed to the viewport. The top tabs show in the bar
  from Carbon's `lg`. There, once the script runs, the row takes the room
  the brand and the right side leave, read with a `ResizeObserver`, and the
  tabs that do not fit move, in order, into More, Carbon's `HeaderMenu` at
  the row's end, so the row never scrolls under the actions and Carbon's
  divider and tab padding stay: each keeps its count and tone there, the
  current one `aria-current="page"` with More carrying Carbon's current
  underline, and resizing moves tabs between the row and More both ways.
  More opens on a click, Enter or Space (Carbon's) or ArrowDown, the arrows
  move through its tabs, and Escape closes it, focus back on More. The
  widths are read from a hidden copy of the row (`aria-hidden`, `inert`), so
  a test selects the row's own tabs as `nav[aria-label="Sections"] > ul > li
  > a`. A page whose script never runs keeps every tab in the row. Below `lg` they move, with Sign out under them, into
  Carbon's responsive UI Shell side menu: a `HeaderMenuButton` labelled Menu,
  first in the bar, opens a `SideNav` listing the tabs through
  `SideNavHeaderItems`, the current one marked, then Sign out, which submits
  the bar's own Sign out form by its id; the bar's own Sign out is hidden.
  The side nav is an HTML `popover` the button targets, so it opens and
  closes with no script, and a link followed in it closes it in a client
  bundle, where the link navigates in place. No surface builds that menu
  itself. The second tab row stays under the bar at every width; a tab row
  wider than its room (the second row, and the top row where nothing fits
  it) scrolls sideways alone (`DSN-21`) and opens showing
  the current tab: the stylesheet
  makes that tab the row's `scroll-initial-target`, which a server-rendered
  page gets with no script, and an effect scrolls it into view in a client
  bundle, for a browser without the property and for a tab that becomes
  current without a page load; the row snaps to that tab by proximity, so it
  stays in view when the webfont widens the tabs after first layout. While
  tabs lie past the row's trailing edge (the left in right-to-left), that
  edge fades over 48px, whole until the last 48px of scroll and gone at the
  row's scroll end; the second row's foot rule stays whole under it, and an
  unfitted top row fades the same way from lg. A browser without scroll-driven
  animations (Firefox) draws no fade. Its
  bar is Carbon's floating-menu container (`data-floating-menu-container`),
  so an `OverflowMenu` in `actions` opens inside the header, over its tab
  rows. The page's `main` is its own stacking context while it holds no open
  Carbon modal, and the body's Carbon menus and calendars sit at Carbon's
  `floating` level while no modal is open and no header control is
  expanded, so a Dropdown, ComboBox, MenuButton or DatePicker scrolled under
  the header draws below it; a layer meant to draw over the header, a toast,
  renders outside `main`. It renders on the server; its one state is how
  many top tabs fit, set only when the bar resizes.
- **`ThemeChoiceProvider` (`src/theme-choice.tsx`).** The viewer's theme
  choice, which Carbon has no mechanism for: Match device (the default: the
  pair's dark theme while `prefers-color-scheme` is dark, followed as it
  changes), Light or Dark. Light or Dark is kept per browser in
  `localStorage` under `THEME_CHOICE_STORAGE_KEY` (`actionspace.theme`),
  one key every app on an origin shares, and a choice made in another tab
  applies as it is made; a storage that throws or holds anything else reads
  as Match device, and a write that throws keeps the choice for the page
  only. It renders its children in `DesignSystemProvider` under the resolved
  theme and puts the same `cds--<theme>` class on `<body>`, so content Carbon
  portals out of the tree matches. `useThemeChoice()` reads it (`null`
  outside one); `THEME_CHOICES`, `THEME_CHOICE_LABELS` and `isThemeChoice`
  name the choices. `mountApp` wraps every app in it. A choice made with
  the header's control cross-fades the page into the new theme: it applies
  inside `document.startViewTransition`, with `<html>` carrying
  `THEME_FADE_CLASS` (`as-ds-theme-fade`) until the transition finishes,
  and `styles.scss` times the root's cross-fade at Carbon's
  `$duration-moderate-01` on the productive standard curve. Under
  `prefers-reduced-motion: reduce`, or in a browser without the API, it
  applies at once; a device or another tab's change always does.
- **`SideNavHeaderItems` (`src/side-nav-header-items.tsx`).** The header's
  menu items in the side nav below Carbon's `lg`, for a surface on Carbon's
  responsive UI Shell (`HeaderMenuButton` opening a `SideNav`). Carbon's
  `HeaderSideNavItems` renders a `<ul>` and goes directly inside
  `SideNavItems`, another `<ul>`, which fails axe's `list` rule (`DSN-23`).
  This wraps it in an `<li>`; Carbon's styles reach the inner list as a
  descendant of the side nav, so it looks as Carbon's does. Use it in place
  of `HeaderSideNavItems`, never that inside `SideNavItems`.
- **`SettingsPage` (`src/settings-page.tsx`).** The page the gear opens.
  Carbon ships the controls a setting is made of and no page that orders
  them. This lays out You, then the app's section under its name (passed only
  when the person may change it), on Carbon's `Grid`, `Section` and `Heading`;
  the surface fills both.
- **`TokenInput` (`src/token-input.tsx`).** Carbon ships `TextInput` and
  `DismissibleTag` and nothing that turns typed text into tags. This joins them
  and holds a submit until text typed but not committed is committed or
  refused inline, so a send never drops it (`DSN-25`). Given `suggestions`,
  the field is an ARIA APG combobox with list autocomplete: while typing, the
  known values containing the text (case aside, less the tokens held, each
  once) list under it in Carbon's list-box menu; Down and Up move the active
  value, wrapping, and open a closed list; Enter adds the active value, or the
  typed text when none is active; Escape closes the list with the text kept,
  and nothing around the field hears it; a press on a value adds it, focus
  staying in the field. A picked value is added whole, never split on the
  separators typed text is split on. Without `suggestions` the field is
  unchanged.
- **`ZoneProvider`, `formatInZone`, `formatRangeInZone` (`src/zone.tsx`).**
  Carbon formats no times. These take the user's stored IANA zone, never the
  browser's, and name the zone at each end of a range across a clock change
  (`DSN-26`); the metric components keep their own `timeZone` prop.
- **`ApprovalCard`, `StreamingReply` and `DiffView` (`src/approval-card.tsx`,
  `src/streaming-reply.tsx`, `src/diff-view.tsx`, `src/diff.ts`).** Carbon
  ships no approval pattern, no streaming text and no diff. Each composes
  Carbon's `Button`, `InlineLoading` and `InlineNotification` with this
  package's `AgentProse`, `useTwoStepConfirm`, announcer and
  `useFocusOnceRendered`; `styles.scss` lays them out on Carbon's layer,
  spacing, type and support tokens ([§Agent screens](#agent-screens)).
- **`ExternalText` and `AgentProse` (`src/agent-text.tsx`).** Carbon has no
  renderer for ingested or model text. `ExternalText` strips the
  `wrapExternal` wrapper (`SEC-08a`) to plain text; `AgentProse` renders
  GitHub-flavoured Markdown (`react-markdown` and `remark-gfm`, no raw-HTML
  plugin) as elements, never HTML (`DSN-27`): Carbon `Link`, lists and data
  table, the table in a focusable group that scrolls sideways so the page
  never does (`DSN-21`); task items as disabled checkboxes named by their
  text; strikethrough, quotes, code and footnotes, whose ids carry a prefix
  per instance. HTML in a reply shows as its text. A link opens only for
  `http:`, `https:` and `mailto:`, in a new tab with
  `rel="noopener noreferrer"`, its destination shown after it as its
  description, bidirectional controls dropped from label and destination. A
  `mailto:`'s destination names every recipient, then its subject (cut at 40
  characters) and "with a prefilled message" when it carries a body; the
  link it opens keeps only its recipients, its first subject and its first
  body, so the draft holds nothing the reader was not shown. A
  bare URL is a link under the same rules, and an image is its alt text
  linking to it, never an `<img>`. A heading is styled heading text unless
  the caller passes `headingLevel`: then the reply's top heading takes that
  level and each deeper one the next, none skipped, at most `h6`. The reply
  takes its container's type size. A line opening more than 32 quotes or
  list items shows the rest as text, and so does a reply past its parse
  budget (32 KB, list or quote markers nested past 128 columns, quotes and
  lists opened and closed so often that the parser's time would grow with
  their count times the reply's length, or a paragraph so dense with
  emphasis, strikethrough, `]` or backtick delimiters that its time would
  grow with their count times the paragraph's): what follows shows as plain text
  with its line breaks, so no reply stalls the page. In a `buildAppUi` page
  the parser loads in its own chunk; until it lands, a reply shows as plain
  paragraphs at the same size, and a streamed reply keeps streaming through
  the swap.
- **The pointer's focus ring (`_pointer-focus.scss`).** Carbon draws its
  ring on any `:focus`, so a click paints the ring Tab does, and Carbon ships
  no switch for it. The partial, which `styles.scss` uses, removes the ring
  under `:focus:not(:focus-visible)` alone, on Carbon's classes under its
  configured prefix, so the keyboard and a text field keep Carbon's ring
  unchanged (`DSN-29`). The tertiary kinds, outlined at rest and filled on
  focus, are drawn at rest under a pointer focus. A tap leaves a Button
  `:hover` until the next tap elsewhere, and Carbon fills a hovered Button
  wherever any input can hover (`any-hover`), which a phone or tablet that
  also reports a stylus, mouse or trackpad matches; so where the primary
  pointer cannot hover (`hover: none`), a hovered Button of every kind is
  drawn at rest, whether it holds focus or a script moved focus off it or
  back to it. A mouse hover where the primary pointer hovers, the
  pressed (`:active`) fill, the keyboard's ring, a disabled Button and a
  selected icon Button stay as Carbon draws them. `guardFocusAcrossViewTransitions` (`./live`) keeps
  a focus the user moved during a view transition's commit where they put
  it, instead of where React restores it; it wraps a document once however
  often it is called, and `RouteTransitions` calls it. It takes the DOM's `document` as
  it is: its parameter is the few members it reads, with `focus` optional
  because `activeElement` is an `Element`. `guardPressAcrossViewTransitions`
  (`./live`) keeps a press the same commit sent to the root acting on the
  control pressed: while a transition's update is pending every hit goes to
  the document element and React dispatches nothing, so the guard stops the
  click that landed around the control and clicks the control once after the
  update, if it is still enabled and the release was inside it. It takes
  `document` and `window` as they are. An app calls the press guard once at
  startup, before its first render; `RouteTransitions` calls the focus guard,
  and an app that starts view transitions without it calls that one at
  startup too. `expectPointerFocusRings`
  (`./layout`) sweeps a screen for both halves. `readFocusRing(page,
  locator?)` reads one control after a real `click()` or `Tab`: whether it
  holds focus, whether `:focus-visible` matched, and the ring paint the focus
  adds, on the focused element unless handed a locator. It blurs and
  refocuses the control once to read it at rest. A control without focus
  reads no ring, so `expectFocusOn(page, locator | null)` checks where focus
  went first: it fails unless the control holds focus, naming what does, and
  `null` expects nothing to.
- **Gap tokens: none.** A gap token is a token Carbon does
  not ship, authored here per `templates/tokens.example.json`. With stock
  Carbon blue, IBM Plex, and Carbon for AI's own styling, nothing is needed:
  `@carbon/styles` is the token layer and is not ported or second-guessed
  (`DSN-01`). Carbon's type utility classes are emitted from Carbon's own
  `type-classes()` mixin in `styles.scss` — Carbon's output, included through
  Carbon's mixin, not a token authored here — because `DSN-12` names the compact
  type tokens and the utility class is how a token reaches an element outside a
  Carbon component.

## Telemetry

Every mechanism is off at setup, on both the install and the runtime path
(`DSN-14`).

| Mechanism                              | Where it lives                                                             |
| -------------------------------------- | -------------------------------------------------------------------------- |
| Carbon's postinstall never allowlisted | `pnpm-workspace.yaml` `allowBuilds`: `@carbon/react`, `@carbon/styles` and the rest of the `@carbon/*` / `@ibm/plex*` set are `false`, and `@ibm/telemetry-js` is named first as the collector they invoke |
| `IBM_TELEMETRY_DISABLED=true` at install | the workflow-level `env` in `.github/workflows/ci.yml` |
| `IBM_TELEMETRY_DISABLED=true` at runtime | the Storybook package scripts and the root `storybook`, `storybook:build`, `test:visual` and `test:visual:built` scripts |
| Storybook telemetry, config half       | `core.disableTelemetry: true` in `.storybook/main.ts`                       |
| Storybook telemetry, environment half  | `STORYBOOK_DISABLE_TELEMETRY=1` in every command that runs Storybook — the boot event fires before config is read, so the variable is the one that stops it |

## Fonts

IBM Plex, self-hosted. Nothing here fetches a font from a CDN at runtime.

- **Source.** The official `@ibm/plex` npm tarball, fetched at author time with
  `npm pack @ibm/plex@6.4.1`. It is not a dependency of this package; the
  vendored files are.
- **Files** (`fonts/`): `IBMPlexSans-Light.woff2` (300),
  `IBMPlexSans-Regular.woff2` (400), `IBMPlexSans-SemiBold.woff2` (600), and
  `IBMPlexMono-Regular.woff2` (400) for the code tokens. These are the weights
  Carbon's type tokens use (300/400/600 for Sans, 400 for Mono).
- **Checksums.** The SHA-256 of each vendored file, verified against the
  `npm pack @ibm/plex@6.4.1` tarball they were vendored from:

  | File                         | SHA-256                                                           |
  | ---------------------------- | ----------------------------------------------------------------- |
  | `IBMPlexSans-Light.woff2`    | `769209c2a0dbf2e3f012c22e4c604100cb3f1e7b8beb0ef77bc7d982d85509cc` |
  | `IBMPlexSans-Regular.woff2`  | `ba711a3085ff9f27440b6b9c4550cfc47c97bf36591d5da958b975bb3add8c1a` |
  | `IBMPlexSans-SemiBold.woff2` | `f78048030eab62e860efa39a0df79e2e5581bf122eb95b9bc42c0b8a4988d205` |
  | `IBMPlexMono-Regular.woff2`  | `49ce58b41a0e1cb921c0f58d9a5b8b96a2cc21437c7066f3ba4f24873076d131` |

  An adopter can verify the files they serve with `sha256sum fonts/*.woff2`.
- **License.** SIL Open Font License 1.1. The tarball's license text is kept
  beside the files as `fonts/LICENSE.txt`.
- **Declarations.** `styles.scss` (the mechanism) turns Carbon's own Plex
  `@font-face` generation **off** (`@use '@carbon/react/scss/config' with
  ($css--font-face: false)`) and `@use`s `_fonts.config.scss`, which declares the
  four faces. That is what removes the 105 CDN `@font-face` blocks the prebuilt
  `@carbon/styles/css/styles.css` carries: the stylesheet contains no remote
  font URL at all. The faces are adopter configuration; the mechanism that emits
  them is not.
- **How it is consumed.** The stylesheet is SCSS, compiled by the app's bundler
  with Dart Sass (the same model as `@carbon/styles` itself):
  `import "@yourfriendaaron/design-system/styles.scss"`, and on a screen that
  draws a `MetricChart`, `import "@yourfriendaaron/design-system/charts.scss"`
  after it, and on one that draws a `Calendar`,
  `import "@yourfriendaaron/design-system/calendar.scss"`.

## The visual loop

Stage 7 is the half of the loop Stage 3 cannot be: a component can only be
composed from Carbon's vocabulary, and this is what notices when the composition
renders wrong. It has two halves — a surface to look at, and a baseline that
notices when looking changed.

**`pnpm run storybook` is the surface.** The dev server renders one component in
isolation rather than hunting it inside a running app behind a sign-in, and the
theme toolbar switches between the configured themes without a code change. It
is where a component is read before it is trusted.

**The agent drives its own browser.** The iteration loop is render → look →
correct: point a browser tool at Storybook and judge what is there. Capture a
screenshot when the visual state is the question, and reach for the
accessibility tree only when the question is structural — on a dense screen the
tree costs an order more tokens and says nothing about spacing, weight or
contrast, which is exactly what this loop exists to catch.

**`pnpm run test:visual` is the baseline, and it is a Playwright Test loop.** It
builds `storybook-static/` and drives a real Chromium over it through
`test/visual/playwright.config.ts` and `test/visual/stories.spec.ts`: every
story compared against a committed PNG named `<story id>--<theme>.png`: a
shipped story (`src/stories/`) in every theme of `BASELINE_THEMES` against
`baselines/`, an example page story in every theme `src/config.ts` declares
against `test/visual/__screenshots__/`. The story list comes from Storybook's own
`storybook-static/index.json`, so a story added anywhere under `src/` is
captured the first time the suite runs and a deleted story stops being
requested; the theme axes are the worked configuration and the shipped
`BASELINE_THEMES` rather than a second list. A Carbon upgrade or a spacing change then fails as an image diff
that names the story, rather than as a surprise on a screen. `pnpm run
test:visual` drives the pinned Playwright image's browser through
`scripts/pinned-browser.mjs`, and the configuration refuses to load without
it instead of skipping. It is an on-demand check outside `ci`: run it before a Carbon, font or Playwright upgrade and on interface-heavy
work. `test/visual-baselines.test.ts` is the browser-free other half, in
`pnpm test`: it holds the committed set against the stories in
both directions and refuses a theme pair that captured the same pixels.

**One baseline per picture, not per story.** A story whose markup equals a
kept story's, in the same plain frame (a `StatTile`, `MetricChart` or
`Dashboard` handing its state to `ScreenState`), carries the Storybook tag
`no-baseline` (`NO_BASELINE_TAG` in `./stories`) and has no PNG: the kept
story's baseline holds its pixels. `visual-baselines.test.ts` renders each
tagged story and fails one whose markup matches no kept story, so a
delegator that wraps or stops delegating takes its baselines back; a PNG
under a tagged story's id is an orphan. `stories.spec.ts` skips only the
screenshot of a tagged story: axe, the focus sweep and the 375 px check
still run on it.

**Baselines update deliberately, in the pinned image.**
`pnpm run test:visual --update-snapshots` rewrites them in the pinned
Playwright image's browser: a chart's text renders differently on the host, so
a baseline written there fails every other run. Run it only when the
render was *meant* to change, and review the
PNG diff like any code change: the diff is the review. Determinism is what makes
that review mean something — the config pins the viewport and the locale and
timezone, Playwright freezes animations and hides the caret, and the run waits
for the fonts, so a baseline moves when the rendering moves and for no other
reason.

**An adopter's gate takes the shipped stories, not copies of them.** Every
component export arrives with its stories, compiled into the `./stories`
export, and with their baselines in `baselines/`, rendered in the pinned
Playwright image in `BASELINE_THEMES` (white, g10 and g100). The adopter's
visual gate wires them once:

```ts
// .storybook/main.ts: its own stories and the package's.
import { shippedStories } from "@yourfriendaaron/design-system/stories/location";
stories: ["../src/**/*.stories.tsx", shippedStories],
```

- Its story-coverage test reads the shipped files from `storiesDirectory`
  (`./stories/location`) beside its own, and its export battery renders each
  component from `MINIMAL_PROPS` inside `RENDERED_WITHIN` (`./stories`), so a
  new export needs no hand-written story or battery entry.
- Its baselines for the shipped stories are the package's, copied from
  `baselinesDirectory` for each theme it configures that `BASELINE_THEMES`
  holds (a theme outside it, such as `g90`, takes its first baselines from
  its own `--update-snapshots` run in the pinned image); a bump copies them
  again. Its loop over `index.json` skips the screenshot of an entry whose
  `tags` hold `NO_BASELINE_TAG`, which ships no PNG, and its visual run then diffs only what its own frame
  changes. A copy, not a reference, so `--update` never writes into
  `node_modules`.
- Its preview imports `styles.scss`, `charts.scss` and `calendar.scss`: the shipped stories
  import no stylesheet, so a test runner imports them with no Sass step.
- The `./stories` entries are separate exports that the package root never
  imports, so no story reaches an app's eager bundle (`DSN-28`).

**Why Playwright Test and not `@storybook/addon-vitest`.** The addon
transforms stories into interaction and accessibility tests and exposes no
per-story screenshot hook, so a pixel check on it needs a second, hand-rolled
Vitest browser-mode project beside it — two runners, two browser integrations
and two sets of determinism options for one loop. The Playwright loop is one runner with
the story index as its input, and it drives the same chromium `pnpm run deps:browser`
provisions. `@storybook/addon-a11y` stays, and it is not the same thing: a
violation is a failure in the workbench (`a11y: { test: "error" }` in
`.storybook/preview.tsx`), which is the closest thing available to mechanical
enforcement of the both-themes contrast check.

## The app runtime

An app's signed-in client imports its runtime from `./app` (React, Carbon and
the DOM) and its build from `./build` (Node only), and keeps only its own
routes, shell, screens and words. Both are opt-in imports; the root entry
imports neither. The runtime reads the page through shapes (`src/app/page.ts`)
that `window`, `document`, an `HTMLElement` and a `MouseEvent` have, as the
package's other browser code does, so its node tests typecheck without the
DOM lib.

### `./app`

| Export | What it does |
| ------ | ------------ |
| `gateSessionFetch(send, options?)`, `SESSION_DUE_HEADER`, `LEADER_WAIT_MS`, `GateOptions` | The page's side of the web session's refresh (`IDN-09` 9b, `JWT-16`): once an answer's `x-session-due-in` has passed, one same-origin call goes alone and the rest wait for it, each at most `LEADER_WAIT_MS` (4 s) and never past its own signal (`DSN-20`). A call to another origin is neither gated nor read |
| `createApiClient(deps)`, `browserApiClient()` | The app's one door to its `/v1/...` REST surface. Same-origin `fetch` on the session cookie; a 401 sends the browser to `/auth/login?return_to=<path and query>` and rejects with `SignInRedirect`; a POST carries a minted `idempotency-key` unless the caller passes `idempotencyKey`; a write that succeeds (any method but `GET`, answered 2xx) marks the keyed `useResource` reads it names in `invalidates` stale, as key prefixes (`[["billing.invoices"]]`), every key where it names none and none for `[]`, and a 401 drops every kept answer here and in every other tab of the origin; a failure is an `ApiError` from the problem JSON (`ERR-03`), its `detail` dropped (`DSN-15`); a body cut off is unanswered (status 0) and a 2xx body that is not JSON is `bad_gateway_upstream`. Every call runs under `withDeadline` (`live/deadline.ts`) joined to the caller's signal: each wait, the answer and then each body chunk, gets `REQUEST_DEADLINE_MS` (30 s); `upload(url, headers, body, { invalidates? })` to a storage link waits up to `UPLOAD_DEADLINE_MS` (120 s) for storage's answer, the whole send being one wait since `fetch` reports no upload progress, and a file storage took marks keys stale as a write does. `browserApiClient()` is the page's client, made once, over the page's `fetch` (read on every call, so one a test stubs later is used) behind `gateSessionFetch`, its `location`, clock, UUIDs and the page's boot data; `createApiClient` takes them injected (`ApiClientDeps`, its optional `bootData` a `BootDataSource`), for a test |
| `isBootData(value)`, `BOOT_DATA_MAX_AGE_MS` and the type `BootDataSource` | The page's boot data: `GET` answers the server writes into the page (`renderShellHtml`'s `bootData`, keyed by the URL the client requests, its query as the client writes it), so a screen's first read waits on no round trip. `mountApp` loads them; `browserApiClient()` answers a `GET` for a URL they hold with no request, once: the first read that keeps the answer claims it and a read beside it goes to the network (a read aborted first, such as a StrictMode effect's, leaves it), and every later read, a `reload` or a refetch after a save, goes to the network. An answer is fresh only for the document's own load: none on a `back_forward` navigation (its document may come from the HTTP cache), none after a back/forward cache restore, and none past `BOOT_DATA_MAX_AGE_MS` (10 s) from the navigation's start. A session refresh makes none stale: the document load refreshes a due session, so the answers were computed under the session the page holds. `useResource` reads again what boot data answered when the page comes back from the back/forward cache, keeping the data on screen until the new answer settles; `isBootData(value)` says whether a value, or a read's signal, was answered from it, for a screen on a query cache to refetch on a `pageshow` whose `persisted` is true. A missing or unreadable block reads from the network |
| `ApiError`, `SignInRedirect`, `SIGN_OUT_PATH` and the types `ApiClient`, `ApiClientDeps`, `ApiLocation`, `HttpMethod`, `ProblemFieldError`, `RequestOptions` | `ApiError` carries `status` (0 when no answer came), `code`, `title`, `correlationId`, `errors`, `extensions` (the problem's named identifier strings, `ERR-13`: a `409` `conflict` on an idempotency key in flight has `reason` `idempotency_in_flight`; `undefined` when there are none) and `retryAfterSeconds` (from `Retry-After`, on any failure that carries it). `SIGN_OUT_PATH` (`/auth/logout`) is the path the header's Sign out form posts to: a navigation, never a fetch, so the kit's signed-out page and the kernel's sign-out follow |
| `Router`, `RouteTransitions`, `ROUTE_TRANSITION_TYPE`, `matchPath`, `matchRoute`, `navigate`, `useLocation`, `interceptedPath`, `interceptLinks`, `MAIN_CONTENT_ID` and the types `RouteDefinition`, `RouteParams`, `RouteTransitionsProps`, `RouterLocation`, `RouterProps` | A History-API router. `RouteDefinition` is `{ path, title, render(params), prefetch?(params, location) }`, `prefetch` starting the screen's keyed reads (`prefetchResource`) when a pointer moves over, or focus reaches, a link `Router` would navigate to it in place, `location` being the link's `{ pathname, search }` (a `RouterLocation`) for a screen whose ask reads the query; an app's own entry extends it (a nav tab, a group) and `Router<R>`, `matchRoute<R>` hand it back typed. `Router` renders the first match or `notFound`, titles the tab `<title> · <productName>`, and after a navigation (not the page load) scrolls to the top and focuses `#main-content`. `navigate(path, { replace? })` dispatches `actionspace:navigate`; `interceptLinks(document)` routes every plain same-origin click in place and leaves a modified click, a `target`, a `download`, another origin, an SVG link, a path the server answers itself (`/auth/...`, `/v1/...`, `/assets/...`) and a link within the page being shown to the browser. `<RouteTransitions>` (opt-in, around the header and the `Router`) runs every navigation, Back and Forward included, as a React transition: it holds the location shown, which `useLocation` and `Router` read, so the header's tabs and the screen move together; a path change adds the transition type `ROUTE_TRANSITION_TYPE` (`as-ds-route-change`), a change of the query alone adds none, and `Router` wraps the screen in a `<ViewTransition name="as-ds-route">` that animates only for that type, its old and new screens cross-fading at Carbon's `$duration-fast-02` on the productive standard curve (`styles.scss`), each drawn at its own size from the top left (`object-fit: none`) so neither stretches while the group resizes between a tall screen and a short one, the header and anything else outside the screen in the root's cross-fade, its group included, at the same timing, and neither under `prefers-reduced-motion: reduce`. A shell that re-keys the screen on a path change (a second tab row appearing) remounts the `Router`; the path last shown is the provider's, so the re-keyed screen still scrolls to the top and takes focus, and its `<ViewTransition>` animates the leaving and entering screen as a share of the same class. It calls `guardFocusAcrossViewTransitions` on the document, so a key pressed in the frame before a transition's update keeps the focus it moved. Without it a navigation shows the new screen at once |
| `useBelowMd()`, `useBelowLg()`, `BELOW_MD_QUERY`, `BELOW_LG_QUERY` | Whether the viewport is below Carbon's `md` (42rem) or `lg` (66rem), for a control that changes form where CSS cannot (`DSN-21`); wide without `matchMedia` and on the server |
| `LoadingState`, `EmptyState`, `ForbiddenState`, `NotFoundState`, `ErrorState`, `AppStatesProvider` and the types `AppStatesProviderProps`, `AppStatesWords` | The screen states over `ScreenState` (`DSN-09`). `ErrorState` picks the state by the error's code: `not_found` is `NotFoundState` (its way back is the app's `home`, or a nearer list the screen passes, `NotFoundState`'s `home` or `ErrorState`'s `notFoundHome`), a denial `ForbiddenState`, an `ERR-03` code the system's sentence, an app's own code `refusalSentence(error)`; it offers Try again when the screen passes `onRetry`, and a conflict re-reads through it. `AppStatesProvider` gives the app's words: `deniedDetail` (who grants access), `home` (`{ href, label }`, "Go to the <label>") and `refusalSentence`. Outside one: "Ask an administrator for access.", the home page at `/`, and the error's own title |
| `useResource(loader, deps?, { ask?, key? })`, `prefetchResource(key, loader)` and the types `Resource`, `ResourceOptions`, `ResourceState` | **Shared reads (`key`).** A read given a `key` goes through the page's shared cache; without one it is the screen's own, as below. The key is JSON values, the first the read's `resource_type` (`["billing.invoices", id]`), the rest what makes the ask; a part that is no JSON value (`undefined`, a function, `NaN`, `Infinity`, a `Map`, a `Date` or any object with its own `toJSON`, an object property set to `undefined`) is refused with `DesignSystemRefusal`, since JSON would write it as another value and one ask's answer would show for another's. Readers of one key share one load while it runs (twenty panels on one record send one request). A mount, or a change to a key with an answer kept, shows that answer at once as ready with `refreshing` true and reads again behind it, so a navigation back shows no loading state. `prefetchResource(key, loader)` runs the loader ahead of the screen, once while a prefetch's answer is fresh or a load for the key runs; a screen whose `useResource` takes the same key and mounts within 10 s shows its answer with no loading state and no read (a later change of `deps` under that key reads), and one that mounts while it runs joins it; a prefetch that failed adds nothing and is not run again for the key for 10 s. A route's `prefetch(params, location)` (`RouteDefinition`) is where an app calls it: `Router` runs it when a pointer moves over, or focus reaches, a link it would navigate in place. A write through the API client that succeeds, an `upload` included, marks the keys it names in `invalidates` stale (every key where it names none), the live change read marks the keys of each type it reports changed, and every mounted reader of a stale key reads again behind its data. A failed read drops the key's answer, unless the failure passes (below), which leaves the answer kept before it. The cache is memory only: at most 100 answers, the least recently written dropped first, none older than 5 minutes, and none past the session it was read under. Everything is dropped, and every load in flight aborted with nothing told to its readers, on `pagehide` and when the session ends: a 401 to the API client or the live change read, or a Sign out form submitted: `AppHeader`'s, or an app's own that calls `endSession` from `./live` on submit. A session's end is told to every other tab of the origin (`BroadcastChannel`), which drops everything the same way; the tab whose Sign out was submitted tells them again as it leaves, once the server has ended the session. A tab in a browser without `BroadcastChannel` empties on its own change read's 401, within its poll interval. A keyed read is read again on a back/forward cache restore. **Every read.** Runs `loader(signal)` on mount, on a change of `deps` and on `reload()`; a superseded or unmounted run is aborted and its answer dropped. Exactly one of loading, ready with `data`, or failed with an `ApiError`; a `SignInRedirect` stays loading. When the session ends, keyed or not, it is loading again before any render: read again at once when another tab ended it or the change read is answered 401, and on the tab that signs out once a change read is answered or the page comes back. A read that only failed (a 503) takes no other read's answer. Loading only until the first answer: once ready, a `reload()` or a change of `deps` keeps the last data on screen with `refreshing` true until the new answer settles, so a refetch never swaps the screen for loading or unmounts it. A re-read that fails for a reason that passes (an `ApiError` for no answer, a 408, a 429 or a 5xx, or a `TimeoutError`) keeps that data too, `refreshing` false, and is read again by itself with `pollWhenVisible`'s backoff and the answer's `Retry-After`; nothing on screen says so (`DSN-15`). Any other failure of a re-read (a 401, 403 or 404, or an error of the loader's own that is no `ApiError`, which cannot be told from lost access) takes the data off the screen at once and shows its error, as a failed first read or a failed read of another ask does; a read after an error is loading again. A screen that shows a different record keys itself on the record's id, so one record's data never stands in for another's. Data the page's boot data answered is read again on a back/forward cache restore, the same way, except that any failure of that read shows its error: the session the data was read under may be over. `answers` is the ask the answer on screen is for (`undefined` while loading): the deps, or `ask` where given, the inputs among `deps` that make the ask, leaving out one that only says to read again (a counter). `answersAsk` says it is the current ask: true through a `reload()`, a restore or a change of deps outside `ask`, false while a change of the ask holds the last ask's data, so a screen that must not show one ask's answer as another's (a new search) shows loading while `answersAsk` is false |
| `teamDate(at, timeZone)`, `startOfTeamDay(date, timeZone)`, `addCalendarDays(date, days)`, `mondayOf(date)` | Calendar days (`YYYY-MM-DD`) in a team's zone (`DSN-26`): the day an instant falls on there, and the instant a day starts there, across a clock change. The two calendar moves read no zone. An app binds its own zone in a few lines |
| `mountApp({ productName, timeZone, render })`, `readShellRoot(root)` and the types `MountAppOptions`, `ShellRoot`, `ShellRootElement` | The client's entry. `readShellRoot` reads the root the server's page carries (the capability package's `renderShellHtml`): `data-environment`, `data-product-name`, `data-scopes` (space separated; none when absent) and the person from `data-person-id` and `data-person-name` (`null` unless both). `mountApp` mounts `render(root)`, the product name defaulted, into `#root` (it throws when the page has none) inside `StrictMode`, `ThemeChoiceProvider`, `ZoneProvider` and `AnnouncerProvider`, after loading the page's boot data and calling `interceptLinks(document)`. The page renders in the viewer's theme choice, the device's by default, which the header's Theme control changes; the app wires nothing for it. `theme` is deprecated and not read: the light and dark themes come from the configuration (`themePair`) |

```tsx
// ui/main.tsx
mountApp({
  productName: "Invoices",
  timeZone: TEAM_TIME_ZONE,
  render: (root) => (
    <AppStatesProvider deniedDetail="Ask a billing admin for access." home={{ href: "/", label: "invoices" }} refusalSentence={refusalSentence}>
      <Shell environment={root.environment} routes={routes}>
        <Router routes={routes} productName={root.productName} notFound={<NotFoundState />} />
      </Shell>
    </AppStatesProvider>
  ),
});
```

A screen's read and its route's prefetch name the same key and loader:

```tsx
// ui/invoices.tsx
const invoiceKey = (id: string) => ["billing.invoices", id] as const;
const readInvoice = (id: string) => (signal: AbortSignal) => browserApiClient().get<Invoice>(`/v1/invoices/${id}`, { signal });

function InvoiceScreen(props: { id: string }): ReactNode {
  const invoice = useResource(readInvoice(props.id), [props.id], { key: invoiceKey(props.id) });
  // ...
}

export const invoiceRoute: AppRoute = {
  path: "/invoices/:id",
  title: "Invoice",
  render: (params) => <InvoiceScreen key={params["id"]} id={params["id"] ?? ""} />,
  prefetch: (params) => prefetchResource(invoiceKey(params["id"] ?? ""), readInvoice(params["id"] ?? "")),
};

// A save names what it changed; with no invalidates it marks every key stale.
await browserApiClient().post(`/v1/invoices/${id}/send`, undefined, { invalidates: [["billing.invoices"]] });
```

### `./build`

`buildAppUi({ appDir, entry?, stylesheet?, outDir?, minify?, charts?, calendar? })` builds the
client into `outDir` (default `dist/ui/` under `appDir`), written beside it
and swapped in whole only once the build succeeds, so a failed build leaves
the last one serving; an `outDir` that is `appDir`, holds it
or holds a file the build reads is refused:
`app.<hash>.js`, the `entry` (default `ui/main.tsx`) bundled by esbuild as an ES
module, minified unless `minify: false`, Carbon's icons taken from their ES
build; `chunk.<hash>.js`, what the entry loads with `import()` and the code
those imports share, split out by esbuild; `app.<hash>.css`, this package's `styles.scss` and, unless `charts: false`,
`charts.scss`, when `calendar: true`, `calendar.scss`, then the app's `stylesheet` (default `ui/styles.scss`), compiled with Sass; and
`fonts/`, the four Plex faces and their license. The entry's and stylesheet's
`<hash>` is the first 12 hex of the file's sha256, a chunk's esbuild's 8
base32 characters over its bytes and the chunk names it imports, so a
changed file gets a new name and a server caches each name `immutable`; each
hashed file has a `.br` (brotli quality 11) and a `.gz` (gzip level 9)
sibling, compressed at build so the server sends them without compressing.
A chunk may not import the entry, whose name changes after esbuild writes
the chunks: the build throws "imports the client's entry", and the fix is to
move what both use into a module of its own.

Carbon's `DatePicker` (with flatpickr and its locales) and this package's
`Calendar` (with FullCalendar) leave the first load with no change to the
app's code: the build swaps their modules for wrappers (`src/lazy/`) that
import them. Each draws a placeholder until its chunk arrives (Carbon's
field markup around the inputs with the picker's `value` written in its
`dateFormat`, the calendar's loading state), and both
chunks load one after the other when the page first goes idle after its
`load` event, so one opened after that draws at once and one on the first
screen loads as it first renders. What a person did in a placeholder
carries over once: focus moves to the real input of the same `id`, and text
typed there reaches it as typing would, so a whole date reaches `onChange`.
Only `buildAppUi` swaps them; under vite or a
test they are imported as they are.

The capability package's
`@yourfriendaaron/capability/ui-shell` reads this directory: `renderShellHtml`
links the hashed entry and stylesheet and modulepreloads the chunks the entry
imports statically, and writes the running build stamp it is given (`build`)
as the root's `data-build`, which the live layer reads; `uiAssetPaths` gives the same paths (`script`,
`stylesheet`, `preloads`) to any other server-rendered page, and `uiAsset`
serves `/assets/*`, chunks included. Packages resolve from
`appDir` as Node resolves them for a file there. `esbuild` is an optional
peer: an app that builds installs it, and without it `buildAppUi` throws
"buildAppUi needs esbuild installed in the app". An app's `tools/build-ui.ts`
is a call to it:

```ts
export const buildUi = (outDir?: string): Promise<void> =>
  buildAppUi({ appDir: new URL("../", import.meta.url), ...(outDir === undefined ? {} : { outDir: pathToFileURL(`${outDir}/`) }) });
```

### `./live`: the data-layer seam

`createLiveClient(options)` is the live layer's engine (`DSN-18`): the
change read, the build check and the reload. It talks to the app's data
through one slice, `LiveQueryClient`, and to nothing else of it. A TanStack
Query app passes its `QueryClient`, which meets the slice as it is, through
`LiveProvider`. An app with its own data hook implements the slice's three
methods over its own cache, builds the client with `createLiveClient` and
mounts it with `LiveClientProvider({ client })`, which starts and stops it
and gives `useDraft`, `useHoldReload`, `useLiveFetch` and `useLiveNavigation`
the same context `LiveProvider` does; it fakes no query cache. Whatever
data layer drives it, the engine also watches the keyed `useResource` reads
a mounted screen holds, as active queries, and marks the keys of each type
the change read reports changed stale, so those readers read again: an app
whose reads are all keyed `useResource` calls passes no `queryClient`.
Only the types a mounted screen reads are watched, so a query left inactive
with a `staleTime` of `Infinity` can come back stale after its type changed
unwatched: give a watched type's query a finite `staleTime`.
When the session ends, in this tab or another of the origin, no answer read
under it is shown again. A TanStack query and a `useResource` read go back
to their loading state where they stand and are read again, so a mounted screen shows loading, then
the new answer or its error; `initialData` and `placeholderData` functions
run again over the emptied cache. A value the app itself hands
`initialData` on each render is the app's to drop. On the tab that signs
out, the read waits until a change read is answered, in case the browser
never left. An app's own slice is emptied through its optional
`removeQueries()`; a slice without it has every query invalidated instead,
which reads again but shows the old answer until the read settles.

`endSession()` ends the session's reads in the page: it drops every kept
answer in this tab, tells every other tab of the origin to drop theirs at
once (`BroadcastChannel`), and tells them again as this document leaves,
once the server has ended the session. `AppHeader`'s Sign out form calls it
on submit; an app that draws its own Sign out form (a menu, a settings
page) passes it as the form's `onSubmit` the same way, and the form still
posts to `SIGN_OUT_PATH`, which revokes the session on the server
(`SEC-22`).

```tsx
<form method="post" action={SIGN_OUT_PATH} onSubmit={endSession}>
  <Button type="submit" kind="ghost">Sign out</Button>
</form>
```

`createLiveClient`, `LiveQueryClient` and the types its options and answer
name (`LiveClient`, `LiveClientOptions`, `LiveQuery`, `LiveQueryEvent`,
`LiveFetch`, `LiveEvent`, `LiveEventListener`, `LiveEventTarget`,
`LiveListenerOptions`, `DraftForm`, `DraftRegistry`, `DraftStorage`,
`ReloadClock`) are a supported surface held under semver: a change to the
slice, a method's meaning included, is a major release.

| Method | What the adapter must do |
| ------ | ------------------------ |
| `getQueryCache().getAll()` | Return every query the app holds, each as `{ queryKey, isActive() }`. A key's first element is its `resource_type`, `<domain>.<resource>` as `list_changes` names it (`"billing.invoices"`, not `"invoices"` or `"/v1/invoices"`); `isActive()` is true while a mounted screen reads it. The engine watches the active keys' first elements that `resourceTypes` lists, and reads changes of no other type |
| `getMutationCache().subscribe(listener)` | Call `listener({ type: "updated", action: { type: "success" } })` each time one of the app's own writes succeeds, and return the unsubscribe. The engine then reads changes at once instead of at the next poll; any other event is ignored. A write sent through the client's `fetch` (any method but `GET`, answered 2xx) is already seen, so an app whose writes all go through it may return a listener that never calls back |
| `invalidateQueries({ predicate })` | For every held query whose `predicate(query)` is true, active or not, refetch the active ones now and mark the rest stale, so each reads again through the app's ordinary authenticated read when next mounted. The engine's predicate is true when the key's first element is a type the change read reported changed; it does not await the promise |
| `isMutating()` (optional) | Return how many of the app's own writes are in flight; TanStack Query's `QueryClient` has it. A build reload waits while it is above zero, so an adapter that has it also calls the mutation listener, with any event, when a write settles. A write sent through the client's `fetch` is already counted without it |

The engine owns the rest, whichever data layer drives it:

- **`fetch`**: the app's own (`createLiveClient`'s `fetch`), or the page's
  `fetch` where it gives none. The app sends every request through `client.fetch`, which
  puts each wait of a read, and of a write to its own origin, under
  `withDeadline`'s deadline (`readTimeoutMs`, 15 s by default) joined to the
  caller's signal (`DSN-20`); a write to another origin (an object-store
  upload) waits under its caller's deadline alone. An app whose single waits
  on its own API run longer sets `readTimeoutMs` to cover them. On every same-origin request it stamps the bundle's
  build and compatibility level (`API-20`) and reads the answer's
  `Actionspace-Build` and 426; a request to another origin (a third-party
  API, an object-store `PUT`) goes untouched and its answer moves nothing.
  Identical same-origin `GET`s in flight at once (same address, same
  headers, `Accept` among them, same plain init members) go to the server
  as one request, so a list a header count and its screen both read is
  audited once; each caller gets its own copy of the answer and its own
  abort, and the request is cut off once every caller has let go and none
  asks it again in that turn. A read never joins one sent before a write
  through `client.fetch` or a change read answered, or before the session
  ended. A read asked once a
  write answered waits until that write's change read answers (whatever
  it answers), so the change read's re-read joins it and each screen reads
  once per write; a hidden or stopped page, which reads no changes then,
  holds nothing. Another origin's request, a `Request` object and the
  change read itself are never shared.
  A `mountApp` app passes `client.fetch` as `mountApp({ fetch })`, and
  `browserApiClient` sends through it behind the session gate; a `GET` the
  page's boot data answers still sends nothing.
- **The bundle's build** is the page's: the root's `data-build`, which the
  capability package's `renderShellHtml` writes from its `build`, the same
  `AUD-06c` stamp the server's `mountRest({ build: { stamp } })` answers in
  `Actionspace-Build`. The app passes no `build` (to `createLiveClient` or
  `LiveProvider`); one it does pass wins over the page's. With neither,
  `createLiveClient` throws a `DesignSystemRefusal` naming
  `renderShellHtml`'s `build`.
- **The change read**: every `LIVE_POLL_MS` (10 s) plus up to
  `LIVE_POLL_JITTER_MS` (2 s) of jitter while visible, at once on becoming
  visible, on regaining network and after the app's write, nothing while
  hidden. A failure waits a full-jitter draw, a random 0 up to 10 s doubled
  per failure in a row, capped at 5 min, or the answer's `Retry-After` when
  that is longer, capped the same. A page whose change reads are answered
  401 and that gains a session without loading again (a screen just
  enrolled) reads changes at once when a `GET` through the client's fetch is
  answered 2xx with a watched query mounted; each watched query asks once
  until a change read is answered. `pollNow()` asks for one read.
- **A build reload**: an answer stamped with another build makes one
  reload pending. It runs after 30 s with no keydown, pointerdown or input
  and no dirty draft, at the next navigation (`notifyNavigation()`, or a
  `popstate`), or once the last dirty draft is saved, each after a random
  0-10 s. A history move (`popstate`, or the design system's router's
  `actionspace:navigate`, so an app on it reports none) counts only when
  the path changes, so a filter or search box writing its query to the URL
  as the person types does not reload under them; another router calls
  `notifyNavigation()` (`useLiveNavigation()`), which always counts. While a write is in flight (a non-`GET` through `client.fetch`,
  or `isMutating()` above zero) none of those moments runs; a navigation or
  save it held runs once the write settles. A tab reloads once per target
  build: the build is stamped in `sessionStorage`, so a host still
  answering it after the reload cannot loop the tab, and no build reload
  goes within 60 s of the last, so a host answering a new build each time
  cannot either. A 426 (`ERR-14`)
  rescues drafts and reloads at once, whatever holds the page; a
  `vite:preloadError` reloads once per 60 s. Forms join draft rescue through
  `client.drafts.register(formId, form)` and `client.drafts.markSaved(formId)`
  (`useDraft` under either provider); a control is kept by its `name`, or by
  its `id` when it has none, and one with neither is not kept. A draft is
  its person's, as the page's root names them (`data-person-id`): it comes
  back for them, also after they sign in again, and never for someone else.
  A page left open past its session restores none until it is loaded again.
  A page whose root names nobody loses its drafts when it is told the session
  ended; one whose session lapsed untold cannot tell the next person from the
  last, so a page with a sign-in names its person.
- **`holdReload(reason)`**: the app calls it when it starts something a
  reload would break (an upload, an agent turn, a sign-in redirect) and
  calls the release it returns when that ends. The reload waits for the
  release, then for the next safe moment above, or goes at a navigation.
  Under `LiveProvider` or `LiveClientProvider`, `useHoldReload()` returns
  the same function.
- **`onEvent(listener)`**: the app subscribes to the layer's build and
  reload events and gets back the unsubscribe. `{ type: "build_changed",
  build }` arrives once per new target build, except within 60 s of a
  build reload, when the build is not followed; `{ type: "reloading", reason }`
  arrives just before the page reloads, after draft rescue, with `reason`
  `"build"`, `"client_outdated"` (426) or `"chunk"`. A listener that throws
  is reported (`reportError`) and stops neither the reload nor the others.
- `start()` begins the read and binds the page listeners; `stop()` drops
  them. Nothing is shown (`DSN-15`).

```tsx
// ui/live.tsx: an app whose useData hook keeps its own cache
const live = createLiveClient({
  queryClient: {
    // Keys start with the resource type: ["billing.invoices", id].
    getQueryCache: () => ({ getAll: () => dataCache.entries().map(({ key, observers }) => ({ queryKey: key, isActive: () => observers > 0 })) }),
    getMutationCache: () => ({ subscribe: (listener) => dataCache.onSaved(() => listener({ type: "updated", action: { type: "success" } })) }),
    invalidateQueries: async ({ predicate }) => dataCache.refetchWhere((key) => predicate({ queryKey: key, isActive: () => true })),
  },
  // No fetch: the page's own. The build is the page's data-build: the server passes renderShellHtml the stamp mountRest sends.
  compat: COMPAT_LEVEL,
  resourceTypes: ["billing.invoices", "work.projects"],
});
// LiveClientProvider starts and stops the client and gives useDraft and useHoldReload their context.
mountApp({
  productName: "Invoices",
  timeZone: TEAM_TIME_ZONE,
  fetch: live.fetch,
  render: (root) => <LiveClientProvider client={live}>{render(root)}</LiveClientProvider>,
});

// An upload holds a waiting reload until it ends.
const release = live.holdReload("upload");
try {
  await browserApiClient().upload(link.url, link.headers, file);
} finally {
  release();
}
```

## The package

| Path                            | What it is                                                          |
| ------------------------------- | ------------------------------------------------------------------- |
| `src/index.ts`                  | The public surface: the provider, the gap components, the metric components, the code map, `auditRecordUrl`, `DesignSystemRefusal` |
| `src/theme.tsx`                 | `DesignSystemProvider`: `GlobalTheme` + `Theme` + the root class     |
| `src/theme-choice.tsx`          | `ThemeChoiceProvider`: the viewer's Match device, Light or Dark, kept in `localStorage` |
| `src/theme-config.ts`           | The React-free theme vocabulary: the four tokens, `DesignSystemConfig`, the runtime validation, the light and dark pair (`themePair`) |
| `src/config.ts`                 | The package's worked theme configuration — ADOPTER CONFIGURATION     |
| `src/states.tsx`                | `ScreenState`, the six `DSN-09` states and `DSN-15`'s conflict          |
| `src/metric-chart.tsx`          | `MetricChart`: a metric's series as a chart, one switch from the same rows in a table |
| `src/metric-rows.ts`            | The one reading of a metric's series both views render: bucket and dimension labels, values |
| `src/stat-tile.tsx`             | `StatTile`: a metric's value and its change, coloured by the better direction |
| `src/error-codes.ts`            | The `ERR-03` code → state map, `screenStateForRefusal` (a refusal as its screen state), and each code's person sentence (`DSN-15`) |
| `src/disclosure.tsx`            | `AgentLabel` and `AgentDisclosure` (`DSN-13`)                        |
| `src/diagnostic-identifier.tsx` | `DiagnosticIdentifier` and its typed config seam (`DSN-07`)          |
| `src/copy-outcome.ts`           | The one copy outcome both copy controls report: the whole value written, and "Copy failed" where the clipboard refuses or is absent (`DSN-07`) |
| `src/diagnostic-copy.ts`        | The `./diagnostic-copy` browser module: the copy on a page React never hydrates |
| `src/audit-link.ts`             | `auditRecordUrl`, the validated audit-console link                   |
| `src/refusals.ts`               | `DesignSystemRefusal`, `oneOf`, `refuseEscapeHatches`                |
| `src/two-step-confirm.ts`       | `useTwoStepConfirm` and `createTwoStepConfirm`, the guarded two-step confirm |
| `src/drift.ts`                  | `expectNoDrift`, the `./drift` entry point for a Playwright test     |
| `src/layout.ts`                 | The `./layout` entry point: side scroll, viewport, layout shift, settled motion, axe and focus-ring checks for a Playwright test; the focus ring's in-page probe is `src/focus-ring-probe.ts` (`DSN-29`) |
| `src/overlay.ts`                | `useScrollLock`, the scroll lock behind a full-screen layer          |
| `src/presence.ts`, `src/record-overlays.tsx` | `usePresence`, an element mounted closed then opened and held through its exit; `RecordModal` and `RecordSidePanel` on it (`DSN-22`) |
| `src/collapse.tsx`              | `Collapse`, the region an expand/collapse control opens, its height animated on `usePresence` (`DSN-22`) |
| `_presence.scss`                | What `usePresence` moves, on Carbon's motion tokens, still under reduced motion |
| `src/field-store.ts`           | `createFieldStore`, `useFieldValue`: typed text only its field renders on (`DSN-19`) |
| `src/testing/` | The `./testing` entry: `renderCostProbe`, a keystroke's render cost in a test, with `fieldLabelled` (a field by its label, as a person finds it) and `typeInto` (keystrokes as a browser delivers them) (`DSN-19`, `templates/ui-render-cost.test.tsx`); `measureFirstLoad`, which builds the app into a scratch directory and reads its first load, its gzipped eager bytes and where each source file was built to, over `firstLoad` and `htmlEntries` (`DSN-28`, `templates/ui-bundle.test.ts`); `holdAnimation`, which holds an element `usePresence` moves (a `Collapse`, a `Toast`, a record overlay) leaving or entering in a test DOM with no `getAnimations` but with `document.timeline` and a global `DocumentTimeline` (happy-dom, not jsdom), until the test's `finish()` (`DSN-22`) |
| `src/poll.ts`                   | `pollWhenVisible`: the one poll, backing off with full jitter and waiting out `Retry-After`, both capped at `maxBackoffMs` (5 min by default), each read under `withDeadline`'s deadline (`DSN-20`). Its clock, random roll, page targets and visibility are injectable for a test; the returned stop's `readNow()` reads at once, superseding the read in flight |
| `src/focus.ts`, `src/announce.tsx` | `useFocusOnceRendered`; `AnnouncerProvider`, `useAnnounce`, `Toast` (`DSN-24`) |
| `src/token-input.tsx`           | `TokenInput`, which never drops pending text (`DSN-25`)              |
| `src/zone.tsx`                  | `ZoneProvider`, `useZone`, `formatInZone`, `formatRangeInZone` (`DSN-26`) |
| `src/agent-text.tsx`            | `ExternalText` and `AgentProse` (`DSN-27`)                           |
| `src/approval-card.tsx`, `src/streaming-reply.tsx`, `src/diff-view.tsx`, `src/diff.ts` | The agent screens: `ApprovalCard`, `StreamingReply`, `DiffView` and `diffLines` |
| `src/agent-surface.tsx`         | `AgentSurface`, `BASE_RENDERERS`, `BASE_RENDERER_CATALOG`, `createRendererCatalog`, `defineSurfaceRenderer` (`DSN-30`) |
| `src/app-header.tsx`            | `AppHeader`, the one header every surface wears                      |
| `src/side-nav-header-items.tsx` | `SideNavHeaderItems`, the header's items as one item of the side nav's list (`DSN-23`) |
| `src/settings-page.tsx`         | `SettingsPage`, the frame the header's gear opens                    |
| `src/page-template.tsx`         | `PageTemplate`, a page's header (crumbs, title and status, summary, actions) and its tabs or content |
| `src/key-number-strip.tsx`      | `KeyNumberStrip`, the headline numbers in one full-width row        |
| `src/titled-tile.tsx`           | `TitledTile`, a block on its own layer with a hairline header       |
| `src/filter-bar.tsx`            | `FilterBar`, the page's filter controls in one row with the applied filters as removable tags |
| `src/bar-list.tsx`              | `BarList`, named amounts with a bar each, for a ranking or a breakdown |
| `src/sparkline.tsx`             | `Sparkline`, a key number's trend as a small area                   |
| `src/app/`                      | The `./app` entry, the browser runtime an app's client shares: the session gate, the API client, the router, the breakpoint hooks, the screen states and `useResource`, the team zone's calendar days, and `mountApp` ([§The app runtime](#the-app-runtime)) |
| `src/calendar/`                 | The `./calendar` entry: `Calendar`, a month grid beside week, work-week and day views on FullCalendar, with its team-zone day arithmetic in `days.ts` |
| `src/build/`                    | The `./build` entry, Node only: `buildAppUi`, an app's client build with esbuild and Sass |
| `src/lazy/`                     | The wrappers `buildAppUi` swaps in for Carbon's `DatePicker` and the `Calendar`, each a placeholder until its chunk loads, over `splitComponent` (`split.ts`) |
| `src/live/`                     | The `./live` entry: `createLiveClient`, the engine any data layer drives through its `LiveQueryClient` slice ([§`./live`: the data-layer seam](#live-the-data-layer-seam)), `LiveProvider`, its TanStack Query consumer, the change read (polled through `pollWhenVisible`), drafts, reloads, and `withDeadline` (`live/deadline.ts`), the per-wait deadline every request carries, for any read outside the provider too (`DSN-18`, `DSN-20`); `guardFocusAcrossViewTransitions` (`live/focus-guard.ts`, `DSN-29`) and `guardPressAcrossViewTransitions` (`live/press-guard.ts`), the press guard called once at startup and the focus guard by `RouteTransitions`; `endSession` (`live/resources.ts`), which an app's own Sign out form calls on submit. A field holding a credential-like value carries an autocomplete token, `data-no-draft` or `data-secret` |
| `src/stories/`                  | The `./stories` entry: a story file per component, plus Density, Layout and FormFragment, compiled into the package; `MINIMAL_PROPS`, `RENDERED_WITHIN` and `BASELINE_THEMES` in `index.ts`; the `./stories/location` paths in `location.ts` |
| `src/*.stories.tsx`             | The example page stories, not shipped: `DashboardPage` over `packages/capability`'s metrics example, `OverdueInvoicesPage`, and `BillingOverviewPage`, a hand-composed billing page over story-only routes |
| `baselines/`                    | The shipped stories' baselines, shipped with the package          |
| `styles.scss`                   | The mechanism: Carbon wiring, type classes, the root rule, the diagnostic identifier's row alignment, the agent label's width, popover fit and copy-link rules, the app header's layout, its tab rows' trailing-edge fade and its height (`--as-app-header-block-size`), the token input's suggestion list (`.as-ds-token-input__suggestions`), the quiet text and the page, tile, strip, bar list and filter bar layout, the numeric column alignment, the layer tokens, `ScreenState` loading's held height and 200 ms reveal, the reduced-motion hold on skeletons, the theme cross-fade's and the router's screen-change timing, and `@use` of the font and pointer-focus partials |
| `_pointer-focus.scss`           | No focus ring for a pointer act, Carbon's for the keyboard (`DSN-29`) |
| `charts.scss`                   | The opt-in charts entry: Carbon Charts' stylesheet, imported by a screen that draws a `MetricChart` |
| `calendar.scss`                 | The opt-in calendar entry: FullCalendar's skeleton and forma theme on Carbon tokens, imported by a screen that draws a `Calendar` |
| `_fonts.config.scss`            | The adopter's `@font-face` blocks — ADOPTER CONFIGURATION            |
| `test/`                         | The component and unit tests, `theme.test.tsx` among them            |
| `test/visual/`                  | The Playwright pixel check, its config and server, the phone, axe, motion and focus specs, `drift.spec.ts` and `layout.spec.ts`, `fixture-app.ts` and `fixtures/` (the apps the `motion-*.spec.ts` files build with `buildAppUi` and drive through the package's view transitions), and `__screenshots__/` beneath it: the tracked references |
| `.storybook/`                   | Storybook config: react-vite, the provider decorator, the theme toolbar, a11y, telemetry off |
| `fonts/`                        | The four vendored woff2 faces and their license                      |

```sh
pnpm run storybook                              # dev server, port 6006
pnpm run storybook:build                        # static build, the mechanical check
pnpm run test:visual                            # stories vs the committed baselines, in the pinned Playwright image's browser
pnpm run test:visual --update-snapshots         # rewrite the baselines there, after a meant change
```

`GlobalTheme` alone only provides the theme through React context and renders
no element; `Theme` is what applies Carbon's theme class to a real element.
`DesignSystemProvider` composes both, validates the configured theme pair
(`src/theme-config.ts`), and its `as-ds-root` element paints the themed
background, because a theme class defines the custom properties and does not
fill the viewport with them.
