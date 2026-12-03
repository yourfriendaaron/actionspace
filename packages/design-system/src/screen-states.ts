/**
 * The screen-state names, React-free, so `error-codes.ts` maps codes onto
 * them without importing the component that renders them.
 */

/** `DSN-09`'s six and `DSN-15`'s conflict, exported so a boundary never spells a state by hand. */
export const SCREEN_STATES = [
  "loading",
  "empty",
  "denied",
  "error",
  "frozen",
  "overLimit",
  "conflict",
] as const;

export type ScreenStateKind = (typeof SCREEN_STATES)[number];
