# Calendar features: the contract

Every feature here is opt-in. A `Calendar` given none of their props draws
and behaves exactly as it does without this file, and loads none of their
code (`SCOPE-01` 1c). Evidence for each choice: `research/calendar/RESEARCH.md`
"Feature set".

## Times and ranges

One encoding for every time a feature reads or writes (`CalendarTime` in
`days.ts`): an ISO 8601 instant with its offset or `Z`
(`2026-11-18T14:00:00Z`, `2026-11-18T09:00:00-05:00`), or a bare day
`YYYY-MM-DD` for an all-day time. A zone-less date-time is never used: the
calendar reads times with `Date`, which would place one in the browser's
zone, not the team's. This holds for an event's `start` and `end`, a
repeat's `except` entries, an occurrence's `occurrence`, and the values
`onEventChange` and `onCreate` receive. An `end` is exclusive.

Two shapes, never one reused for the other:

- `CalendarRange` `{ start, end }`: team days `YYYY-MM-DD`, both included.
  The selection, the context's `range` and `onRangeChange` use it.
- `CalendarSlot` `{ start, end, allDay }`: a span of `CalendarTime`, `end`
  exclusive. `onCreate` receives one, and `CalendarEventChange` extends it.

## How a feature loads

- Each feature is one module under `src/calendar/features/<id>.tsx` whose
  default export is a `CalendarFeature` (`features/types.ts`). Nothing
  imports a feature module statically: `features/index.ts` holds one
  `import()` loader per feature id and the function that says which ids a
  set of props turns on (`featuresFor(props)`). `test/app-build.test.ts`
  proves a page with a bare calendar carries none of them, each in a chunk
  of its own.
- A feature module never imports `../calendar.js`: `buildAppUi` resolves an
  import of it to the split wrapper, which would pull the calendar's chunk
  into the feature's, and the calendar imports the features' loaders. The
  props and their types are in `../props.js`, the rest in `../days.js`.
- The calendar loads the modules its props turn on. Until each has loaded,
  the calendar draws what it draws without it: a view it supplies is not
  offered, its panels are absent, and a view it supplies that is already
  asked for draws the loading skeleton in that view's shape. The server and
  the hydrating render draw no feature, so their markup matches; a calendar
  mounted after a module loaded draws with it at once.
- FullCalendar is keyed by the drawn range, the loaded feature ids and
  whether the calendar is compact, so a plugin a feature adds takes effect
  on the remount its load causes.
- A feature that fails to load is left off for the page and reported once with
  `reportError`; the calendar keeps working without it, and a view it
  supplied falls back to the opening view of the views left.

## The chain

A loaded feature is a component in a chain. Each one receives the
`FeatureContext` (read-only facts and the calendar's own actions) and the
`FeatureFrame` built so far, may use hooks, and renders `next(frame)` once
with its own additions. The calendar's own drawing is the end of the chain,
and draws from the final frame:

| Frame field | What the calendar does with it |
| --- | --- |
| `plugins` | Adds them to FullCalendar's. Keep each plugin object stable. |
| `options` | Spreads them over FullCalendar's options, after the calendar's own. A feature sets only the options the features table gives it. `eventClass` is composed: the calendar's own class stays and the feature's goes beside it. |
| `events` | The events drawn, after expansion and filtering. Starts as `drawable(props.events)`. |
| `views` | The views offered, in `VIEW_ORDER`. Starts as `offeredViews(props.views)` minus the views whose feature has not loaded. |
| `rail` | `RailPanel`s `{ id, label, content }` drawn in the side rail, in order. With none, no rail is drawn. At 672 px and wider the rail sits left of the grid at 256 px, each panel a region named by its `label`; below it, the panels sit above the grid, each collapsed behind a disclosure titled by its `label`. |
| `overlay` | Nodes drawn after the grid, inside the calendar section (the undo toast, the move announcer). |
| `popupActions(event)` | Buttons drawn at the foot of the event popup, after the app's `eventPanel`. Choosing one closes the popup without returning focus, then runs it. |
| `shortcuts` | Keys bound and listed in the shortcut help beside the calendar's own (see "Shortcuts"). |

The calendar keeps for itself `eventContent`, `eventDidMount`,
`eventClick`, `dayCellTopContent`, `dayCellClass`, `key`,
`initialView` and `initialDate`; no feature sets them.

### Composing a frame

- A feature builds its frame by spreading the incoming one, appending to
  its arrays (`plugins`, `rail`, `overlay`, `shortcuts`, the list
  `popupActions` returns) and spreading `options`. Rail and overlay order is
  append only: a later feature's panel sits below an earlier one's.
- It writes only the option keys the features table gives it, and never
  writes `undefined` to one.
- `options.views` is merged deeply: spread the incoming `views` and the
  entry of each view it sets
  (`views: { ...frame.options.views, timeGrid: { ...frame.options.views?.timeGrid, weekNumbers: true } }`).
- A derived field (expanded events, a callback, a plugin list) is memoised
  on its inputs, so an unchanged input keeps the frame's identity.
- A feature with nothing to add passes the incoming frame to `next`
  unchanged.
- `test/support/calendar-feature.tsx` renders one feature as the chain
  does: `featureContext(overrides)`, `baseFrame(events)`, and
  `renderFeature(feature, { context, frame })`, which captures the frame
  the feature passes to `next` and draws its rail and overlay.

`FEATURE_ORDER` is: `recurrence`, `layers`, `views`, `editing`,
`miniMonth`, `zones`. A feature reads only the frame fields of features
before it.

The context's `navigate(view, day)` moves the calendar as its toolbar does,
through `onNavigate` when controlled and announced; `openPopup(id,
occurrence?)` opens an event's popup as choosing it does; `compact` is true
when the calendar is narrower than 672 px, false until measured and on the
server.

## The popup

The popup opens on choosing an event with no `href` when the app supplies
`eventPanel` or a loaded feature offers a popup action for that event.
Otherwise choosing an event calls `onEventSelect` alone. `onEventSelect` is
called in both cases, with `(id)` for a single event and `(id, occurrence)`
for an occurrence of a series.

## Range (core)

`onRangeChange?: (range: CalendarRangeChange) => void`, with
`{ start, end, previous, next }`: the drawn days and the days one step
before and after, each a `CalendarRange`, for the app to fetch ahead. It is
called after mount and whenever the drawn days change, never twice for the
same days. It is built into the calendar, not a loaded feature.

## Opening and the year (core)

- An uncontrolled calendar (no `view` and no `defaultView` prop) that has
  not yet navigated switches its own view to `agenda` on the first measure
  that comes out compact, when `agenda` is offered. The switch is not
  announced and does not call `onNavigate`.
- In `year`, choosing a day's number opens that day in `day` when offered,
  else `week`, else `month`, through `onNavigate`.

## The features

| Id | Turned on by | FullCalendar options and plugins it owns | Lane |
| --- | --- | --- | --- |
| `recurrence` | any event with `repeat` | none | B |
| `layers` | `layers` | none | D |
| `views` | `views` naming `agenda` or `year` | `listPlugin`, `multiMonthPlugin`, `views.listWeek`, `views.multiMonthYear` | C |
| `editing` | `onEventChange` or `onCreate` | `editable`, `eventStartEditable`, `eventDurationEditable`, `eventDrop`, `eventResize`, `eventAllow`, `snapDuration`, `selectable` and `select` while `context.view` is a time grid, `selectMirror`, `longPressDelay`, `eventClass` | A |
| `miniMonth` | `miniMonth` | none | D |
| `zones` | `secondZone` | `slotHeaderContent`, `weekNumberHeaderContent`, `views.timeGrid.weekNumbers` | C |

Each lane's class names stay in its namespace: lane A
`as-ds-calendar-editing__*` and `as-ds-calendar__event-box--busy`; lane C
`as-ds-calendar-views__*` and `as-ds-calendar-zones__*`; lane D
`as-ds-calendar-layers__*` and `as-ds-calendar-mini-month__*`. Popup action
ids are `move` and `duration`; rail panel ids are `layers` and `miniMonth`.

A feature's failure goes to `globalThis.reportError` with an `Error`, never
the console (`OBS-01`).

### recurrence (lane B)

- `CalendarEvent.repeat?: CalendarRepeat`, with
  `{ rule: string; except?: readonly CalendarTime[] }`. `rule` is an
  RFC 5545 `RRULE` value without the `RRULE:` prefix
  (`FREQ=WEEKLY;BYDAY=MO,WE`). `except` lists the starts of occurrences to
  skip, matched as instants (a bare day for an all-day series).
- The event's `start` and `end` are its first occurrence. Each occurrence
  keeps the first one's team-zone wall time and duration across a
  daylight-saving change: occurrences are expanded with `rrule` in team
  wall time and written back as instants with their offset.
- The expansion window is the starts in [the team-day start of
  `range.start` minus the series' duration, the team-day start of the day
  after `range.end`). Of those, the occurrences that overlap the range are
  kept, so an occurrence that began before the range and runs into it is
  drawn.
- Each occurrence, the first included, is a `CalendarEvent` with the
  series' `id`, its `repeat`, `repeats: true` and `occurrence` set to its
  own start; its key is `keyOf` (`days.ts`), `id@occurrence`.
- A rule that does not parse draws the first occurrence alone and is
  reported once per series id and rule.
- At most 500 occurrences are drawn per series per range.

### layers (lane D)

- `layers?: readonly CalendarLayer[]`, with
  `{ id: string; label: string; color?: CalendarEventColor }`;
  `CalendarEvent.layer?: string`. An event with no layer, or one naming no
  listed layer, is always drawn; a layer's colour applies to its events that
  set none. A layer colour outside `CALENDAR_EVENT_COLORS` throws the
  core's `DesignSystemRefusal`.
- `hiddenLayers?: readonly string[]` with
  `onHiddenLayersChange?: (hidden: string[]) => void` controls which are
  hidden; without them the feature keeps that state itself, all shown.
- The rail panel (id `layers`) is a legend, labelled "Calendars": one
  checkbox per layer with its swatch and label. `layers: []` draws no
  panel.
- With every layer hidden, the core's empty state stands in the grid and
  the legend says "All calendars hidden".

### views (lane C)

- `CalendarView` includes `agenda` (FullCalendar `listWeek`: the week's
  events as a list, by day) and `year` (`multiMonthYear`). They are offered
  only when `views` names them; `offeredViews(undefined)` is the four views
  `CALENDAR_VIEWS` lists. Once the feature loads the calendar offers them
  itself; the feature adds the plugins and `views` options that draw them.
- An agenda week with no events keeps the core's empty state: the feature
  sets `views.listWeek.noEventsContent` to render nothing.

### editing (lane A)

- `onEventChange?: (change: CalendarEventChange) => boolean | void | Promise<boolean | void>`,
  with `{ id, occurrence?, start, end, allDay, kind: "move" | "resize", scope: "event" | "series" }`.
  `false`, a rejected promise or a thrown error refuses the change.
- An event with `editable: false`, an `href`, or no `onEventChange` cannot
  be moved: the core passes `editable: false` into that event's
  FullCalendar input, and leaves `editable` unset on every other. Moves
  snap to 15 minutes in the time grids and to days in month.
- Showing a change: the feature always calls `info.revert()`, and draws the
  pending or accepted place as an override of the event in `frame.events`,
  keyed by `keyOf`. While a returned promise is pending the event is marked
  busy (`as-ds-calendar__event-box--busy` through `eventClass`), and a busy
  event fails `eventAllow`. The override is cleared when the change is
  refused, or when `props.events` changes identity after the change
  settles.
- A series: moving or resizing an event with `repeat !== undefined` or
  `repeats === true` asks "This event" or "All events" in a dialog before
  calling `onEventChange`; Escape refuses. For both scopes `start` and
  `end` are the moved occurrence's new times and `occurrence` its old
  start. For "This event", the app adds `occurrence` to the series'
  `except` and stores a new event with its own id.
- Keyboard: the popup offers "Move" (action id `move`) and "Change
  duration" (`duration`). Each puts a focused move handle in `overlay` that
  handles its own arrows, Enter and Escape; the feature adds no frame
  shortcuts for those keys. Move: arrows step by the snap (left and right
  by a day, up and down by 15 minutes; in month, up and down by a week),
  Enter drops, Escape restores. Change duration: up and down change the
  end. Each step previews through the override and is announced
  ("Standup, Tuesday 9:45 to 10:00").
- Failures: a thrown or rejected `onEventChange` is reported once per
  error with `reportError`. A thrown, rejected or `false` change is
  announced "Couldn't move <title>"; returning `false` reports nothing.
- An accepted change shows a toast "Moved Standup to Tuesday 9:45" with
  Undo for 10 s, announced with "Action available: Undo."; a new change
  replaces the toast. The 10 s stop while the pointer is over the toast or
  focus is in it, and run on from the time left. The toast's only tab stops
  are Undo and Close. Undo calls `onEventChange` with the original change,
  `start` and `end` swapped back to the old times. While the app decides
  the undo the toast holds open, its 10 s stopped, Undo reading "Undoing…"
  and taking no second press (nor `z`); accepted, the toast leaves through
  its exit. A refused undo reverts like any change, and the same toast
  turns to an error, "Undo did not go through." over "Standup stays where
  you moved it." (or a standard code's sentence), with Undo offered again
  and the 10 s held until the person acts or closes it. An Undo on a newer
  change's toast is that change's own undo, even while an older one is
  still deciding. A change or undo that settles after a newer change to
  the same event began leaves the newer one's place and busy mark. The
  `z` shortcut is Undo while the toast shows.
- `onCreate?: (slot: CalendarSlot) => void`: dragging across empty slots in
  the time grids, or pressing `c`, creates. `c` is bound only with
  `onCreate`, and creates on `context.day` in every view: the next hour
  when that day is today, else the first working hour. In month,
  `selection` and `onSelectionChange` keep their behaviour, which is why
  `selectable` and `select` are the feature's only in the time grids.
- Touch: a long press of 300 ms starts a drag.

### miniMonth (lane D)

- `miniMonth?: boolean` adds a rail panel (id `miniMonth`, label "Month"):
  a month grid with its own previous and next, today marked, the drawn
  days marked, and choosing a day calling `context.navigate` there in the
  current view.
- It shows `context.day`'s month whenever `context.day` changes, and keeps
  its own position otherwise.
- Its keyboard is the WAI-ARIA date grid: arrows by day and week, Home and
  End to the week's ends, PageUp and PageDown by month, with a roving
  tabindex.
- Rail order is append only, so the layers legend sits above it.

### zones (lane C)

- `secondZone?: { timeZone: string; label?: string }` labels each time-grid
  hour in the second zone beside the team zone (`slotHeaderContent`), and
  the axis header with both zones' short names (`label` when given), drawn
  in `weekNumberHeaderContent` with `weekNumbers: true` scoped to the time
  grids through `options.views.timeGrid`. Month, agenda and year draw no
  second zone.

## Shortcuts (core)

Without `shortcuts`, the calendar binds `t`, `[`, `]`, `d`, `w` (work week,
else week) and `m` while focus is inside it, as it always has, and the keys
the frame adds, also only inside it.

`shortcuts?: boolean` binds on the document, page-wide: `t` today, `j`, `n`
or `]` next, `k`, `p` or `[` previous, `d` day, `w` week (else work week),
`x` work week, `m` month, `a` agenda and `y` year for the offered views, `?`
the shortcut help, and every key the frame adds. A press is left alone when
it was already handled (`defaultPrevented`), during IME composition, with
any modifier but Shift, when its target is editable
(`input, textarea, select, [contenteditable]:not([contenteditable="false"])`),
or when it is inside
`.cds--modal, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .cds--overflow-menu-options`.
A key pressed from outside the calendar moves it without taking focus.
`aria-keyshortcuts` names each control's keys, and the help is a Carbon
passive modal that hands focus back when it closes.

A frame key that is one of the calendar's own is not bound: the calendar's
keys win.

Shortcut keys are lowercase letters or `?`, `[` and `]`: a key is matched as
`KeyboardEvent.key` reports it, so Shift with a letter matches nothing.

## Styles

Each lane's stylesheet is a partial under `src/calendar/features/`, `@use`d
by `calendar.scss`, so an app's opt-in to the calendar's styles is still the
one `calendar.scss`: `_editing.scss` (lane A), `_views.scss` (lane C, the
zones' styles included) and `_rail.scss` (lane D). Each holds only its
lane's namespaces ("The features").

## Motion

Transitions use Carbon durations and productive easing, and run only under
`prefers-reduced-motion: no-preference`. No feature adds motion of its own
beyond its toast's entrance.

## What each lane owns

| Lane | Owns | Must not touch |
| --- | --- | --- |
| A editing | `features/editing.tsx`, `features/_editing.scss`, `test/calendar-editing.test.tsx`, `src/stories/CalendarEditing.stories.tsx` | everything else |
| B recurrence | `features/recurrence.tsx`, `test/calendar-recurrence.test.tsx`, `src/stories/CalendarRecurrence.stories.tsx` | everything else |
| C views and zones | `features/views.tsx`, `features/zones.tsx`, `features/_views.scss`, `test/calendar-views.test.tsx`, `src/stories/CalendarViews.stories.tsx` | everything else |
| D rail | `features/layers.tsx`, `features/mini-month.tsx`, `features/_rail.scss`, `test/calendar-rail.test.tsx`, `src/stories/CalendarRail.stories.tsx` | everything else |
| core | `calendar.tsx`, `props.ts`, `days.ts`, `skeleton.tsx`, `index.ts`, `features/index.ts`, `features/types.ts`, `lazy/calendar.tsx`, `calendar.scss`, `test/support/calendar-feature.tsx`, `test/calendar-feature.test.tsx`, `test/calendar-chain.test.tsx`, `GUIDE.md`, the change note, `package.json`, the lockfile | |
