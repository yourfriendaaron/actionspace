# Notes B: react-big-calendar, headless and homemade route, other design systems

Searched 2026-11-19 with Exa, the npm registry, bundlephobia and the GitHub API (`gh api`). About 20 tool calls. Pages were fetched as search highlights unless the "opened" column says "full".

## Summary table by candidate (Q1 to Q5)

| Candidate | License | Free tier covers the asked features | Size gz (source) | A11y | Time zone | Upkeep | Styles |
|---|---|---|---|---|---|---|---|
| react-big-calendar 1.20.0 | MIT, no paid tier | Month, week, day, agenda, custom components, DnD addon (move/resize). "+N more", slot-select drag: prior knowledge, not re-verified this session | 53.3 kB main only (bundlephobia); 84.9 kB with DnD and date-fns, 98.6 kB with DnD and Luxon (competitor's esbuild measurement, CSS excluded) | Weak, many open issues | Only through localizer default zone (moment-timezone, Luxon, Dayjs); not date-fns | 2 releases in 12 months, both dependency bumps | Compiled CSS file + Sass; no runtime style injection |
| @internationalized/date + react-aria hooks | Apache-2.0 | Date math and a single-month or multi-month date grid with range select. No events, no week or day time grid | @internationalized/date 11.1 kB; @react-aria/calendar 24 kB but its dependency `react-aria` is 178.9 kB as a barrel (tree-shaken size not measured) | Best of the set for a date grid | Real IANA support (ZonedDateTime) | ~210 releases in 12 months, Adobe | None (headless) |
| date-fns 4.4 + @date-fns/tz 1.5 | MIT | Date math only, you build everything | 17.5 kB + 2.0 kB (whole-package bundlephobia, tree-shaken far less) | none | `TZDate` / `tz()` context | 5 and 1 releases in 12 months | none |
| temporal-polyfill 1.0.8 (fullcalendar) | MIT | Date math only | 19.5 kB (bundlephobia); 20.5 kB for `/global` (Moltenship measure) | none | native | 10 releases in 12 months | none |
| @js-temporal/polyfill 0.5.1 | ISC | Date math only | 45.2 kB (bundlephobia, incl. jsbi) | none | native | last release 2025-03-31, 0 in 12 months | none |
| use-lilius 2.0.5, dayzed 3.2.3 | MIT | Month grid and selection state only | 2.0 kB, 2.6 kB | dayzed claims WAI-ARIA primitives | none (use Date) | last release 2024-03 and 2022-05: dead | none |
| @h6s/calendar 2.2.0 (toss) | no license field in npm metadata | Month, week grid state only | 2.5 kB | none | none | 2 releases in 12 months | none |
| TanStack Time (`@tanstack/time`) | not checked | Headless engine: month/week/day, events, move/resize, recurrence | not measured | not checked | Temporal-backed `timeZone` option | Pre-1.0 (`library_version 0.0.0`), v1 PRD issue opened 2026-06-21, 21 open issues | none |

## Q1 and Q4: react-big-calendar

- Repo moved from `jquense/` to `bigcalendar/react-big-calendar`. 8,765 stars, 130 open issues (GitHub API), MIT.
- Releases from the registry: 1.18.0 (2025-02-24, React 19 peer), 1.19.0 to 1.19.2 (2025-05-28), 1.19.3 (2025-06-12), 1.19.4 (2025-06-16), then nothing for 11 months, then 1.19.6 (2026-05-29) and 1.20.0 (2026-06-01). The two 2026 releases are release-pipeline and "update dependencies" commits (294 files changed, mostly tests and docs). Releases in the last 12 months (since 2025-11-19): 2. Maintainers on npm: 3 (one is the original author, `cutterbl` does the work).
- Declared peers: `react ^16.14 || ^17 || ^18 || ^19`. `uncontrollable ^7.2.1` is a dependency; open PRs #2805 (2026-06-14) and #2738 (2025-03-31) say it needs an upgrade "for React 19 compatibility". Closed React 19 issues: #2782 "React 19, bad rendering" (2025-11-03), #2785 "outdated JSX transform warning in React 18/19" (2025-11-20).
- `dependencies` in npm metadata include moment, moment-timezone, luxon, dayjs, globalize, lodash, lodash-es. A Medplum engineer notes they are listed but not in the browser bundle if you do not import them.
- Maintainer plan: issue #2255 "Our Next Big Calendar" open since 2022; the maintainer said in 2024 the next version would build on TanStack Time. TanStack Time is still pre-1.0. No rewrite shipped.
- Size: bundlephobia reports 53,286 B gz for `react-big-calendar@1.20.0` main entry (186,981 B min), without localizer, DnD addon or CSS. The Moltenship page measured an esbuild bundle of month, week, day, agenda, DnD and Luxon: 323 kB min, 98.6 kB gz; with date-fns instead (no time zones): 84.9 kB gz. Moltenship sells a competing calendar, so grade B and treat as an upper bound. FullCalendar 7.1.2 in the same test: 84.3 kB gz.
- Free tier: all MIT, no paid tier (codecudos, pistack). "+N more" popup, `selectable` drag range and custom components exist per its docs (prior knowledge, not re-verified here). DnD addon is CommonJS at `lib/addons/dragAndDrop`; the Moltenship note says that path brings a second copy of some modules.
- No native recurrence, no resource views (codecudos, pistack). Both are outside our asked scope.

## Q2: react-big-calendar accessibility (open issues)

- #2488 "Screen Readers should read month & year": open, 2024-01-16. Day cells read only the day number. Maintainer: "Accessibility is a large problem in Big Calendar, and improvements are on our radar for the 'next' version."
- #2538 "ARIA role that requires child roles": open (reopened 2026-05-19). `div[role=row]` contains the "show more" `button[tabindex]` with no `cell` parent; a commenter confirms `role="cell"` fixes it.
- #2313 "A11y issue with tabbing": open, 2022-12; Tab visits all 7 date buttons in a week row before reaching an event in that row (still present in 1.8.1).
- #2762 "Events not accessible with keyboard": open, 2025-07.
- #2776 / PR #2800: month events lacked `role="button"` and `tabIndex`; PR (2026-05-17) closed unmerged for inactivity on 2026-07-24, issue auto-closed.
- #2764 "Dropdown controls not accessible with keyboard using tab or arrow keys in Windows": open since 2025-07-11.
- PR #1863 (2021) added roles to the month view only; its author wrote the week view "will be basically invisible for the time being to screen-reader users". A 2025 commenter still gets events read after the whole row of dates.
- Open issues matching "accessibility OR a11y" in the repo: 4 (GitHub search); several a11y reports are closed by a stale bot and reopened.
- **Inference:** RBC gives no grid roving-tabindex or arrow-key model; keyboard users tab through every day button. Closing the gap means forking or wrapping. Moltenship also lists "keyboard editing" as missing.

## Q3: time zones

- RBC: no `timeZone` prop. Zone comes from the localizer: moment-timezone via global `moment.tz.setDefault(...)` (official guide), Luxon and Dayjs "operate in a similar fashion" (global default). Per-instance Luxon zone is open as PR #2293 (since 2022-11, still open 2026-05-29); a user's hack is to subclass `DateTime.fromJSDate` with a `zone`. The date-fns localizer cannot take a zone (Moltenship, #2450 comment). Event props are `Date` objects, so values are the browser's local clock reinterpreted.
- RBC DST bugs on record (all closed by bot 2026-05-19 unless noted): #2450 week view shifted an hour in DST week (moment and dayjs; date-fns and globalize shifted only the DST day), #2466 (min/max one hour early, moment fix in 1.6.9 did not cover `moment.tz.setDefault`; comment 2026-03-10 says cause is Date plus moment mixing), #2380, #2388, #2777 "Duplicate time labels in time gutter during DST transitions" (2025-09-23), #2718 repeating dates in Cairo zone (2025-02-03), #2376 multi-day event spans wrongly when zone differs from the machine (PR #2819 fixes "when the calendar's zone is ahead of the computer's"). PR #2722 (open) for Luxon `set` vs `plus` slot dates in DST. Moltenship: "the localizers adjust time slots for DST, but a bug remains open."
- @internationalized/date: `ZonedDateTime` with IANA zone, `toZoned(date, tz, disambiguation)`, `toTimeZone`, DST-aware `add`/`set`, disambiguation `earlier|later|compatible|reject` (docs). Pure data math, independent of the browser zone; uses `Intl.DateTimeFormat` for offsets.
- date-fns: `@date-fns/tz` `TZDate` carries the zone, date-fns functions work on it. Not measured here; no DST bug search done.
- Temporal: `ZonedDateTime` native; `compatible` disambiguation matches Date, Luxon, date-fns, RFC 5545 (TC39 docs).
- **Temporal browser support, 2026-11-19:** Chrome and Edge 144 (shipped 2026-01-13/15), Firefox 139 (2025-05-27), Node 26 (2026-05-05), Bun 1.4, Deno 2.7. Safari: not in 27.0 to 27.2 stable; Technology Preview 249 only (caniuse, webstatus.dev, tracker 2026-11-07); no iOS Safari. caniuse global usage 72.14% (Chrome 144+ and Edge 144+ and Firefox 139+). **Inference:** a polyfill is needed for all Safari and iOS users; 19.5 to 20.5 kB gz (temporal-polyfill) is the lighter option; @js-temporal/polyfill is 45 kB, `0.5.1` marked alpha-era, last released 2025-03-31.

## Q2 and Q5: react-aria, headless hooks

- `useCalendar` / `useRangeCalendar` (+ `useCalendarGrid`, `useCalendarCell`): ARIA grid pattern; each day a button in a `gridcell`; only the focused day is in the Tab order; arrows move by day/week, Home/End first/last day of month, PageUp/PageDown month, Shift+PageUp/Down year, Enter or Space selects, Escape drops an in-progress range (shadcn.io mirror, Adobe blog). Cell `aria-label` has weekday, date, selected/today/disabled; range changes announced through a live region with `Intl.DateTimeFormat#formatRange`. Hidden next-page button for touch screen readers. Drag over dates on touch to select a range. `visibleDuration`, `firstDayOfWeek`, `weeksInMonth` props. Note the doc quote: "Display one or more months at once, or a custom time range for use cases like a week view" (week as a one-row grid, no hour axis).
- Lacks (**Inference** from the API lists): no events, no per-day items, no "+N more", no time grid, no event layout, no mouse drag across days beyond range selection by pointer (supported for range), no 6x7 forced grid (it uses weeks in the month; `weeksInMonth` prop can force 6). Focus is per day button, so event chips inside a cell would need own focus handling against its grid keys.
- Authority: Adobe, 213 releases of @internationalized/date in 12 months, latest 3.12.4 on 2026-10-08; react-spectrum has 673 open issues, 9 open `RangeCalendar` issues.
- Styling: unstyled; data attributes (`data-selected`, etc.) and render props, so Carbon tokens apply directly in our own Sass. No runtime `<style>`.
- SSR: `react-aria-components` Calendar lists `client-only` as a dependency (npm metadata); the shipped Calendar renders under SSR in the docs examples (not tested here).

## Q5: react-big-calendar styling

- Ships `react-big-calendar/lib/css/react-big-calendar.css` plus Sass sources (`src/sass/*.scss`: variables, month, time-grid, event, toolbar). Sass variables only, no CSS custom properties; to use `--cds-*` tokens you override the compiled selectors or compile their Sass with variable values set to `var(--cds-...)`. No runtime injection, so CSP is fine. DnD has its own `styles.scss` and `styles.less`.
- SSR: 2019 fix for `window.Map` (PR #1195); the lifecycle-only `window` uses are safe under `renderToString`. A 2026 vendor post and issue #2631 say Next.js needs `ssr: false`; not verified for plain `react-dom/server`. A container height is required or nothing shows.

## Q6: who runs it, how it failed

- Grafana `business-calendar` plugin still on RBC (renovate bump to 1.20.0, 2026-06-02).
- Medplum (EHR): draft PR #9282 (2026-05-21 to 2026-06-26) moves scheduling from RBC to FullCalendar v7: "Rendering the calendar ... feels much snappier under FullCalendar than React-Big-Calendar"; notes RBC lists dayjs, luxon, moment as dependencies. Grade C/B.
- Bryntum comparison (vendor, 2025-11-12): RBC becomes laggy with many resources and events, no virtual rendering. Moltenship: "Reports about large data were closed by a bot, and a fix isn't merged." Both vendors.
- Two a11y complaints came from company teams ("flagged as an accessibility issue by my company", #2488) and a Microsoft-linked tester (NVDA, #2776).
- No postmortem or blog post from a named production team found.

## Other design systems: event calendar or only date pickers?

- **Carbon** (`@carbon/react`): DatePicker only (simple, single, range; flatpickr, being replaced by a Labs refactor, issue #22427 open 2026-06-10). Issue #21973 (2026-04-07) asks for event dots on days; Carbon team (2026-06-09) leans toward "exposing a cell renderer as an extension point" and says event dots risk "scope creep into full calendar territory". Issue #18310: a "Calendar workgroup" (IBM) contributed a unified calendar with month, week and day views and a mini calendar; closed 2026-05-14. Carbon Labs Storybook has a `Components / Calendar` docs page whose contents are still template placeholders ("propertyName"). I found no stable or published Calendar in `@carbon/react` or `@carbon/ibm-products`. Not verified: whether the Labs component is installable.
- **Atlassian**: `@atlaskit/calendar` 19.6.0, Apache-2.0: month date-selection calendar, announced "as a table"; its own docs say use date picker instead. No events grid.
- **Primer (GitHub)**: DatePicker is an "internal component ... not available for external use". No event calendar.
- **GOV.UK**: date input (three text fields); calendar control only as a pattern with text input fallback; none shipped.
- **Material 3**: date pickers only; web implementation "Unavailable".
- **Polaris (Shopify)**: its `DatePicker` is a date selector; I did not open a Polaris page this session, so not verified.
- **Bootstrap**: none; CoreUI sells Calendar and Scheduler as paid (reference point only).
- **Inference:** no major design system ships an event calendar as stable core; consumers wrap a library (FullCalendar, RBC) or build one. Carbon is the only one with a live in-house effort, and it is unreleased.

## Evidence table

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| RBC latest 1.20.0, release dates, MIT | https://registry.npmjs.org/react-big-calendar | 2026-06-01 | `1.19.4` 2025-06-16, `1.19.6` 2026-05-29, `1.20.0` 2026-06-01 | Q1 Q4 | A | full |
| RBC repo stats | https://api.github.com/repos/bigcalendar/react-big-calendar | 2026-11-19 | 130 open issues, 8765 stars, MIT, pushed 2026-06-01 | Q4 | A | full |
| 1.20.0 changes are deps and tests | https://github.com/bigcalendar/react-big-calendar/compare/v1.19.6...v1.20.0 | 2026-06-01 | 8 commits, 294 files; "update dependencies" | Q4 | A | highlights only |
| RBC size 53.3 kB gz main | https://bundlephobia.com/api/size?package=react-big-calendar@latest | 2026-11-19 | gzip 53286, size 186981 | Q1 | A | full |
| RBC with DnD and Luxon 98.6 kB, date-fns 84.9 kB, FullCalendar 84.3 kB | https://time.molten.sh/docs/comparison | 2026-10 | "react-big-calendar 1.20.0 with drag and drop and Luxon 3.7 ... 98.6" | Q1 | B (competitor) | partial |
| Next version stalled, plan to use TanStack Time | https://github.com/bigcalendar/react-big-calendar/issues/2255 | 2022-08 to 2026-05 | "Big Calendar won't go away, but it will grow and change" (2024-03-04) | Q4 | B | highlights only |
| TanStack Time pre-1.0 | https://github.com/TanStack/time/issues/25 and skillsmp.com/creators/tanstack/time | 2026-06-21, 2026-10-29 | `library_version: 0.0.0`; 21 open issues, 620 stars | Q1 Q4 | B | highlights only |
| A11y: month and year not read | https://github.com/bigcalendar/react-big-calendar/issues/2488 | 2024-01-16 | "Accessibility is a large problem in Big Calendar" | Q2 | B | highlights only |
| A11y: row has button, no cell | https://github.com/bigcalendar/react-big-calendar/issues/2538 | 2024-03-14 | "adding role="cell" fixes it" | Q2 | B | highlights only |
| A11y: tabbing through all days first | https://github.com/jquense/react-big-calendar/issues/2313 | 2022-12-09 | "Tab focuses on each row in the week before ... the event" | Q2 | B | highlights only |
| A11y: event role button missing, fix PR closed unmerged | https://github.com/bigcalendar/react-big-calendar/pull/2800 | 2026-07-24 | "Closing due to inactivity" | Q2 | B | highlights only |
| A11y: week view invisible to SR (2021 PR) | https://github.com/jquense/react-big-calendar/pull/1863 | 2021-02-12 | "the Week view will be basically invisible" | Q2 | C | highlights only |
| Time zone guide: moment-timezone global default | https://github.com/bigcalendar/react-big-calendar/blob/master/stories/guides/Timezones.mdx | n/a | "moment.tz.setDefault('Europe/Paris')" | Q3 | V | highlights only |
| Per-instance Luxon zone PR open | https://github.com/jquense/react-big-calendar/pull/2293 | 2022-11-03 | maintainer: "the edge case"; open 2026-05-29 | Q3 | B | highlights only |
| DST: week shift with moment and dayjs | https://github.com/jquense/react-big-calendar/issues/2450 | 2023-10-05 | "Events ... shifted by one hour" | Q3 | B | highlights only |
| DST: min/max shift with moment.tz.setDefault | https://github.com/bigcalendar/react-big-calendar/issues/2466 | 2023-11-13 | "the Date object would still take the machine timezone" (2026-03-10) | Q3 | B | highlights only |
| DST: duplicate gutter labels | https://github.com/bigcalendar/react-big-calendar/issues/2777 | 2025-09-23 | title match, closed | Q3 | B | highlights only |
| DST: Luxon slot dates | https://github.com/bigcalendar/react-big-calendar/pull/2722 | 2025-02-24 | `set()` vs `plus()` demo, open | Q3 | B | highlights only |
| React 19 uncontrollable | https://github.com/bigcalendar/react-big-calendar/pull/2805 | 2026-06-14 | "upgrade uncontrollable to v9 for React 19 compatibility", open | Q4 | B | partial |
| SSR window fix (old) | https://github.com/bigcalendar/react-big-calendar/pull/1195 | 2019-01-29 | "window is not defined ... week view" | Q4 | B | highlights only |
| RBC styles: compiled CSS, Sass | https://github.com/bigcalendar/react-big-calendar | n/a | "Include react-big-calendar/lib/css/react-big-calendar.css" | Q5 | V | highlights only |
| Medplum moving RBC to FullCalendar | https://github.com/medplum/medplum/pull/9282 | 2026-06-26 | "feels much snappier under FullCalendar" | Q6 | C | highlights only |
| Temporal support table | https://caniuse.com/temporal | 2026-11 | Chrome 144, Firefox 139, Safari 27.3 not supported | Q3 | A | highlights only |
| Safari ships no Temporal; Chrome 144 on 2026-01-13 | https://blogs.abhipanseriya.dev/tools/temporal-api-support | 2026-11-07 | "Safari 27.0 to 27.2 release notes add no Temporal support" (tested) | Q3 | B | highlights only |
| Safari TP 249 only | https://github.com/web-platform-tests/interop/issues/1381 | 2026-10-12 | "implementation of Temporal in WebKit is basically completed" (commenter) | Q3 | C | highlights only |
| Polyfill sizes and versions | https://bundlephobia.com/api/size?package=temporal-polyfill@latest and @js-temporal/polyfill | 2026-11-19 | 19470 B gz and 45167 B gz | Q1 | A | full |
| date-fns and tz sizes | bundlephobia date-fns@latest, @date-fns/tz@latest | 2026-11-19 | 17488 B gz and 2027 B gz | Q1 | A | full |
| @internationalized/date and react-aria sizes | bundlephobia @internationalized/date, @react-aria/calendar, react-aria | 2026-11-19 | 11080 B, 24001 B, 178899 B gz | Q1 | A | full |
| Release counts, licenses, last releases | https://registry.npmjs.org/<pkg> for 10 packages | 2026-11-19 | e.g. @internationalized/date 213 releases in 12 months; use-lilius 2024-03-26; dayzed 2022-05-13 | Q1 Q4 | A | full |
| ZonedDateTime, toZoned, disambiguation | https://react-aria.adobe.com/internationalized/date/ZonedDateTime | n/a | "Adding and subtracting is time zone aware" | Q3 | V | highlights only |
| Calendar keyboard and ARIA model | https://react-aria.adobe.com/blog/date-and-time-pickers-for-all and https://www.shadcn.io/ui/aria/calendar | n/a | "Calendar follows the ARIA grid pattern"; Esc drops unfinished range (shadcn.io repeats docs) | Q2 | V | highlights only |
| Week-view via visibleDuration and custom range | https://reactspectrum.blob.core.windows.net/reactspectrum/c73d2d6b473a7a149b7ef35ea5962b6ae8e2a9a8/docs/react-aria/useRangeCalendar.html | n/a (v3.27.0 page) | "Display one or more months at once, or a custom time range for use cases like a week view" | Q1 | V | highlights only |
| Carbon asks for event dots; team says cell renderer | https://github.com/carbon-design-system/carbon/issues/21973 | 2026-06-09 | "risks scope creep into full calendar territory" | design systems | B | highlights only |
| Carbon calendar workgroup contribution | https://github.com/carbon-design-system/carbon/issues/18310 | 2025-01-08, closed 2026-05-14 | "Calendar month view / week view / day view" | design systems | B | full |
| Carbon DatePicker only (guidelines) | https://www.carbondesignsystem.com/building-blocks/core/components/date-picker/guidelines | n/a | variants: simple, calendar picker, time picker | design systems | V | highlights only |
| Carbon Labs Calendar docs are placeholders | https://labs.carbondesignsystem.com/react/?path=%2Fdocs%2Fcomponents-calendar-docs-usage--overview | n/a | "propertyName ... This is a short description summary" | design systems | C | highlights only |
| Atlassian calendar is selection only | https://atlassian.design/components/calendar/usage | n/a | "use the date picker ... instead of the calendar" | design systems | V | highlights only |
| Primer DatePicker internal | https://primer.style/product/internal-components/date-picker/ | n/a | "not available for external use" | design systems | V | highlights only |
| GOV.UK date pattern | https://design-system.service.gov.uk/patterns/dates/ | n/a | date input; calendar "Only ... if users need to ..." | design systems | V | highlights only |
| Material 3 web date picker unavailable | https://m3.material.io/components/date-pickers | n/a | "Web: Unavailable" | design systems | V | highlights only |

## Gaps

- Not measured: tree-shaken size of `@react-aria/calendar` hooks only; the esbuild bundle for date-fns plus our own grid; RBC under `react-dom/server` (no window); RBC on Carbon tokens.
- Not opened: Polaris, TanStack Time docs, @date-fns/tz DST bug record, use-lilius or dayzed source for a11y, RBC "+N more" and `selectable` docs (prior knowledge only), Carbon Labs repo to confirm whether its calendar installs.
- All vendor comparison pages (Moltenship, Bryntum, CoreUI, SimpleCalendarJS) have a product to sell; their numbers are grade B at best.
