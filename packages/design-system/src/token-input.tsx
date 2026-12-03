/**
 * `TokenInput` (`DSN-25`): a field that turns typed text into tokens (an
 * address, a tag) and never drops text typed but not yet committed. Carbon
 * ships tags and a text input but nothing that joins them, and the failure
 * this exists for is a submit that sends the committed tokens and silently
 * loses the half-typed one.
 *
 * - Enter, a comma, leaving the field and submitting its form all commit the
 *   typed text. Text holding several tokens (a pasted list) splits on commas,
 *   semicolons and line breaks. Enter while an input method composes picks
 *   its candidate and commits nothing.
 * - Removing a token from its focused tag moves focus to the next tag's
 *   remove button, or to the field when none follows.
 * - A part `validate` refuses stays in the field, flagged inline with its
 *   reason; the parts it accepts are committed.
 * - On submit with text pending, the submit is held: valid text is committed
 *   first and the form submitted again once the parent holds the new tokens,
 *   so the form's handler reads them; invalid text refuses the submit and
 *   takes focus.
 * - Text leaves the field only once `tokens` holds what it committed. A
 *   parent that does not take a token keeps its text in the field.
 * - The typed text is the field's own state, so a keystroke renders only
 *   this field (`DSN-19`). Handlers read it from the input itself, which is
 *   current between renders.
 */

import { DismissibleTag, TextInput } from "@carbon/react";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { refuseEscapeHatches } from "./refusals.js";

export interface TokenInputProps {
  id: string;
  labelText: string;
  /** The committed tokens; the parent holds them. */
  tokens: readonly string[];
  /** Called with the whole new list when tokens are committed or removed. */
  onChange: (tokens: readonly string[]) => void;
  /** Returns the reason a part cannot be a token, as a sentence; nothing when it can. */
  validate?: (token: string) => string | undefined;
  helperText?: string;
  placeholder?: string;
  /** The remove button's label, before the token's text; "Remove" where none is given. */
  removeLabel?: string;
  /**
   * Known values offered while typing: those containing the typed text, case
   * aside, less the tokens already held, listed under the field to pick from.
   * Given, the field is a combobox (ARIA APG list autocomplete); absent, it
   * stays a plain text input.
   */
  suggestions?: readonly string[];
}

/** Where the suggestion list is drawn: Carbon's field wrapper. */
type PortalTarget = Parameters<typeof createPortal>[1];

/** The listed suggestions for the typed text: those containing it, case aside, not already held, each once. */
function matching(suggestions: readonly string[], typed: string, tokens: readonly string[]): readonly string[] {
  const query = typed.trim().toLowerCase();
  if (query === "") return [];
  return [...new Set(suggestions)].filter((value) => value.toLowerCase().includes(query) && !tokens.includes(value));
}

const SEPARATORS = /[,;\r\n]+/;

/** The submit event as the listener reads it. */
interface SubmitLike {
  readonly currentTarget: unknown;
  readonly submitter?: unknown;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

/** The form the field sits in, as this component uses it. */
interface FormLike {
  contains(node: unknown): boolean;
  requestSubmit(submitter?: unknown): void;
  addEventListener(type: "submit", listener: (event: SubmitLike) => void, options: { capture: boolean }): void;
  removeEventListener(type: "submit", listener: (event: SubmitLike) => void, options: { capture: boolean }): void;
}

/** The text input, as this component uses it: its value is current between renders. */
interface FieldLike {
  readonly value: string;
  readonly form: FormLike | null;
  focus(): void;
}

interface Resubmit {
  form: FormLike;
  submitter: unknown;
}

/** A commit waiting for the parent: the tokens it added and the text that stays in the field. */
interface Awaiting {
  added: readonly string[];
  rest: string;
  resubmit: Resubmit | undefined;
}

export function TokenInput(props: TokenInputProps): ReactNode {
  refuseEscapeHatches("TokenInput", props);
  const { id, labelText, tokens, onChange, validate, helperText, placeholder, removeLabel = "Remove", suggestions } = props;

  const [text, setText] = useState("");
  // The suggestion list: the option the arrows made active, whether Escape or
  // leaving the field closed it, and Carbon's field wrapper it is drawn in.
  const [active, setActive] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  const [fieldWrapper, setFieldWrapper] = useState<PortalTarget | null>(null);
  const [invalid, setInvalid] = useState<string | undefined>(undefined);
  const [awaiting, setAwaiting] = useState<Awaiting | undefined>(undefined);
  const [resubmit, setResubmit] = useState<Resubmit | undefined>(undefined);
  const input = useRef<HTMLInputElement | null>(null);
  const field = (): FieldLike | null => input.current as unknown as FieldLike | null;

  // Once the parent holds what was committed, the field keeps only the
  // refused text and a held submit is due. Settled in render, so the field
  // never shows committed text beside its token.
  if (awaiting !== undefined && awaiting.added.every((token) => tokens.includes(token))) {
    setAwaiting(undefined);
    setText(awaiting.rest);
    if (awaiting.resubmit !== undefined) setResubmit(awaiting.resubmit);
  }

  useEffect(() => {
    if (resubmit === undefined) return;
    const { form, submitter } = resubmit;
    if (submitter !== null && submitter !== undefined && form.contains(submitter)) form.requestSubmit(submitter);
    else form.requestSubmit();
  }, [resubmit]);

  /**
   * Commits the typed text, split on the separators, or a picked suggestion
   * whole in its place, since a known value may hold a separator; returns
   * whether any of it was refused.
   */
  function commit(held: Resubmit | undefined, picked?: string): boolean {
    setActive(-1);
    const parts =
      picked === undefined
        ? (field()?.value ?? text)
            .split(SEPARATORS)
            .map((part: string) => part.trim())
            .filter((part: string) => part !== "")
        : [picked];
    const refused: string[] = [];
    const added: string[] = [];
    let reason: string | undefined;
    for (const part of parts) {
      const why = validate?.(part);
      if (why !== undefined) {
        refused.push(part);
        reason ??= why;
      } else if (!tokens.includes(part) && !added.includes(part)) {
        added.push(part);
      }
    }
    setInvalid(reason);
    setAwaiting({ added, rest: refused.join(", "), resubmit: refused.length === 0 ? held : undefined });
    if (added.length > 0) onChange([...tokens, ...added]);
    return refused.length > 0;
  }

  const pending = (): boolean => (field()?.value ?? text).trim() !== "";

  // The submit listener sees this render's tokens and handlers.
  const onSubmit = useRef<(event: SubmitLike) => void>(() => {});
  useEffect(() => {
    onSubmit.current = (event) => {
      if (!pending()) return;
      // The form's own handler must not run on the tokens it held before this text.
      event.preventDefault();
      event.stopImmediatePropagation();
      const refused = commit({ form: event.currentTarget as FormLike, submitter: event.submitter ?? null });
      if (refused) field()?.focus();
    };
  });

  // Capture on the form itself runs before React's submit handler, which is
  // delegated to the root and runs in the bubble phase.
  useEffect(() => {
    const form = field()?.form ?? null;
    if (form === null) return undefined;
    const listener = (event: SubmitLike): void => onSubmit.current(event);
    form.addEventListener("submit", listener, { capture: true });
    return () => form.removeEventListener("submit", listener, { capture: true });
  }, []);

  // A removed tag takes its focused dismiss button with it; focus moves to the
  // next tag's dismiss button, or to the field when none follows. The render
  // after a removal settles it: a parent that declined it still holds the
  // token, and the pending move is dropped rather than left for a later change.
  const tagList = useRef<HTMLDivElement | null>(null);
  const refocus = useRef<{ token: string; at: number } | undefined>(undefined);
  useEffect(() => {
    const pendingMove = refocus.current;
    if (pendingMove === undefined) return;
    refocus.current = undefined;
    if (tokens.includes(pendingMove.token)) return;
    const list = tagList.current as unknown as { querySelectorAll(selector: string): ArrayLike<FieldLike> } | null;
    const next = list?.querySelectorAll("button")[pendingMove.at];
    (next ?? field())?.focus();
  });

  const remove = (token: string, at: number): void => {
    const active = (globalThis as unknown as { document?: { activeElement?: unknown } }).document?.activeElement;
    const list = tagList.current as unknown as { contains(node: unknown): boolean } | null;
    if (active !== undefined && active !== null && list?.contains(active) === true) refocus.current = { token, at };
    onChange(tokens.filter((one) => one !== token));
  };

  // The suggestion list, open while typed text matches a value and neither
  // Escape nor leaving the field closed it.
  const listed = suggestions === undefined ? [] : matching(suggestions, text, tokens);
  const open = listed.length > 0 && !dismissed;
  const listId = `${id}-suggestions`;
  const optionId = (at: number): string => `${id}-suggestion-${String(at)}`;
  const activeAt = open && active < listed.length ? active : -1;

  // Drawn inside Carbon's field wrapper, the input's parent, so the list sits
  // under the input and over the helper text, as Carbon's ComboBox menu does.
  const offersSuggestions = suggestions !== undefined;
  useEffect(() => {
    if (offersSuggestions) setFieldWrapper((input.current as unknown as { parentElement: PortalTarget | null } | null)?.parentElement ?? null);
  }, [offersSuggestions]);

  // The active option scrolls into the list's view, as the arrows move it.
  useEffect(() => {
    if (activeAt < 0) return;
    const option = (globalThis as unknown as { document?: { getElementById(id: string): { scrollIntoView?(options: { block: "nearest" }): void } | null } }).document?.getElementById(optionId(activeAt));
    option?.scrollIntoView?.({ block: "nearest" });
  });

  /** The arrows, Enter and Escape on an open list (ARIA APG combobox); true when the key was the list's. */
  const listKey = (event: KeyboardEvent<HTMLInputElement>): boolean => {
    if (suggestions === undefined) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const all = matching(suggestions, text, tokens);
      if (all.length === 0) return false;
      event.preventDefault();
      if (!open) {
        setDismissed(false);
        setActive(event.key === "ArrowDown" ? 0 : all.length - 1);
      } else if (event.key === "ArrowDown") setActive(activeAt + 1 >= all.length ? 0 : activeAt + 1);
      else setActive(activeAt <= 0 ? all.length - 1 : activeAt - 1);
      return true;
    }
    if (!open) return false;
    if (event.key === "Escape") {
      // The list closes and nothing around the field hears it: a side panel stays open.
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      setActive(-1);
      return true;
    }
    const picked = listed[activeAt];
    if (event.key === "Enter" && picked !== undefined) {
      event.preventDefault();
      commit(undefined, picked);
      return true;
    }
    return false;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Enter during an IME composition picks a candidate; it commits nothing. WebKit
    // sends the confirming Enter after `compositionend`, marked only by keyCode 229.
    const native = event.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number };
    if (event.key === "Enter" && (native.isComposing === true || native.keyCode === 229)) return;
    if (listKey(event)) return;
    if ((event.key === "Enter" || event.key === ",") && pending()) {
      event.preventDefault();
      commit(undefined);
    }
  };

  return (
    <div data-cf="token-input">
      <TextInput
        id={id}
        ref={input}
        labelText={labelText}
        value={text}
        {...(helperText === undefined ? {} : { helperText })}
        {...(placeholder === undefined ? {} : { placeholder })}
        invalid={invalid !== undefined}
        {...(invalid === undefined ? {} : { invalidText: invalid })}
        {...(suggestions === undefined
          ? {}
          : {
              role: "combobox",
              autoComplete: "off",
              "aria-autocomplete": "list" as const,
              "aria-expanded": open,
              "aria-controls": listId,
              ...(activeAt < 0 ? {} : { "aria-activedescendant": optionId(activeAt) }),
            })}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          setText((event.target as unknown as { value: string }).value);
          setInvalid(undefined);
          setActive(-1);
          setDismissed(false);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          setDismissed(true);
          if (pending()) commit(undefined);
        }}
      />
      {suggestions === undefined || fieldWrapper === null
        ? null
        : createPortal(
            <div className={open ? "as-ds-token-input__suggestions cds--list-box--expanded" : "as-ds-token-input__suggestions"}>
              {/* A press on the list keeps focus in the field, so leaving it never commits the half-typed text. */}
              <ul id={listId} role="listbox" aria-label={labelText} className="cds--list-box__menu" onMouseDown={(event) => event.preventDefault()}>
                {open
                  ? listed.map((value, at) => (
                      <li
                        key={value}
                        id={optionId(at)}
                        role="option"
                        aria-selected={at === activeAt}
                        className={at === activeAt ? "cds--list-box__menu-item cds--list-box__menu-item--highlighted" : "cds--list-box__menu-item"}
                        onClick={() => commit(undefined, value)}
                      >
                        <div className="cds--list-box__menu-item__option">{value}</div>
                      </li>
                    ))
                  : null}
              </ul>
            </div>,
            fieldWrapper,
          )}
      {tokens.length === 0 ? null : (
        <div data-cf="token-input-tokens" ref={tagList}>
          {tokens.map((token, at) => (
            <DismissibleTag
              key={token}
              text={token}
              title={`${removeLabel} ${token}`}
              dismissTooltipLabel={`${removeLabel} ${token}`}
              onClose={() => remove(token, at)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
