/**
 * The viewer's theme choice: every surface renders in a light or a dark theme,
 * the pair `themePair` takes from the configuration, and the viewer picks
 * which with the header's Theme control (`AppHeader`).
 *
 * - The choices are Match device (`system`), Light and Dark. Match device is
 *   the default: the dark theme while the device prefers a dark colour scheme
 *   (`prefers-color-scheme`), the light one otherwise, following the device
 *   when it changes.
 * - Light or Dark persists per browser under `THEME_CHOICE_STORAGE_KEY` in
 *   `localStorage`, one key every app on the origin shares; Match device is
 *   the key's absence. Another tab's choice applies here as it is made. A
 *   storage that throws (a private window, blocked site data) or holds
 *   anything else reads as Match device, and a write that throws keeps the
 *   choice for this page only.
 * - `ThemeChoiceProvider` renders its children in the resolved theme
 *   (`DesignSystemProvider`) and puts Carbon's class for it on `<body>` too,
 *   so content Carbon portals out of the tree (a modal, a menu) matches.
 *   `mountApp` wraps every app in it.
 * - A choice made with the control cross-fades the page into the new theme:
 *   it applies inside `document.startViewTransition`, with `<html>` carrying
 *   `THEME_FADE_CLASS` until the transition finishes, which `styles.scss`
 *   times at Carbon's `$duration-moderate-01`. Under
 *   `prefers-reduced-motion: reduce`, or in a browser without the API, it
 *   applies at once. A device or another tab's change applies at once.
 *
 * A server-rendered page that React never hydrates holds the choice its own
 * way and hands it to `AppHeader`'s `themeForm` (the kernel's pages).
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";
import { designSystemConfig } from "./config.js";
import { refuseEscapeHatches } from "./refusals.js";
import { DesignSystemProvider } from "./theme.js";
import { CARBON_THEMES, themePair } from "./theme-config.js";
import type { CarbonTheme, DesignSystemConfig } from "./theme-config.js";

/** The choices, in the order the header offers them. */
export const THEME_CHOICES = ["system", "light", "dark"] as const;

export type ThemeChoice = (typeof THEME_CHOICES)[number];

/** The words each choice shows. */
export const THEME_CHOICE_LABELS: Readonly<Record<ThemeChoice, string>> = {
  system: "Match device",
  light: "Light",
  dark: "Dark",
};

/** The `localStorage` key that holds a Light or Dark choice, shared by every app on the origin. */
export const THEME_CHOICE_STORAGE_KEY = "actionspace.theme";

/** The device's dark colour scheme, as `matchMedia` reads it. */
export const PREFERS_DARK_QUERY = "(prefers-color-scheme: dark)";

/** The device's request for no motion, as `matchMedia` reads it. */
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** The class `<html>` carries while a theme change cross-fades; `styles.scss` times the root's cross-fade by it. */
export const THEME_FADE_CLASS = "as-ds-theme-fade";

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === "string" && (THEME_CHOICES as readonly string[]).includes(value);
}

/** The theme a choice renders in: Match device takes the dark theme while the device prefers dark. */
export function resolveThemeChoice(choice: ThemeChoice, deviceDark: boolean, pair: { light: CarbonTheme; dark: CarbonTheme }): CarbonTheme {
  if (choice === "light") return pair.light;
  if (choice === "dark") return pair.dark;
  return deviceDark ? pair.dark : pair.light;
}

/** What the header's control reads and calls. */
export interface ThemeChoiceState {
  choice: ThemeChoice;
  choose(choice: ThemeChoice): void;
}

const ThemeChoiceContext = createContext<ThemeChoiceState | null>(null);

/** The choice the nearest `ThemeChoiceProvider` holds; `null` outside one. */
export function useThemeChoice(): ThemeChoiceState | null {
  return useContext(ThemeChoiceContext);
}

/** The members of `localStorage` the choice reads and writes. */
interface ChoiceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The members of `window` the choice reads; each may be missing (a test's DOM, the server). */
interface ChoiceWindow {
  readonly localStorage?: ChoiceStorage;
  matchMedia?: (query: string) => {
    readonly matches: boolean;
    addEventListener(type: "change", listener: () => void): void;
    removeEventListener(type: "change", listener: () => void): void;
  };
  addEventListener(type: "storage", listener: (event: { key: string | null }) => void): void;
  removeEventListener(type: "storage", listener: (event: { key: string | null }) => void): void;
  readonly document?: {
    readonly body: { readonly classList: ClassList } | null;
    readonly documentElement?: { readonly classList: ClassList };
    startViewTransition?: (update: () => void) => { readonly finished: Promise<unknown> };
  };
}

interface ClassList {
  add(name: string): void;
  remove(...names: string[]): void;
}

/** The theme fades started and not yet finished; a skipped first one leaves the root marked for the next. */
let fadesRunning = 0;

/**
 * Runs `apply` inside a view transition, `<html>` marked with
 * `THEME_FADE_CLASS` until the last fade running finishes; at once under
 * reduced motion, without the API, or when the browser refuses it. `apply` flushes its render, so the new snapshot holds the
 * new theme.
 */
function crossFade(apply: () => void): void {
  const window = choiceWindow();
  const document = window?.document;
  const root = document?.documentElement;
  const reduced = typeof window?.matchMedia === "function" && window.matchMedia(REDUCED_MOTION_QUERY).matches;
  if (document === undefined || typeof document.startViewTransition !== "function" || root === undefined || reduced) {
    apply();
    return;
  }
  root.classList.add(THEME_FADE_CLASS);
  fadesRunning += 1;
  // Each fade unmarks once; the class goes with the last one still running.
  let unmarked = false;
  const unmark = (): void => {
    if (unmarked) return;
    unmarked = true;
    fadesRunning -= 1;
    if (fadesRunning === 0) root.classList.remove(THEME_FADE_CLASS);
  };
  let finished: Promise<unknown>;
  try {
    finished = document.startViewTransition(apply).finished;
  } catch {
    // The browser refused the transition: the choice still applies, unfaded.
    unmark();
    apply();
    return;
  }
  finished.then(unmark, unmark);
}

function choiceWindow(): ChoiceWindow | undefined {
  return (globalThis as { window?: ChoiceWindow }).window;
}

/** The stored choice; Match device when nothing usable is stored or the storage throws. */
export function readStoredThemeChoice(): ThemeChoice {
  try {
    const stored = choiceWindow()?.localStorage?.getItem(THEME_CHOICE_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

/**
 * Store a choice, Match device as no key. `false` when the storage threw: the
 * choice still applies to this page, and is only not remembered.
 */
export function storeThemeChoice(choice: ThemeChoice): boolean {
  try {
    const storage = choiceWindow()?.localStorage;
    if (choice === "system") storage?.removeItem(THEME_CHOICE_STORAGE_KEY);
    else storage?.setItem(THEME_CHOICE_STORAGE_KEY, choice);
    return true;
  } catch {
    return false;
  }
}

function deviceQuery() {
  const window = choiceWindow();
  return typeof window?.matchMedia === "function" ? window.matchMedia(PREFERS_DARK_QUERY) : undefined;
}

function subscribeDevice(onChange: () => void): () => void {
  const list = deviceQuery();
  if (list === undefined) return () => undefined;
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
}

const deviceDarkSnapshot = (): boolean => deviceQuery()?.matches ?? false;
const serverDeviceSnapshot = (): boolean => false;

/** Whether the device prefers a dark colour scheme, following it as it changes; light on the server. */
export function useDevicePrefersDark(): boolean {
  return useSyncExternalStore(subscribeDevice, deviceDarkSnapshot, serverDeviceSnapshot);
}

/** Carbon's class for every theme, so the body carries only the current one. */
const THEME_CLASSES = CARBON_THEMES.map((theme) => `cds--${theme}`);

export interface ThemeChoiceProviderProps {
  /** Defaults to the worked configuration in `config.ts`; its light and dark pair is `themePair`'s. */
  config?: DesignSystemConfig;
  children: ReactNode;
}

/** Holds the viewer's choice and renders its children, and `<body>`, in the theme it resolves to. */
export function ThemeChoiceProvider(props: ThemeChoiceProviderProps): ReactNode {
  refuseEscapeHatches("ThemeChoiceProvider", props);
  const { config = designSystemConfig, children } = props;
  const [choice, setChoice] = useState<ThemeChoice>(readStoredThemeChoice);
  const deviceDark = useDevicePrefersDark();
  const pair = themePair(config);
  const theme = resolveThemeChoice(choice, deviceDark, pair);

  useEffect(() => {
    const window = choiceWindow();
    if (window === undefined) return undefined;
    const follow = (event: { key: string | null }): void => {
      if (event.key === THEME_CHOICE_STORAGE_KEY || event.key === null) setChoice(readStoredThemeChoice());
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, []);

  useEffect(() => {
    const body = choiceWindow()?.document?.body;
    if (body === undefined || body === null) return undefined;
    body.classList.remove(...THEME_CLASSES);
    body.classList.add(`cds--${theme}`);
    return () => body.classList.remove(`cds--${theme}`);
  }, [theme]);

  const choose = useCallback((next: ThemeChoice): void => {
    storeThemeChoice(next);
    crossFade(() => {
      flushSync(() => setChoice(next));
    });
  }, []);
  const state = useMemo(() => ({ choice, choose }), [choice, choose]);

  return (
    <ThemeChoiceContext.Provider value={state}>
      <DesignSystemProvider config={config} theme={theme}>
        {children}
      </DesignSystemProvider>
    </ThemeChoiceContext.Provider>
  );
}
