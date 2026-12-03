# FullCalendar 7.1.5: feature-set library notes (cluster A)

Date of research: 2026-11-19. Grades: A = primary source (docs, installed code, npm registry), B = maintainer or issue thread, C = third-party, V = verified by running (none here; nothing was executed against the calendar).
Opened: "full" = whole page or file section read, "partial" = fetched with a character cap, "highlights" = search highlights only.

## Q1 Recurring events

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| An rrule plugin exists for 7.x: `@fullcalendar/rrule` 7.1.5, MIT, tag latest | `npm view @fullcalendar/rrule` | 2026-11-19 (modified 2026-11-12) | `latest: 7.1.5`, license MIT, deps core+headless-calendar 7.1.5 | Q1 | A | full |
| Peer deps: `rrule ^2.6.0`, `temporal-polyfill ^1.0.7` | npm registry | 2026-11-19 | as quoted | Q1 | A | full |
| Size: plugin 22,055 bytes unpacked; rrule lib 2.8.1 is 687,245 bytes unpacked (BSD-3-Clause). Unpacked, not gzipped | npm registry | 2026-11-19 | `dist.unpackedSize` 22055 / 687245 | Q1 | A | full |
| Plugin is a separate package, not in the `@fullcalendar/react` exports (no rrule entry) | local package.json exports | 2026-11-19 | exports list: all, daygrid, timegrid, interaction, list, multimonth, locales, themes | Q1 | A | full |
| v7 has built-in simple recurrence: `daysOfWeek`, `startTime`, `endTime`, `startRecur`, `endRecur`, `groupId`, `duration` | https://fullcalendar.io/docs/recurring-events | 2026-11-19 | "every day ... weekly, within an optional date range" | Q1 | A | full |
| Built-in limit: only daily or weekly. No exceptions or EXDATE, no interval, no monthly or yearly | same | 2026-11-19 | "limited featureset", two types listed | Q1 | A | full |
| `endRecur` is exclusive | same | 2026-11-19 | "Note: This value is exclusive" | Q1 | A | full |
| Dragging a recurring instance moves all instances only if they share `groupId` | same | 2026-11-19 | "recurrent events in this group move together" | Q1, Q3 | A | full |
| rrule plugin event props: `rrule` (string or object), `exdate`, `exrule`, `duration` | https://fullcalendar.io/docs/rrule-plugin | 2026-11-19 | "exdate: A date input or array of date inputs" | Q1 | A | full |
| `exdate`/`exrule` work only when `rrule` is an object; in a string, put EXDATE in the string | same | 2026-11-19 | "only work if you're defining rrule as an object" | Q1 | A | full |
| rrule date parsing: no time part means all-day; no zone part means the calendar `timeZone` | same | 2026-11-19 | "the event will assume the timeZone of the calendar" | Q1 | A | full |
| DST/TZID bug open: `DTSTART;TZID=...` is always shifted to system-local time, ignoring a named `timeZone` (#7921, label Confirmed, assignee arshaw) | https://github.com/fullcalendar/fullcalendar/issues/7921 | 2025-04-18, updated 2025-04-21 | "always shift to local (system) time though" | Q1 | B | full |
| Maintainer guidance for DST: rrule runs in UTC, so a UTC `dtstart` keeps the same UTC time across DST. To keep local clock time, set `timeZone` to the user's zone and have the server output local times, or give `dtstart` without offset | https://github.com/fullcalendar/fullcalendar/issues/7680 | 2024-05-17 | "it repeats on the same day of the week and time of day according to UTC" | Q1 | B | partial (highlights of thread) |
| That was reported against 6.x. I found no v7-specific rrule DST ticket and did not run v7 | search | 2026-11-19 | none found | Q1 | n/a | n/a |
| Older recurring-vs-timeZone bug (#5273) closed as fixed in 6.1.17 | https://github.com/fullcalendar/fullcalendar/issues/5273 | 2025-04-02 | "I finally fixed this in v6.1.17" | Q1 | B | highlights only |
| rrule.js itself: `tzid` returns "local" dates labelled as UTC, so DST math is the caller's job | https://github.com/jakubroztocil/rrule/issues/294 | 2022-03-14 | "returned dates always appear as though they were UTC" | Q1 | C | highlights only |
| **Inference**: for a no-extra-dependency start, use built-in `daysOfWeek`+`startTime` for daily/weekly with `groupId`. For monthly/yearly, EXDATE, or interval, expand on the server (the docs' first suggestion) or lazy-load the rrule plugin (about 0.7 MB unpacked rrule lib). Store the series in the user's named zone with a local-time `dtstart` and no offset to avoid DST drift | n/a | n/a | n/a | Q1 | n/a | n/a |

## Q2 Plugins after mount

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| `plugins` is a normal option/prop; React props are reactive | https://fullcalendar.io/docs/react | 2026-11-19 | "Props are reactive. When a prop's value changes, the calendar updates" | Q2 | A | partial |
| Installed source: plugin hooks are rebuilt when the plugins array changes (compared element by element, with the memoizer holding the last array) | local `chunks/fead9d6f.js` lines 115-123, 1017 | 2026-11-19 | `if (!currentHooks \|\| !isArraysEqual(overrideDefs, currentOverrideDefs) ...) currentHooks = buildPluginHooks(...)` and `buildPluginHooks(optionOverrides.plugins \|\| [], globalPlugins)` | Q2 | A | partial (read the memoizer and caller) |
| `plugins` has a comparator in the option table (`isMaybeArraysEqual`) | local `chunks/05217201.js` line 2544 | 2026-11-19 | `plugins: isMaybeArraysEqual` | Q2 | A | partial |
| Vanilla docs list options that cannot be set dynamically; `plugins` is not among them (only `views` "not yet implemented", `events`/`eventSources`, `initialDate`, `initialView` need methods) | https://fullcalendar.io/docs/dynamic-options | 2026-11-19 | "Dynamic setting of some options is simply not yet implemented: views" | Q2 | A | full |
| No documented lazy-load recipe for plugins. Docs only say a plugin "you don't import is never compiled into your bundle" | https://fullcalendar.io/docs/vanilla-js | 2026-11-19 | quote as given | Q2 | A | partial |
| **Inference**: a new plugins array (for example after `await import('@fullcalendar/react/interaction')`) should be picked up without remount, since hooks rebuild on array change. Not run. Pitfalls: `views` cannot change dynamically, so a view that a lazy plugin provides (`listWeek`, `multiMonthYear`) must be switched to with `changeView`/`initialView` only after the plugin is in the array; keep the array identity stable (`useMemo`) or every render rebuilds hooks. Test with a real mount before relying on it | n/a | n/a | n/a | Q2 | n/a | n/a |

## Q3 Drag and drop

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| Needs the interaction plugin and `editable`; also `eventStartEditable`, `eventDurationEditable`, `eventResizableFromStart` | https://fullcalendar.io/docs/event-dragging-resizing , https://fullcalendar.io/docs/plugin-index | 2026-11-19 | "Required to detect dateClick actions, selectable actions, and event drag-n-drop & resizing" | Q3 | A | partial |
| Callbacks: `eventDragStart/Stop`, `eventDrop`, `eventResizeStart/Stop`, `eventResize`; also `eventAllow`, `eventOverlap`, `eventConstraint`, `snapDuration`, `dragRevertDuration`, `dragScroll`, `eventDragMinDistance` | same + local `chunks/fa1f8f07.d.ts` | 2026-11-19 | lines 2051-2355, 2504, 3691-3721 | Q3 | A | partial |
| `eventDrop` info has `event`, `oldEvent`, `delta`, `relatedEvents`, `revert()`; `revert()` "reverts the event's start/end date ... useful if an ajax call should fail"; fires before `eventChange`; not called for external drops (`eventReceive`) | https://fullcalendar.io/docs/eventDrop | 2026-11-19 | as quoted | Q3 | A | full |
| Touch: user must long-press first. `longPressDelay` default 1000 ms; `eventLongPressDelay` and `selectLongPressDelay` override, default to `longPressDelay`; only applies on touch | https://fullcalendar.io/docs/longPressDelay , https://fullcalendar.io/docs/touch | 2026-11-19 | "Integer, default: 1000" | Q3 | A | full |
| Drag between views: not supported as a feature. Drag between separate calendars via `droppable`; edge-navigation while dragging is an open v9 ticket (#2542) | https://github.com/fullcalendar/fullcalendar/milestone/75 | 2026-11-19 | "Navigate previous/next when dragging event to edges ... v9" | Q3 | B | highlights only |
| **No keyboard move/resize in v7.** #2535 is open, milestone v9, labels Accepted/Accessibility. Maintainer design: focus an event, Enter opens a popover with "Move event" and "Change event duration", then roving selection with arrows, Enter to drop, Escape to abort | https://github.com/fullcalendar/fullcalendar/issues/2535 | 2015-08-19, updated 2024-10-02 | "Move event ... Change event duration ... enter: drop ... escape: abort" | Q3 | B | full |
| Keyboard dateClick/select (#6528) and roving grid (#6527) also v9 | https://github.com/fullcalendar/fullcalendar/milestone/75 | 2026-11-19 | v9 list | Q3 | B | highlights only |
| Events are keyboard-focusable only via `eventInteractive` (or `url`, or an `eventClick` handler) | local `fa1f8f07.d.ts` line 3217 | 2026-11-19 | "Whether events are focusable and keyboard-activatable" | Q3 | A | partial |
| React-only bug open: re-initialising on state change can drop `eventDrop` (or fire `drop`) when the drag moved one snap or state updates during `eventDragStart`. Workaround from maintainer: unrender the temporary event in `eventDragStop`; avoid state updates that re-init the calendar. Filed against 6.x and still open 2025-08; assignee arshaw. Not confirmed on 7.1.5 | https://github.com/fullcalendar/fullcalendar/issues/7619 | 2025-08-13 | "the context objects are different on the first hit for some reason" | Q3 | B | full |
| v7 fixes: React flicker after drop and double ghost fixed in 7.0.0-rc.3; React 18 Strict Mode drag in DayGrid fixed in 7.1.3 (#8119) | https://github.com/fullcalendar/fullcalendar/blob/main/CHANGELOG.md | 2026-11-19 | "Unable to drag events in DayGrid views when using React 18 Strict Mode (#8119)" | Q3 | A | partial |
| Open v7.1.4/7.1.5 bugs: drop lands on the pre-scroll slot when the pointer is still (#8149, PR #8150 open, 2026-11-19); touch drag calls `preventDefault` on non-cancelable `touchmove` causing Chrome IgnoredEventCancel reports (#8142, PR #8143, 2026-11-13) | https://github.com/fullcalendar/fullcalendar/issues/8149 , .../8142 | 2026-11-19 / 2026-11-13 | "eventDrop is never called, the event returns to 01:00" | Q3 | B | full |
| I found no React 19 specific drag bug or SSR drag bug for 7.x (search done, one pass) | search | 2026-11-19 | none found | Q3 | n/a | n/a |
| **Inference**: a11y fallback must be ours: a move/duration dialog (date, start, end inputs) opened from the focused event or its popover, matching the maintainer's own planned design, calling the same update path as `eventDrop`. Pointer drag stays opt-in; give every drag-enabled calendar the dialog | n/a | n/a | n/a | Q3 | n/a | n/a |

## Q4 List and multimonth

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| List views: `listDay`, `listWeek`, `listMonth`, `listYear`, generic `list` with custom duration | https://fullcalendar.io/docs/list-view | 2026-11-19 | "4 preset list views" | Q4 | A | full |
| List options: `listDayFormat`, `listDayAltFormat`, `listText` (false gives duration button labels), `noEventsText`/`noEventsContent`, hooks `listDay*`, `listDayHeader*`, `listItemEvent*Class` | same + local `fa1f8f07.d.ts` 2581-2611, 3473-3550 | 2026-11-19 | as listed | Q4 | A | full/partial |
| List markup: `role="list"` with `aria-labelledby` and `aria-label`; each day is `role="listitem"` with `aria-label` full date | local `chunks/e3bb33cc.js` lines 120, 174 | 2026-11-19 | `role: "listitem", "aria-label": fullDateStr` | Q4 | A | partial |
| List view has no roving/keyboard grid plan ("will not do roving"); it is the most keyboard-friendly view since each item can be a tabbable event | https://github.com/fullcalendar/fullcalendar/issues/6527 | 2021-08-31 | "list view - will not do roving" | Q4 | B | full |
| Multimonth views: `multiMonthYear` and generic `multiMonth`; options `multiMonthMaxColumns` default 3, `singleMonthMinWidth` (columns drop when too narrow, so mobile falls to 1 column); `multiMonthColumns` in view spec | https://fullcalendar.io/docs/multiMonthMaxColumns , local d.ts line 3556 | 2026-11-19 | "Number, default: 3" | Q4 | A | full |
| Multimonth markup: each month is `role="listitem"` containing `role="table"` labelled by its title | local `chunks/e5e8e389.js` line 109 | 2026-11-19 | `role: 'listitem' ... role: 'table', "aria-labelledby"` | Q4 | A | partial |
| Plugin index also offers `dayGridYear` (daygrid) and `listYear`, an alternative year view without multimonth | https://fullcalendar.io/docs/plugin-index | 2026-11-19 | "dayGridYear" | Q4 | A | partial |
| I could not fetch the multimonth view docs page (crawl not found) and found no list/multimonth-specific open bugs in one search pass | search | 2026-11-19 | none | Q4 | n/a | n/a |

## Q5 Second time zone

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| No native secondary axis. Request open since 2017 as "multiple timeGrid/timeline axis, each with different time zone", label Accepted | https://github.com/fullcalendar/fullcalendar/issues/3964 | 2017-12-02 (retitled 2020-06-25) | "The calendar only supports one timezone at a time" | Q5 | B | highlights only |
| #7416 "Dual Time Zone Display" closed as a duplicate of #3964 | https://github.com/fullcalendar/fullcalendar/issues/7416 | 2023-08-17 | "this existing ticket captures this need" | Q5 | B | full |
| v7 renamed the time-axis hooks: `slotLabel*` became `slotHeader*` (`slotHeaderContent`, `slotHeaderFormat`, `slotHeaderClass`, `slotHeaderDidMount`, `slotHeaderDivider`) | local `fa1f8f07.d.ts` 2818-2889; https://fullcalendar.io/docs/slotHeaderFormat | 2026-11-19 | `slotHeaderContent: Identity<ContentGenerator<SlotHeaderInfo>>` | Q5 | A | partial |
| Workaround in the wild: put both times in one label via the format function (`'9am (3pm)'`), plus a DOM-hacked header label. DOM cloning in v4 was another hack | https://github.com/fullcalendar/fullcalendar/issues/7416 , #3964 | 2023-08 | `slotLabelFormat={(info) => ... format('ha') + (+diff)}` | Q5 | C | full |
| **Inference**: with `slotHeaderContent` return JSX that shows primary time plus the second zone's time (format `info.date`-based value through `Intl.DateTimeFormat` with `timeZone`), and use `slotHeaderAlign`/classes for a two-column look. It stays one header cell, not a true second column. Needs a DST-safe conversion of each slot's real instant, and the date in the second zone for slots that cross midnight. Not run | n/a | n/a | n/a | Q5 | n/a | n/a |
| `timeZone` option takes `'local'`, `'UTC'`, or IANA names natively in v7 (Temporal); dates from the API are local/UTC `Date`, use `toTemporalInstant().toZonedDateTimeISO(timeZone)` for the true zone | https://fullcalendar.io/docs/timeZone | 2026-11-19 | as quoted | Q5, Q1 | A | partial |

## Q6 Range loading, prefetch, loading state

| Claim | URL | Date | Quote / number | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| `datesSet` fires after a range is set or changes (prev/next, view change, `gotoDate`), after DOM update; `dateInfo` has `start`, `end` (exclusive), `startStr`, `endStr`, `timeZone`, `view`. Docs warn not to manipulate rendering from it | https://fullcalendar.io/docs/datesSet | 2026-11-19 | "once the DOM has been updated" | Q6 | A | full |
| `events` as function `(fetchInfo, success, failure)` or an async function returning events; `fetchInfo` has `start`, `end` (exclusive), `startStr`, `endStr`, `timeZone` | https://fullcalendar.io/docs/events-function | 2026-11-19 | "you may return a Promise-like object instead" | Q6 | A | full |
| `lazyFetching` default `true`: fetch only when the needed range is not already cached; `false` refetches on every view or date change | https://fullcalendar.io/docs/lazyFetching | 2026-11-19 | "only fetch events when it absolutely needs to" | Q6 | A | full |
| `loading(isLoading)` called `true` when fetching starts, `false` when all done; covers event sources (and resources in premium) | https://fullcalendar.io/docs/loading | 2026-11-19 | "Triggered with a true argument when the calendar begins fetching events" | Q6 | A | full |
| Re-fetch API exists (`refetchEvents`), per-source `removeEventSource`/`addEventSource`; `eventSources` accepts many sources with per-source `color`, `className` etc. | https://fullcalendar.io/docs/events-function (extended form) | 2026-11-19 | "eventSources ... certain options to only apply to certain sources" | Q6 | A | partial |
| No built-in neighbour prefetch. **Inference**: in `datesSet`, request `start-1 span` to `end+1 span` into your own cache and make the `events` function read that cache first; `loading` then reflects only the function's own pending work. Layered toggles map to `eventSources` entries added or removed with source methods (React: change the `eventSources` prop, memoized) | n/a | n/a | n/a | Q6 | n/a | n/a |
| React caution: inline `events`, callbacks or arrays are new values each render and read as changes; memoize them. A suspended `<FullCalendar>` with a function source warned and leaked a timer before 7.1.5 (#8092, fixed) | https://fullcalendar.io/docs/react , CHANGELOG 7.1.5 | 2026-11-19 | "Define them outside the component, or memoize them" | Q6 | A | partial |

## Gaps

- Nothing was executed: plugin-after-mount (Q2), rrule DST on v7, and the two-zone `slotHeaderContent` label are untested inferences.
- Multimonth docs page not fetchable; no mobile test of list or multimonth.
- Gzipped size of `@fullcalendar/rrule` plus `rrule` not measured (unpacked sizes only).
- No evidence for or against React 19 specific drag bugs; #7619 is the nearest open React bug and was filed against 6.x.
