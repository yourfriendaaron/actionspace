/**
 * The `layers` feature (lane D): `research/calendar/FEATURES.md` "layers".
 * Turned on by `layers`. It draws a legend in the side rail, "Calendars" or
 * the app's `layersLabel`, one checkbox per layer with its swatch, leaves the
 * hidden layers' events out of the frame, and gives a layer's colour to its
 * events that set none. When no layer sets a colour, each shows its category
 * colour (`layerMarks`), the one its events' dots carry, so the legend is the
 * key that names each colour. An event with no layer, or one naming no listed
 * layer, is always drawn.
 *
 * The hidden layers are the app's when it passes `hiddenLayers`, else the
 * feature's own, every layer shown at first; `onHiddenLayersChange` hears of
 * each change either way.
 */
import { Button, Checkbox } from "@carbon/react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { layerMarks, type CalendarLayer } from "../days.js";
import type { CalendarFeature, RailPanel } from "./types.js";

/** The legend's name, the rail panel's label and its disclosure's text when the calendar is narrow. */
const LABEL = "Calendars";
const NONE_HIDDEN: readonly string[] = [];
const NO_LAYERS: readonly CalendarLayer[] = [];

interface LegendProps {
  layers: readonly CalendarLayer[];
  /** The legend's name: the app's `layersLabel`, else "Calendars". */
  label: string;
  hidden: ReadonlySet<string>;
  /** The legend's own heading is hidden when the calendar is narrow: its disclosure already says its name. */
  compact: boolean;
  onToggle(id: string, shown: boolean): void;
  onShowAll(): void;
}

/** The swatch's class: the layer's own colour, else its category colour, else the primary fill its events keep. */
function swatchClass(layer: CalendarLayer, category: number | null): string {
  if (layer.color !== undefined) return `as-ds-calendar-layers__swatch--${layer.color}`;
  return category === null ? "as-ds-calendar-layers__swatch--primary" : `as-ds-calendar__category--${String(category)}`;
}

/** The legend: a group of checkboxes, each with its layer's swatch, and a note with a way back when every layer is hidden. */
function Legend({ layers, label, hidden, compact, onToggle, onShowAll }: LegendProps): ReactNode {
  const id = useId();
  const allHidden = layers.every((layer) => hidden.has(layer.id));
  const marks = useMemo(() => layerMarks(layers), [layers]);
  return (
    <fieldset className="as-ds-calendar-layers" aria-describedby={allHidden ? `${id}-note` : undefined}>
      <legend className={compact ? "cds--visually-hidden" : "as-ds-calendar-layers__title"}>{label}</legend>
      <ul className="as-ds-calendar-layers__list">
        {layers.map((layer, index) => (
          <li key={layer.id} className="as-ds-calendar-layers__item">
            <Checkbox
              id={`${id}-${String(index)}`}
              checked={!hidden.has(layer.id)}
              labelText={
                <span className="as-ds-calendar-layers__label">
                  <span
                    className={`as-ds-calendar-layers__swatch ${swatchClass(layer, marks.get(layer.id)?.category ?? null)}`}
                    aria-hidden="true"
                  />
                  <span className="as-ds-calendar-layers__name">{layer.label}</span>
                </span>
              }
              onChange={(_, { checked }) => {
                onToggle(layer.id, checked);
              }}
            />
          </li>
        ))}
      </ul>
      {allHidden ? (
        <div className="as-ds-calendar-layers__note">
          <p id={`${id}-note`}>{label === LABEL ? "All calendars hidden" : "All hidden"}</p>
          <Button kind="ghost" size="sm" onClick={onShowAll}>
            Show all
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}

const Layers: CalendarFeature = ({ context, frame, next }) => {
  const { layers: given = NO_LAYERS, layersLabel: label = LABEL, hiddenLayers, onHiddenLayersChange } = context.props;
  const [own, setOwn] = useState<readonly string[]>(NONE_HIDDEN);
  const hiddenIds = hiddenLayers ?? own;
  // Its contents are what count, so the hidden set keeps its identity while they do.
  const hiddenKey = JSON.stringify(hiddenIds);
  const hidden = useMemo(() => new Set(JSON.parse(hiddenKey) as string[]), [hiddenKey]);

  const events = useMemo(() => {
    if (given.length === 0) return frame.events;
    const byId = new Map(given.map((layer) => [layer.id, layer]));
    return frame.events.flatMap((event) => {
      const layer = event.layer === undefined ? undefined : byId.get(event.layer);
      if (layer === undefined) return [event];
      if (hidden.has(layer.id)) return [];
      return event.color === undefined && layer.color !== undefined ? [{ ...event, color: layer.color }] : [event];
    });
  }, [frame.events, given, hidden]);

  const { compact } = context;
  const passed = useMemo(() => {
    if (given.length === 0) return frame.events === events ? frame : { ...frame, events };
    const ids = JSON.parse(hiddenKey) as string[];
    const change = (nextHidden: string[]): void => {
      if (hiddenLayers === undefined) setOwn(nextHidden);
      onHiddenLayersChange?.(nextHidden);
    };
    const onToggle = (id: string, shown: boolean): void => {
      if (shown === !hidden.has(id)) return;
      // An id the app hides that names no listed layer is kept as the app gave it.
      change(shown ? ids.filter((each) => each !== id) : [...ids, id]);
    };
    const onShowAll = (): void => {
      const listed = new Set(given.map((layer) => layer.id));
      change(ids.filter((each) => !listed.has(each)));
    };
    const panel: RailPanel = {
      id: "layers",
      label,
      content: <Legend layers={given} label={label} hidden={hidden} compact={compact} onToggle={onToggle} onShowAll={onShowAll} />,
    };
    return { ...frame, events, rail: [...frame.rail, panel] };
  }, [frame, events, given, label, hidden, hiddenKey, compact, hiddenLayers, onHiddenLayersChange]);
  return next(passed);
};

export default Layers;
