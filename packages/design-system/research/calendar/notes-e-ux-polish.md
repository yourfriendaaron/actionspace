# Calendar UX polish: product patterns, motion, perceived performance (as-ws6m, cluster B)

Grades: A = vendor or standards primary source; B = vendor/product docs of a third party or reputable article; C = blog or review; V = verified by running it (none here: nothing was run).
Opened: full / partial (fetch truncated or highlights read in part) / highlights (search excerpt only).
Dates: most vendor help pages show no date; "n/d" = no date shown. Fetch date 2026-11-19.

## Searched and found nothing (be honest about gaps)

- No primary source for Google Calendar's drag ghost, live time readout while dragging, or the 15 min snap. Only third-party descriptions (C) and the OneCal / PrimeCal docs (B).
- No primary source for Notion Calendar or Fantastical drag snapping, Outlook web drag behaviour, or Linear/Vercel calendar-like UIs. Not searched beyond one pass each.
- No published ms figures for how any leading calendar animates a range change (slide vs crossfade). Nothing found. See Inference in Q2.
- No published prefetch-neighbour-range numbers from a calendar vendor.
- No primary source for mini-month week highlight behaviour. Google help only says to use it to select a date.
- YouTube talks: not searched.

## Q1 Interaction details

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| OneCal: drag moves in 15 minute steps, resize from bottom edge changes end only, 15 minute steps | https://docs.onecal.io/docs/calendar-view/move-and-resize-events | n/d | "Events move in steps of 15 minutes"; "hover over the bottom edge ... until the cursor changes" | Q1 | B | highlights |
| OneCal: undo message at bottom for 10 s after create, move, resize, edit, delete; undo of a new event deletes it; no undo for whole-series changes (same as Google) | same | n/d | "click Undo in the message at the bottom of the screen for 10 seconds" | Q1 | B | highlights |
| OneCal: recurring move/resize asks "Only this occurrence" or "Entire series" | same | n/d | quote as left | Q1 | B | highlights |
| PrimeCal: drag activates after about 5 px mouse move or about a third of a second finger rest; plain click or tap still opens the event; amber warning on overlap but move still goes through; undo in a confirmation; keeps duration; rounds to quarter-hour | https://docs.primecal.eu/USER-GUIDE/basics/calendar-drag-and-drop | n/d | "moved the mouse about 5 pixels, or rested a finger ... about a third of a second" | Q1, Q6 | B | highlights |
| FullCalendar v7: drag starts after 5 px (eventDragMinDistance default 5) | https://fullcalendar.io/docs/eventDragMinDistance | n/d | "Integer, default: 5" | Q1 | A | highlights |
| FullCalendar v7: snapDuration defaults to slotDuration, which defaults to 30 min; it also sets selection granularity | https://fullcalendar.io/docs/snapDuration | n/d | "default value will be whatever slotDuration is, which defaults to half an hour" | Q1 | A | highlights |
| FullCalendar v7: dragRevertDuration exists for the snap-back after a failed drag (default value not seen); dragScroll auto-scrolls near the edge, default true | https://fullcalendar.io/docs/event-dragging-resizing , https://fullcalendar.io/docs/dragScroll | n/d | "dragScroll ... Boolean, default: true" | Q1 | A | highlights |
| FullCalendar v7: scrollTime default 06:00:00, reapplied on every range change unless scrollTimeReset=false | https://fullcalendar.io/docs/scrollTime , .../scrollTimeReset | n/d | "default: '06:00:00' (6am)"; "scrollTimeReset ... default: true" | Q1 | A | highlights |
| FullCalendar v7: nowIndicator default false, repositions itself while the view is open | https://fullcalendar.io/docs/nowIndicator | n/d | "Boolean. default: false" | Q1 | A | highlights |
| FullCalendar v7: tableHeaderSticky 'auto' turns sticky date headers on when height or contentHeight is 'auto' | https://fullcalendar.io/docs/tableHeaderSticky | n/d | "'auto' (the default), true, false" | Q1 | A | highlights |
| Notion Calendar: create by selecting a time slot; drag across days for multi-day timed events; shift-click multi-select, drag moves them together; double-click also creates | https://www.notion.com/help/manage-your-calendars-and-events , https://www.notion.com/help/guides/getting-started-with-notion-calendar | n/d | "Hold shift ... Drag the events ... They'll all move together" | Q1 | A | highlights |
| Dragging an event never changes its calendar in Google; calendar is changed in the editor dropdown | https://www.usecarly.com/blog/how-to-move-an-event-to-another-calendar-in-google-calendar/ | 2026-05-24 | "dragging never changes which calendar an event belongs to" | Q1, Q5 | C | highlights |
| Optimistic drag pattern: event follows cursor, snaps top to nearest 15 min, PATCH on drop, revert plus error toast on failure | https://dev.to/arghya_majumder/google-calendar-day-view-42a0 | 2026-03-30 | "If PATCH fails ... reverts optimistic update, shows error toast" (a design essay, not Google's code) | Q1 | C | highlights |
| Morgen mobile: long press to create or move; "You see its new time as you drag" | https://changelog.morgen.so/mobile/a-brand-new-calendar-349842 | n/d | quote as left | Q1, Q6 | B | highlights |
| Escape cancels an in-progress pointer drag (and keyboard grab) in CoreUI Scheduler | https://coreui.io/scheduler/docs/features/keyboard-accessibility/ | n/d | "Escape ... cancel the active drag, selection or grab (pointer drags too)" | Q1, Q4 | B | highlights |

**Inference (Q1):** a copyable move/resize spec is: 5 px drag threshold, 15 min snap (finer than FullCalendar's 30 min default, so set snapDuration to 15 min), a live "start - end" readout in the ghost, Escape reverts, toast with Undo for about 10 s, series edits ask occurrence vs series and are not undoable, overlap warns but allows. The sources agree with each other (OneCal, PrimeCal, essay) but none is Google's own page.

## Q2 Motion

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| Carbon duration tokens | https://carbondesignsystem.com/elements/motion/overview/ | updated 2026-08-12 | fast-01 70 ms (button, toggle); fast-02 110 ms (fade); moderate-01 150 ms (small expansion, short moves); moderate-02 240 ms (expansion, toast); slow-01 400 ms (large expansion); slow-02 700 ms (dimming) | Q2 | A | partial (read through duration table) |
| Carbon productive easing, for task-focused microinteractions | same | same | standard cubic-bezier(0.2, 0, 0.38, 0.9); entrance (0, 0, 0.38, 0.9); exit (0.2, 0, 1, 0.9) | Q2 | A | partial |
| Carbon expressive easing, reserve for occasional important moments | same | same | standard (0.4, 0.14, 0.3, 1); entrance (0, 0, 0.3, 1); exit (0.4, 0.14, 1, 1) | Q2 | A | partial |
| Carbon: duration scales with distance and size, "the larger the change in distance or size, the longer" | same | same | quote as left | Q2 | A | partial |
| Carbon: exit easing for things that leave for good; if the element stays nearby (side panel) use standard easing | same | same | quote paraphrased from "Exit easing" section | Q2 | A | partial |
| Material 3 pairs: standard 300 ms begin-and-end on screen, standard decelerate 250 ms enter, standard accelerate 200 ms exit; exits are shorter than enters | https://m3.material.io/styles/motion/easing-and-duration | n/d | "Exit transitions are faster because they require less attention" | Q2 | A | highlights |
| Material 3 duration tokens: short 50-200 ms, medium 250-400 ms, long 450-600 ms; M3 notes the easing/duration set is "no longer maintained" in favour of springs | https://m3.material.io/styles/motion/easing-and-duration/tokens-specs | n/d | "short1 50ms ... short4 200ms; medium1 250ms ... medium4 400ms" | Q2 | A | highlights |
| prefers-reduce value means minimise, "preferably to the point where all non-essential movement is removed"; it does not mean remove every animation | https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Media_queries/Using_for_accessibility | n/d | "The value ... is reduce, not 'none'" | Q2 | A | highlights |
| WCAG 2.3.3 Animation from Interactions is Level AAA; the media query is best practice, not an A/AA requirement. A crossfade or instant change keeps meaning that a slide would otherwise carry | https://a11y-examples.com/examples/reduced-motion/ | reviewed 2026-08-08 | "A crossfade or immediate state change can preserve meaning" | Q2 | C | highlights |
| W3C technique C39 for 2.3.3: test is "motion animation is essential or is suppressed" under reduced-motion | https://www.w3.org/WAI/WCAG22/Techniques/css/C39 | n/d | "Check that the motion animation is suppressed" | Q2 | A | highlights |
| web.dev: JS-driven animations need a matchMedia change listener; CSS reacts automatically | https://web.dev/articles/prefers-reduced-motion | n/d | `window.matchMedia('(prefers-reduced-motion: reduce)')` | Q2 | A | highlights |

**Inference (Q2):** no leading calendar published range-change timings. Using Carbon as the frame, a testable spec: range change (prev/next, view switch) is a productive standard-easing slide or crossfade of 150 ms (moderate-01) to 240 ms (moderate-02), never expressive; popover open 110 to 150 ms fade plus small offset with entrance easing, close shorter with exit easing (Carbon exit, M3 "exit is faster"); the +N popover and toast use 240 ms. Drag itself has no easing: the ghost tracks the pointer 1:1 and only the drop/revert animates. Under reduce: replace slide with an instant swap or a 70 to 110 ms opacity fade (fast-01/02), no scroll animation to now. Use tokens, not literal numbers.

## Q3 Perceived performance

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| Response limits: 0.1 s instantaneous (direct manipulation), 1 s keeps flow of thought, 10 s keeps attention | https://www.nngroup.com/articles/response-times-3-important-limits/ | 1993 book chapter, page undated | "0.1 second is about the limit for having the user feel that the system is reacting instantaneously" | Q3 | A | highlights |
| Same limits restated as unchanged; 1 s is "needed for good navigation" | https://www.nngroup.com/articles/website-response-times/ | 2010-06-21 | "1 second keeps the user's flow of thought seamless" | Q3 | A | highlights |
| NN/g skeletons: under 1 s loads need no skeleton or spinner, a flash "can cause users to feel like they can't keep up"; skeletons for waits under 10 s; skeletons only for full-page loads | https://www.nngroup.com/articles/skeleton-screens/ | 2023-06-04 | "If a page takes less than 1 second to load, skeleton screens or spinners aren't necessary" | Q3 | A | highlights |
| NN/g progress indicators: always give immediate feedback; looped animation only for 2 to 10 s; under 1 s it is distracting | https://www.nngroup.com/articles/progress-indicators/ | 2014-10-26 | "For anything that takes less than 1 second to load, it is distracting to use a looped animation" | Q3 | A | highlights |
| Dynatrace design system: delay indicators 500 ms to 1 s; once shown keep at least about 200 ms; skeleton only on first load or when most of the page loads | https://developer.dynatrace.com/design/patterns/loading-saving/ | n/d | "Always use a delay (~500 ms - 1 s) ... a minimum of ~200 ms" | Q3 | B | highlights |
| Blog rule of thumb: show skeleton after 200 ms, keep it at least 300 ms; under 200 ms show nothing | https://www.72technologies.com/blog/skeleton-screens-loading-strategy-ux | 2026-09-02 | "< 200ms -> Show nothing ... minimum display time (say 300ms)" | Q3 | C | highlights |
| TanStack Query: keepPreviousData / placeholderData keeps the last page while the new key loads, with isPlaceholderData flag; avoids success/pending flicker | https://tanstack.com/query/latest/docs/framework/react/guides/paginated-queries | n/d | "data from the last successful fetch is available while new data is being requested" | Q3 | A | highlights |
| Core Web Vitals (p75): CLS good at or under 0.1, poor over 0.25; INP good at or under 200 ms, poor over 500 ms; LCP good at or under 2.5 s | https://web.dev/articles/vitals , https://web.dev/articles/cls , https://web.dev/articles/inp | INP page updated 2025-09-02 | "CLS of 0.1 or less"; "INP below or at 200 milliseconds" | Q3 | A | highlights |
| web.dev threshold study: shifts of 0.15 and higher consistently disruptive; 0.1 and lower "noticeable but not excessively disruptive"; the INP research points to 100 ms as the good level | https://web.dev/articles/defining-core-web-vitals-thresholds | updated 2025-05-07 | "levels of shift from 0.15 and higher were consistently perceived as disruptive" | Q3 | A | highlights |
| Layout-stable skeletons: match final dimensions or content pops and shifts | https://interviewlane.com/questions/how-to-handle-loading-indicators-and-fallback-ui-during-data-fetching | 2026-05-11 | "Match the skeleton to the final layout" | Q3 | C | highlights |

Searched, found nothing: a calendar vendor's prefetch policy. **Inference:** the grid is a fixed-size layout, so slots keep their height while events load (CLS 0 target, well under 0.1); keep the previous range's events visible (placeholderData) and show a thin non-shifting progress hint only after about 200 ms (blog/Dynatrace range 200 ms to 1 s, so pick one and test it); a skeleton is only for a first load with no data; prefetch prev and next range after the current one settles, because 0.1 s is the "direct manipulation" ceiling and a range fetch will not meet it cold. Event drag/resize feedback must stay under 100 ms (optimistic).

## Q4 Keyboard shortcuts and keyboard move/resize

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| Google Calendar: j or n next range; (k or p previous, not on this page); t today; r refresh; / search; g go to date; s settings; "+" add calendar; ? lists shortcuts; shortcuts must be switched on in settings | https://support.google.com/calendar/answer/37034 | n/d | "Change your calendar view to the next date range: j or n"; "Move to the current day: t" | Q4 | A | full |
| Google views: 1/d day, 2/w week, 3/m month, 4/x custom, 5/a agenda; c create; e event details; Backspace/Delete delete; z undo; Cmd/Ctrl+S save; Esc back to grid | same | n/d | "Create a new event: c"; "Undo: z" | Q4 | A | full |
| Note: this page shows no y (year) key and no k/p row. The brief's "d/w/m/y, k" is not confirmed by it | same | n/d | page lists 1-5 and d,w,m,x,a | Q4 | A | full |
| Notion Calendar: T today; J/K next/previous week or month; left/right arrows move; N next event, B or Shift+N previous event; S share availability; Cmd/Ctrl+K command menu (weekends toggle on the guide page); ? lists all; shortcuts customisable | https://www.notion.com/help/guides/getting-started-with-notion-calendar , https://www.notion.com/help/notion-calendar-keyboard-shortcuts | n/d | "Hit J to skip forward to the next week or month... K will take you back" | Q4 | A | highlights |
| Notion Calendar: C create, W/D/M views, Esc closes panel (third-party guide, 2026-08-05); an altplusctrl page also lists Q quick add and Ctrl+D duplicate (unverified, C) | https://itsourcecode.com/notion/how-to-use-notion-calendar/ | 2026-08-05 | "C: create a new event ... T: jump to today ... W/D/M" | Q4 | C | highlights |
| Keyboard grab pattern, CoreUI: Enter/Space on event grabs it, arrows move by snap, Enter confirms, Shift+Enter grabs end edge for resize, F2 opens edit dialog, Esc cancels, Delete deletes; announcements in a polite live region | https://coreui.io/scheduler/docs/features/keyboard-accessibility/ | n/d | "Enter / Space ... Grab the event; arrows move it by snap / day; Enter confirms" | Q4 | B | highlights |
| Keyboard grab pattern, Resource Scheduler: Space picks up, arrows move, Space drops, Esc cancels; Shift+arrow moves end edge, Shift+Alt+arrow moves start edge; rejected places announced; focus returns to the event after drop; Page Up/Down change period | https://resource-scheduler-docs.vercel.app/guides/keyboard-and-accessibility/ | n/d | "Picked-up event: Shift + Alt + left/right: Move the start edge" | Q4 | B | highlights |
| Alternative to keyboard drag: an edit dialog with start and end fields satisfies WCAG 2.5.7; every view needs an agenda or table alternative | https://www.accessible-data-interfaces.com/core-aria-keyboard-navigation-for-data-uis/accessible-date-and-time-data/accessible-calendar-and-timeline-views/ , https://calendarkit.io/docs/accessibility | n/d | "Every move and resize can also be done in the event form (WCAG 2.5.7)" | Q4 | B | highlights |

**Inference (Q4):** shared core across Google and Notion: t today, j/k (Google: j/n next) to page, c create, ? help, / search (Google), 1-5 or d/w/m views. Safe set to ship: t, j/k, c, d/w/m, ?, Esc, e or Enter to open; skip y until a source is found. Keyboard move: grab with Enter or Space, arrows by the snap, Shift+arrows for end edge, Enter confirms, Esc cancels, focus back on the event, live-region text such as "moved to Thursday 10:15 to 11:15". Keep the edit dialog as the 2.5.7 fallback.

## Q5 Layers, legend, colours, mini-month

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| Google: left list "My calendars" with a coloured checkbox per calendar; check/uncheck shows or hides; "Display this only" in the hover menu; colour chosen from the hover menu, per-user display setting | https://calendly.com/blog/how-to-use-google-calendar , https://macmyths.com/how-to-swap-google-calendars-default-color-scheme/ | 2020-06-03 ; 2026-05-24 | "Display this only to exclude all other calendars" | Q5 | C | highlights |
| Google help: arrows move the range, the small calendar selects a date, Today returns to now | https://support.google.com/calendar/answer/6110849 | n/d | "Use the small calendar in the top left corner to select a date" | Q5 | A | highlights |
| Google: a chosen view becomes the default until changed | same | n/d | "it becomes your default view until you change it" | Q5 | A | highlights |
| Google: world clock appears under the mini calendar | https://calendly.com/blog/how-to-use-google-calendar | 2020-06-03 | "show up ... under the miniature view of your calendar" | Q5 | C | highlights |
| Notion Calendar: click a calendar in the sidebar for its events; colour from a slider icon | https://www.notion.com/help/manage-your-calendars-and-events | n/d | "Select the slider icon ... to change the calendar's color" | Q5 | A | highlights |
| Fantastical iOS calendar view: dots show event count per day, tap a day to jump, swipe changes month and stays in sync with the schedule; Year view is a heat map where darker means more events | https://flexibits.com/fantastical-ios/help/calendar-views | n/d | "Year view uses a 'heat map'... Days with a darker color will have more events" | Q5, Q6 | A | highlights |
| WCAG: text 4.5:1 (3:1 large); UI parts and graphics 3:1; do not rely on colour alone; check both themes, a palette inverted for dark rarely keeps its ratios | https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html , https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast , https://accessscan.app/guides/accessible-color-palettes | n/d | "A palette inverted for dark mode rarely keeps its ratios" (accessscan, C) | Q5 | A for WCAG, C for accessscan | highlights |

**Inference (Q5):** copy Google's legend: list with coloured checkbox, "show only this", hover menu for colour. The checked box should be filled with the calendar colour and have a text name, so the legend does not depend on colour alone. Define each calendar colour as a role with a light and dark pair and test event text on its chip at 4.5:1 in both themes by script, not by eye. Nothing found on how Google's mini-month paints the selected range or week; spec this from the product's own range model (highlight the visible range, click a day jumps and keeps the view, Today resets).

## Q6 Mobile

| Claim | URL | Date | Exact number or quote | Q | Grade | Opened |
|---|---|---|---|---|---|---|
| FullCalendar touch: default hold of 1000 ms before an event drag or date select starts (eventLongPressDelay, selectLongPressDelay, longPressDelay) | https://fullcalendar.io/docs/longPressDelay , .../eventLongPressDelay | n/d | "Integer, default: 1000 (1 second)" | Q6 | A | highlights |
| PrimeCal uses about a third of a second (about 333 ms) for touch drag | https://docs.primecal.eu/USER-GUIDE/basics/calendar-drag-and-drop | n/d | "rested a finger on the event for about a third of a second" | Q6 | B | highlights |
| Google Calendar mobile (iOS screen-reader page): opens in Schedule view by default; month name toggles a date picker in schedule/day/week | https://support.google.com/calendar/answer/6101541 | n/d | "When you open your calendar, you'll be in 'Schedule view' by default" | Q6 | A | highlights |
| Google Calendar mobile: long press an event to drag it (2017 report, unofficial) | https://www.androidheadlines.com/2017/07/can-now-drag-drop-event-times-google-calendar.html | 2017-07-19 | "grab it by long-pressing on it, then drag it" | Q6 | C | highlights |
| Fantastical iPhone: swipe a strip (DayTicker) or month to change dates, synced with the schedule; tap-hold-drag to reschedule; tap-hold shows resize handles; rotate to landscape for week view | https://flexibits.com/fantastical-ios/help/calendar-views | n/d | "tap and hold on an event to reveal handles that let you change the duration" | Q6 | A | highlights |
| Morgen mobile: swipe between days and weeks, long press to create or move, agenda as one continuous list with the month docked above, landscape shows the week | https://changelog.morgen.so/mobile/a-brand-new-calendar-349842 | n/d | "Agenda: one continuous list of days, with the month docked above it" | Q6 | B | highlights |
| Apple Calendar iOS 18+ supports long-press drag in month view (vendor-comparison page, biased) | https://www.cloud-calendars.com/compare/month-view-event-titles-vs-dots-iphone-calendars/ | reviewed 2026-11-04 | "Supported via long-press drag in iOS 18" | Q6 | C | highlights |

**Inference (Q6):** leading mobile apps converge on agenda or schedule as the default phone view, a docked month/strip that scrolls in sync with the list, tap-hold to pick up an event, then handles to resize. The 1000 ms FullCalendar default is slower than the third-of-a-second PrimeCal choice; set eventLongPressDelay explicitly (about 300 to 500 ms, test on a device) and keep a visible haptic or lift cue when the hold completes. Swipe-between-ranges is documented for Fantastical, Morgen and the Calendar.com app, none with a duration; reuse the Q2 motion budget.

## Strongest actionable specs (for the build)

1. Drag: 5 px threshold, 15 min snap, live time readout, Esc cancels, Undo toast about 10 s, series asks occurrence vs series. Grades A (FullCalendar) and B.
2. Motion: Carbon tokens 70/110/150/240/400 ms, productive easing, exits faster than enters, reduced motion swaps slide for instant or 70 to 110 ms fade. Grade A.
3. Loading: keep previous range visible, delay any indicator, no skeleton under 1 s, CLS under 0.1, INP at or under 200 ms with drag feedback under 100 ms. Grade A.
4. Keyboard: t, j/k, c, ?, views, plus grab/move/resize with Enter or Space, arrows, Shift for end edge, Esc, edit dialog fallback. Grade A (Google, Notion) and B (grab pattern).
5. FullCalendar defaults to override: snapDuration 30 min, scrollTime 06:00 reapplied on each range change, nowIndicator off, long press 1000 ms.
