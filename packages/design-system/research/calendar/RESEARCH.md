# Calendar component: research (as-ai04)

The design system's `Calendar`: a month view (fixed 6x7, configurable week
start, prev/next/today, a "Month YYYY" title, today and out-of-month days
marked), week and day views, per-day items in time order capped with
"+N more", event chips (time, title, secondary line, hover title, href or
onSelect), click or drag range select controlled through props, one team
time zone, Carbon tokens in every theme, full keyboard and screen-reader
support, a compact month and day list at 375 px, and empty and loading
states. The floor is what a FullCalendar 7 calendar already gives an app.

Reader notes: `notes-a-fullcalendar-schedulex.md`, `notes-b-rbc-headless.md`,
`notes-c-a11y-mobile.md`, from `reader-brief.md`. Grades: A controlled or
large n, B one team or small n, C anecdote, V vendor guidance.

## Findings

| Claim | Grade | Source |
| --- | --- | --- |
| `@fullcalendar/react` 7.1.5 (2026-11-12) is MIT; month, week, day, `+N more`, `selectable` range select and custom event content are all in it. Only timeline, resource and print views are paid. | A | npm registry metadata; github.com/fullcalendar/fullcalendar LICENSE, premium page (opened) |
| FullCalendar renders under `react-dom/server` with no `window`, and injects no `<style>`: its CSS is three files, about 5.5 KB gz. | B | reader A's own `renderToString` and esbuild runs |
| Daygrid, timegrid, interaction and forma bundle to about 85 KB gz without React; react-big-calendar with DnD is about 85 to 99 KB, Schedule-X about 50 KB. | B | reader A's esbuild run; a competitor's esbuild comparison (upper bound) |
| FullCalendar 7.1.2 moved its grids from `role=grid` to `table`, since JAWS switched to forms mode on an event; day events are a list, day cells carry the full date as hidden text. | A | v7.1.2 release notes (opened), #6641 |
| FullCalendar has no roving arrow-key navigation and no keyboard date select: both open, milestoned v9. | A | issues #6527, #6528 (opened) |
| Expert guidance: a calendar people mostly read is a table, with arrow keys between days layered on; the APG date picker keys are arrows, Home/End, PageUp/PageDown. A grid cell holding several widgets breaks the grid pattern. | C, V | Higley, Roselli posts; WAI-ARIA APG (notes C) |
| Keyboard equivalent of drag range select (WCAG 2.5.7): Enter on the start, Enter on the end, Shift+arrow to extend, announced in a live region. | C, V | React Aria RangeCalendar docs; WCAG 2.5.7 (notes C) |
| 375 px pattern: compact month with dots or a count per day (hidden from screen readers) plus a list of the chosen day. | C | Google, Apple, Outlook mobile layouts (notes C) |
| Schedule-X: drag-to-create and range draw are paid; `renderToString` returns an empty div; it pins `temporal-polyfill` 0.3.2, which conflicts with FullCalendar's `^1.0.7`. | B | reader A's runs; vendor store via DeepWiki (pricing page 502) |
| react-big-calendar: 2 releases in 12 months, both maintenance; screen-reader gaps open for years (#2488, #2313, #2762) and the fix PR #2800 closed unmerged; time zone only through a global localizer. | A, B | npm registry; GitHub issues (notes B) |
| React Aria `useCalendar`/`useRangeCalendar` give an accessible date grid but no events, "+N more" or hour grid. Temporal ships in Chrome, Edge, Firefox and Node 26 but not Safari, so a polyfill is needed. | V, A | react-spectrum docs; caniuse (notes B) |
| No major design system (Carbon, Atlassian, Primer, GOV.UK, Material 3) ships an event calendar; Carbon's team declines "full calendar territory" (#21973). | V, B | notes B |

Single-source claims: the bundle sizes, the SSR result and the Schedule-X
pricing each rest on one run or one page.

## Options

1. **FullCalendar 7 wrapped in the design system** (recommended). The grids,
   event layout, `+N more` popover, range select by pointer, time zone and
   SSR come from a maintained MIT library already in production use.
   The design system adds the Carbon toolbar, the token remap, the keyboard
   layer FullCalendar lacks (roving day focus and keyboard range select), the
   empty-day text, and the compact view. Cost: about 85 KB gz for an app that
   imports `./calendar`, and none for one that does not.
2. **Homemade on the team-zone helpers or React Aria.** Full control of the
   markup, but week and day time grids (overlapping events, all-day row,
   now line), the more popover and pointer drag select are all ours to build
   and keep. Weeks more work for what option 1 already does.
3. **Schedule-X.** Out: no server render, and range select is paid.
4. **react-big-calendar.** Out: thin upkeep, stalled accessibility, global
   time zone only.

**Inference:** option 1 meets every requirement above,
holds that floor by construction (same engine and theme), and keeps the
part only we can do well, keyboard and screen-reader behaviour, in our code
where tests cover it.

## Outside check

The likeliest failures are the keyboard layer and a day boundary in the team
zone. Checks that are not this author's review: an axe pass on every story
(Storybook's a11y addon), a test that walks the month by keyboard and selects
a range with Enter and Shift+arrow, a test across a DST change in a zone west
and east of UTC, and pixel baselines in each theme at 375 px and at desktop
width.

## Call

**Proceed** with option 1.

## Feature set (as-ws6m)

Reader notes: `notes-d-features-library.md` (FullCalendar 7.1.5 options and
issues), `notes-e-ux-polish.md` (calendar product interaction patterns).

| Claim | Grade | Source |
| --- | --- | --- |
| `@fullcalendar/rrule` 7.1.5 is MIT, peers `rrule ^2.6.0`; built-in recurrence is daily or weekly with no exceptions or interval. | A | npm registry; FullCalendar recurring-events docs |
| A `TZID` in DTSTART is read as system-local and ignores `timeZone` (#7921, open, 6.x thread); the maintainer's route is local wall-time `dtstart` under the calendar's `timeZone`. | B | GitHub #7921 |
| `plugins` is a reactive prop in 7.1.5; `views` is not dynamic. | A | installed source, docs |
| No keyboard move or resize in v7 (#2535, v9 milestone); the maintainer's planned design is a popover with "Move event" and "Change event duration", then arrows. Accessible schedulers use Enter grab, arrows by the snap, Shift+arrow for the end, Enter drop, Escape cancel, announced. | A, B | GitHub #2535; CoreUI and scheduler docs |
| `eventDrop`/`eventResize` carry `revert()`; long-press defaults to 1000 ms; dragging between views is unsupported; #7619 (React state re-init can drop `eventDrop`, 6.x). | A, B | FullCalendar docs; GitHub |
| No native second time axis (#3964 open since 2017); v7 renames slot label hooks to `slotHeader*`. | B | GitHub |
| `datesSet` reports the visible range; there is no built-in prefetch. | A | FullCalendar docs |
| Carbon durations 70/110/150/240/400/700 ms, productive easing `cubic-bezier(0.2,0,0.38,0.9)`; exits shorter than enters. | A | Carbon motion docs; Material 3 |
| No indicator under 1 s; keep the previous range on screen while the next loads; CLS at most 0.1, INP at most 200 ms. | A | NN/g; web.dev |
| Shared shortcuts: `t`, `j`/`n` next, `k`/`p` previous, `c` create, `z` undo, `d`/`w`/`m` and `a` agenda for views, `?` help. | A | Google Calendar help; Notion Calendar docs |
| An undo toast after a move (about 10 s); a recurring move asks this occurrence or the series. | B | OneCal, PrimeCal docs |
| Phones default to an agenda; tap-hold drags. | A, B | Google, Fantastical, Morgen |

Single-source claims: the rrule DST behaviour, the undo-toast duration and
the plugin-after-mount behaviour, which a lane test settles.

**Inference, settled for the build:**

- Each feature is a module under `src/calendar/features/`, imported with
  `import()` only when its prop is on, adding its plugin to the reactive
  `plugins` array; a test proves a bare calendar loads none of them.
- Recurrence uses `@fullcalendar/rrule` with `rrule`, in their own chunk,
  loaded only when an event carries a rule; `dtstart` is written as team-zone
  wall time, and a test across a DST change in a zone west and east of UTC
  holds it.
- Keyboard move and resize follow the maintainer's design: the event popup
  offers Move and Change duration, then arrows step by the snap, Enter drops
  and Escape cancels, each step announced. Pointer drag is FullCalendar's.
- A change the app refuses reverts; an accepted one offers Undo for 10 s.
- The second zone is a second label in the time axis (`slotHeaderContent`).
- Range loading is `onRangeChange` from `datesSet`, with the neighbouring
  ranges reported for prefetch; events already shown stay while the next
  range loads, and the skeleton waits 1 s.
- Motion uses Carbon durations and productive easing, only under
  `prefers-reduced-motion: no-preference`.

## Outside check (features)

The likeliest failures are a dropped `eventDrop` after a re-render, a
recurrence shifted by a DST change, and an opt-in chunk loaded by a bare
calendar. Each has a named test; the epic audit reads the whole diff.

**Proceed.**
