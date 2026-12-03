/**
 * The deadline a UI read carries where none is given (`DSN-20`): a read or a
 * save that hangs fails rather than spinning. A leaf module, so the live
 * client and `pollWhenVisible` share it without importing each other.
 */
export const DEFAULT_READ_TIMEOUT_MS = 15_000;
