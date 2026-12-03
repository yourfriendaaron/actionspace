# Design system runsheet

> Tier 2 guide · Status: draft
> Governs: building `packages/design-system/` or the first screen in any app
> Paths: `packages/design-system/**`

Build this once per platform, before any app's interface stage
(`new-app-runsheet.md`); an app that reaches it without one grows its own, and
the second app disagrees with the first.

The design system is IBM Carbon v11, adopted whole through `@carbon/react`,
not ported: no token pipeline, no component set of our own. Authored here: the
theme, the fonts, the gap components and tokens Carbon lacks, and the
Storybook loop that renders them. This repository's build is recorded in
`packages/design-system/GUIDE.md`.

**The failure this prevents:** an agent given free-form CSS writes misaligned
icons and overlapping labels, and the director finds them in screenshots: an
unbounded vocabulary and no feedback loop. Stages 3 and 7 fix it; skip either
and the director does visual QA by hand.

## Who does what

| Step | Who |
| --- | --- |
| Choose the theme and any brand accent | Director |
| Judge whether a screen feels right | Director |
| Everything else | Agent |

Theme and accent are brand; whether an interface is good is no machine's
check (`guides/enforcement.md`).

## Stage 0: Decisions to write down first

| Decision | Default |
| --- | --- |
| Theme | A stock v11 light and dark pair: white (g10 acceptable) and g100 |
| Typeface | IBM Plex, Carbon's default, under the SIL Open Font License |
| Accent | Stock Carbon blue unless the director says otherwise |
| Density | Carbon size props and compact type tokens; no platform density axis |

Every surface serves both: it follows the device's light or dark setting,
and the viewer overrides it with the Theme control the design system's
header carries in one place on every surface (`GUIDE.md` "AppHeader",
"ThemeChoiceProvider"). The decision is which light and which dark theme;
both are audited for contrast from the first screen.

Record the answers in `ADOPTION-MANIFEST.md` "Steps completed". A gap
component or token is recorded in `GUIDE.md` "Deviations", not as a
departure. This repository keeps its answers in
`packages/design-system/GUIDE.md` "Design decisions".

## Stage 1: Install and configure

In `packages/design-system/` (`DSN-03`):

1. Install `@carbon/react`; `@carbon/styles` and `@carbon/icons-react` come as
   its dependencies.
2. Import `@carbon/styles` and configure `GlobalTheme`. `Theme` and `Layer`
   nest a theme; `useTheme` reads it. Theming is `--cds-*` custom properties,
   with no runtime style engine.
3. Load IBM Plex.
4. Gap tokens: `DSN-01`.

**Telemetry off at setup**: internal tools shipped to client companies on a
deny-by-default posture phone no one (`DSN-14`).

1. Refuse the telemetry `postinstall` at the source: `pnpm-workspace.yaml`
   sets `ignoreScripts: true` and lists `@ibm/telemetry-js`, every `@carbon/*`
   package and every `@ibm/plex*` face as `false` in `allowBuilds`. A package
   absent from that map fails the install.
2. Export `IBM_TELEMETRY_DISABLED='true'` wherever installs run
   (every install and CI; npm runs postinstalls by default).
3. Storybook: `disableTelemetry: true` in config and
   `STORYBOOK_DISABLE_TELEMETRY=1` in the environment; only the variable stops
   the boot event, which fires before config is read.

## Stage 2: Density

Where `DSN-12` lands: compact on the audit console, registry and job queues;
defaults where a person reads a summary and decides. No component branches on
density; Carbon's announced full-page density modes are taken upstream when
they ship.

## Stage 3: Layout

**This stage fixes misalignment.** Page layout is Carbon's `Grid` and `Column`
on its 2x grid. The app frame is `AppHeader`, never a side nav: the
adopter's logo 16 px high (`logoWidth` reserves its box; `logoDescent`, its
wordmark's descent below the glyph baseline in px, sets it on the name's
baseline) beside the app's lowercase name, its pages as top tabs (`subTabs` the optional second row for
a section's pages), and `signOutAction`, the web-session kit's
`/auth/logout`; from 1056 px the top tabs that do not fit the bar are in its
More menu, and below it in the side menu. An app's
favicon is a 32 px tile: `rx` 6, `layer-01` fill, a 1 px `border-strong-01`
ring, one `icon-primary` glyph of the adopter's and one `interactive` accent
(g10: `#ffffff`, `#8d8d8d`, `#161616`, `#0f62fe`). An agent not
writing CSS cannot express `margin-top: 13px`. Ship
no in-house layout primitives (`DSN-14`); the ban on style props and raw
values is Stage 6's lint rule. The visual config carries a 375 px project,
so every story's side-scroll check runs at phone width (`DSN-21`).

## Stage 4: Every state, as a story

Build `ScreenState` from Carbon components (`Skeleton`, `InlineNotification`)
and give each `DSN-09` state a Storybook story (`ScreenState.stories.tsx`).

The correlation id on the error state turns a thirty-minute support
conversation into thirty seconds. Frozen and over the limit come from pipeline
step 3: a freeze is deliberate and will be lifted, a rate limit clears on its
own.

`ScreenState` is the one shared rendering keyed on error code, so one test
over that mapping covers every screen. Refused: a derived per-screen state model
(it goes stale silently) and generated per-state browser tests.

## Stage 5: Agent disclosure

`DSN-13`: a reader who cannot tell whether a person or an agent acted cannot
consent to either. Build `AgentLabel` and `AgentDisclosure` on Carbon's
`AILabel`. The label says what was decided; its popover reads why, then the
sources it rests on as links (`sources`, http and https only), then a link
that copies the audit id and, where a console is configured, a link into the
audit record (`auditRecordUrl`), which needs the kernel's audit log (its
stage 1, `ADOPTION.md`). Placement rules:
`packages/design-system/GUIDE.md` "Agent disclosure". Style it with Carbon for
AI, never as a status color: authorship is not a warning, and styling it as
one teaches readers to dismiss it.

## Stage 6: Enforcement

Add `no-arbitrary-style-value` (`guides/enforcement.md`): no inline hex, raw
font size, off-scale spacing, or arbitrary utility value (`mt-[13px]`). Also
banned: a second styling system (no Tailwind) and `cds--` overrides outside
`packages/design-system/` (restyling Carbon is the `DSN-14` defect). An
adopter's own element, built where Carbon ships nothing, uses Carbon tokens
and `@carbon/react/scss/*`, and is listed in `doctrine-local/deviations.md`. Write the
rule's rationale at length atop its file, since it fires on changes that look
fine and an unexplained rule gets disabled, and its gap: it matches shape, so
a banned value reached through a variable passes.

Copy `templates/ui-render-cost.test.tsx` once per text field in the frame
(`DSN-19`). An input never rewrites `event.target.value` in `onChange`,
which jumps the caret: filter in `beforeinput` or restore the selection.
Copy `templates/ui-bundle.test.ts` and set the app's eager-JS ceiling,
`EAGER_JS_GZIP_BYTES`, in it (`DSN-28`). Every page spec runs axe (`DSN-23`).

## Stage 7: The visual feedback loop

**The second fix.** Without it the agent writes blind and the director is the
only renderer; with components in `node_modules`, Storybook is the agent's
truth for what a Carbon component does.

1. **Storybook as the surface**: iterate one component in isolation, not
   inside a running app behind sign-in. Telemetry off per Stage 1.
2. **A screenshot loop**: a browser tool the agent drives to render, look and
   correct before handing over. Prefer screenshots to an accessibility-tree
   dump per interaction: far more tokens on a dense screen, no more
   information.
3. **Component visual tests**: every story is a baseline, so a Carbon upgrade
   that breaks forty screens fails as a diff. A story whose markup equals a
   kept story's (a component handing its state to `ScreenState`) is tagged
   `no-baseline` and held by that story's baseline; a browser-free test holds
   the markup equal.

Stage 3 removes the ability to write a wrong value; this stage stops a wrong
result shipping.

## Stage 8: Live pages

Every app's first screen is live with no opt-in step (`DSN-18`). The
package's `./live` entry is the layer (`GUIDE.md` "`./live`: the data-layer
seam"); each app wires it:

1. **Server:** `defineListChanges` registered over the wired change-mark
   store, watching the app's listable types; a type whose change timing is
   sensitive stays out of `watch` (`new-app-runsheet.md` "The change read").
2. **Page:** `LiveProvider` around a TanStack Query app's routes, or
   `createLiveClient` built over the `LiveQueryClient` slice by any other
   data layer and mounted with `LiveClientProvider`, with every request sent through the layer's `fetch` for the
   build headers (`API-20`) and each form under `useDraft`
   (`new-app-runsheet.md` "Live pages").
3. **Host:** `DSN-18a`, per `guides/platform-adapters.md` "Hosting platform".

## Closing checklist

Record completion in `ADOPTION-MANIFEST.md` "Steps completed" (here:
`packages/design-system/GUIDE.md`).

- [ ] `@carbon/react` declared a peer of `packages/design-system/` and installed by the adopter
- [ ] `GlobalTheme` configured, IBM Plex loaded, `@carbon/styles` imported
- [ ] Carbon and Storybook telemetry off both ways (§"Stage 1: Install and configure")
- [ ] Light and dark themes chosen and recorded
- [ ] Density via Carbon size props and compact type tokens
- [ ] Gap components and tokens recorded per `templates/tokens.example.json`: the platform's in `GUIDE.md` "Deviations", an adopter's in `doctrine-local/deviations.md`
- [ ] Every `ScreenState` state is a story
- [ ] `AgentLabel`/`AgentDisclosure` live with the audit link, styled by Carbon for AI
- [ ] `no-arbitrary-style-value` in the lint gate, rationale and gaps written down
- [ ] Storybook running, screenshot loop wired, story baselines committed
- [ ] Stories pass at 375 px; every page spec runs axe
- [ ] A render-cost test per text field in the frame; the eager-JS ceiling set
- [ ] The first screen live: change read registered, live layer mounted, host meeting `DSN-18a` (§"Stage 8: Live pages")
- [ ] The director has seen the first real screen and judged it right

## Rule rationale

Rationale for `DSN-09`, `DSN-12`, `DSN-13` and `DSN-14` sits in Stages 4, 2, 5
and 1/6.

- **Visual language versus information display.** Color, type, spacing and
  component style may vary between app families (`DSN-04`); what may be put
  in front of a person may not. Reaching for a `DSN-04` exception to make a
  screen calmer is how one system becomes two. Operator-facing is not
  unstyled: the consent screen is where a user decides whether to trust an
  agent with their data.
- **`DSN-07`.** A raw id in an email means nothing to its recipient and leaks
  a little; identifiers belong in URLs, payloads and logs.
- **`DSN-10`.** A validation rule only the UI enforces is a suggestion an agent
  routes around.
- **`DSN-11`.** The platform ships to client companies, so a system licensed
  only for its owner's products cannot be a source; style, asset and icon
  packages often carry a stricter license than the component code.
