/**
 * Carbon's `DatePicker`, split: `buildAppUi` puts this module where Carbon's
 * own `DatePicker` module would be, so every `DatePicker` an app draws
 * (and Carbon's `FluidDatePicker`, which draws one) loads Carbon's with
 * flatpickr and its locales in a chunk of their own (`./split.ts`).
 *
 * Until that chunk has loaded, the picker draws Carbon's markup around its
 * inputs, so the field holds its place and its look, with its `value` written
 * in the picker's `dateFormat`; what is typed there carries over to the real
 * picker (`./split.ts`). The chunk loads when the
 * page first goes idle, so a picker opened after that opens at once; one on
 * the first screen loads as soon as it renders.
 */
import { Children, cloneElement, forwardRef, isValidElement, type ReactNode, type Ref } from "react";
import { DatePickerInput, usePrefix, type DatePickerProps } from "@carbon/react";
import type * as Carbon from "@carbon/react";
import { SPLIT_PLACEHOLDER, splitComponent } from "./split.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const two = (n: number): string => String(n).padStart(2, "0");

/** A date's tokens in flatpickr's format language, English names as Carbon's default `en` locale writes them. */
const TOKENS: Readonly<Record<string, (date: Date) => string>> = {
  d: (date) => two(date.getDate()),
  j: (date) => String(date.getDate()),
  D: (date) => (DAYS[date.getDay()] as string).slice(0, 3),
  l: (date) => DAYS[date.getDay()] as string,
  m: (date) => two(date.getMonth() + 1),
  n: (date) => String(date.getMonth() + 1),
  M: (date) => (MONTHS[date.getMonth()] as string).slice(0, 3),
  F: (date) => MONTHS[date.getMonth()] as string,
  Y: (date) => String(date.getFullYear()),
  y: (date) => two(date.getFullYear() % 100),
};

/**
 * `value` as the picker writes it in its input: a string as given, a date or
 * timestamp in `format`. Undefined for a format token or locale this does not
 * write, so the placeholder shows the field empty rather than wrong text.
 */
function placeholderText(value: unknown, format: string, locale: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  const date = value instanceof Date ? value : typeof value === "number" ? new Date(value) : undefined;
  if (date === undefined || Number.isNaN(date.getTime())) return undefined;
  let text = "";
  for (let at = 0; at < format.length; at += 1) {
    const char = format[at] as string;
    if (char === "\\") {
      text += format[at + 1] ?? "";
      at += 1;
    } else if (/[A-Za-z]/.test(char)) {
      const token = TOKENS[char];
      const named = "DlMF".includes(char);
      if (token === undefined || (named && locale !== undefined && locale !== "en")) return undefined;
      text += token(date);
    } else text += char;
  }
  return text;
}

/**
 * Carbon's wrapper and inputs, as its `DatePicker` draws them, before
 * flatpickr is attached: the same class names, the props it hands its first
 * two `DatePickerInput`s, and the rest on the outer element.
 */
const DatePickerPlaceholder = forwardRef<HTMLDivElement, DatePickerProps>(function DatePickerPlaceholder(props, ref) {
  const prefix = usePrefix();
  const {
    allowInput: _allowInput,
    appendTo: _appendTo,
    children,
    className,
    closeOnSelect: _closeOnSelect,
    dateFormat = "m/d/Y",
    datePickerType,
    disable: _disable,
    enable: _enable,
    inline: _inline,
    invalid,
    warn,
    light = false,
    locale,
    maxDate: _maxDate,
    minDate: _minDate,
    onChange: _onChange,
    onClose: _onClose,
    onOpen: _onOpen,
    readOnly = false,
    short = false,
    value,
    parseDate: _parseDate,
    nextMonthAriaLabel: _nextMonthAriaLabel,
    prevMonthAriaLabel: _prevMonthAriaLabel,
    ...rest
  } = props as DatePickerProps & { parseDate?: unknown; nextMonthAriaLabel?: string; prevMonthAriaLabel?: string };
  const pickerClasses = [
    `${prefix}--date-picker`,
    short ? `${prefix}--date-picker--short` : "",
    light ? `${prefix}--date-picker--light` : "",
    datePickerType === undefined ? "" : `${prefix}--date-picker--${datePickerType}`,
  ]
    .filter((name) => name !== "")
    .join(" ");
  const values = Array.isArray(value) ? (value as unknown[]) : [value];
  const inputs = Children.toArray(children as ReactNode).map((child, index) => {
    if (index > 1 || !isValidElement<{ invalid?: boolean; warn?: boolean; defaultValue?: unknown }>(child)) return child;
    const childInvalid = invalid ?? child.props.invalid;
    const text = child.props.defaultValue === undefined ? placeholderText(values[index], dateFormat, locale) : undefined;
    return cloneElement(child, {
      ...(child.type === DatePickerInput ? { datePickerType } : {}),
      ...(text === undefined ? {} : { defaultValue: text }),
      readOnly,
      invalid: childInvalid,
      warn: childInvalid === true ? false : (warn ?? child.props.warn),
    } as object);
  });
  return (
    <div ref={ref} className={className === undefined ? `${prefix}--form-item` : `${prefix}--form-item ${className}`} {...rest} {...{ [SPLIT_PLACEHOLDER]: "" }}>
      <div className={pickerClasses}>{inputs}</div>
    </div>
  );
});

/** Carbon's `DatePicker`, loaded from its own chunk; its placeholder until then. */
const DatePicker = splitComponent<DatePickerProps & { ref?: Ref<HTMLDivElement> }>(
  // The ES module's default export: TypeScript reads Carbon, a package with no `"type": "module"`, as CommonJS.
  async () => (await import("@carbon/react/es/components/DatePicker/DatePicker.js")) as unknown as { default: typeof Carbon.DatePicker },
  DatePickerPlaceholder,
);

export default DatePicker;
