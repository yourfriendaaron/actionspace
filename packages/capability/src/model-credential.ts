// SECURITY: carries a live model provider credential between the host's secret store and an app's model calls; a value that leaks into a log, a response or an audit row is a stolen key, `contracts/security.md` `SEC-05`.
/**
 * A model provider credential an administrator rotates without a redeploy
 * (`guides/kernel-runsheet.md` "Optional areas", the model credential area).
 *
 * The value lives only in the host's secret store. The kernel writes a new
 * value through `SecretStoreWriter` and records that it did, never the value;
 * an app reads it through `SecretStoreReader` behind `createModelCredentialReader`,
 * which re-reads the store when its cached value is older than the TTL and at
 * once after the provider refuses the value (`withModelCredential`). So a
 * running app takes a rotated value without a restart, on a host that binds
 * secrets only when a revision starts.
 *
 * The core names no vendor: each adopter writes the two ports for its host's
 * secret store, the writer narrowed to the credential names it lists.
 * `createMemorySecretStore` backs the tests and a local stack.
 *
 * Each fresh read can be reported to the kernel
 * (`createKernelModelCredentialReport`), so the kernel's page shows when each
 * app last read the credential and whether that read was the current value.
 */

import { KernelUnreachable } from "./agent-ports.js";
import { DEFAULT_KERNEL_FETCH_TIMEOUT_MS, unreachableStatus } from "./audit-client.js";
import { OutboundCallFailed, fetchWithDeadline } from "./fetch-with-deadline.js";
import type { Logger } from "./ports.js";

/** One credential the kernel may rotate: its name in the store, its words on the page, and where its keys are made. */
export interface ModelCredentialEntry {
  /** The secret's name in the host's store. Lower case, digits, `.`, `_` and `-`, at most 64 characters. */
  readonly name: string;
  /** What the page calls it, such as "Model provider key". */
  readonly label: string;
  /** The vendor console page where a key is created and the old one retired; the page links to it. */
  readonly consoleUrl?: string;
}

/** A value read from the store, with the store's version of it when the store keeps one. */
export interface ModelCredentialValue {
  readonly value: string;
  readonly version?: string;
}

/**
 * The host's secret store as the kernel writes it. Its own credential reaches
 * only the names in `credentials`, and it never returns a value.
 */
export interface SecretStoreWriter {
  /**
   * At most 64 entries. The kernel's model credential area refuses a longer
   * list when it is declared, before any request: its listing answers every
   * entry, and one past the bound could be rotated but never shown. The list
   * is fixed for the store's lifetime: the bound is checked once, there.
   */
  readonly credentials: readonly ModelCredentialEntry[];
  /** Replace the named secret's value; the store's new version when it keeps one. */
  write(name: string, value: string): Promise<{ version?: string }>;
}

/** The host's secret store as an app reads it, at run time rather than at start. */
export interface SecretStoreReader {
  read(name: string): Promise<ModelCredentialValue>;
}

/** What a fresh read reports: the credential and the version read, never the value. */
export interface ModelCredentialRead {
  readonly name: string;
  readonly version?: string;
}

export interface ModelCredentialReader {
  /** The cached value while it is younger than the TTL; otherwise the store's, read now. */
  get(): Promise<string>;
  /** The store's value read now, whatever the cache holds and whatever `get()` is reading: the provider refused the cached one. Concurrent refreshes share one read. */
  refresh(): Promise<string>;
}

/** Five minutes: a rotation reaches every running app within it, and the store sees one read per process per window. */
export const DEFAULT_MODEL_CREDENTIAL_TTL_MS = 5 * 60 * 1000;

export interface ModelCredentialReaderOptions {
  name: string;
  store: SecretStoreReader;
  /** How long a read value is used before the store is read again. Default `DEFAULT_MODEL_CREDENTIAL_TTL_MS`. */
  ttlMs?: number;
  /** Milliseconds since the epoch; `Date.now` when absent. */
  now?: () => number;
  /**
   * Called after each read from the store that a later `refresh()` did not
   * overtake, never with the value. A fresh
   * `get()` or `refresh()` resolves once the report settles, so a host frozen
   * when its handler returns loses none (`ARCH-21a`); the wait is bounded by
   * `DEFAULT_KERNEL_FETCH_TIMEOUT_MS` (`ARCH-21b`). A report that fails or
   * outlasts the bound never fails the model call, and its rejection is
   * dropped here. `createKernelModelCredentialReport` writes one
   * `outbound_call_failed` line for each of its own failures, so wire a logger
   * to it; an `onRead` of your own logs its own.
   */
  onRead?: (read: ModelCredentialRead) => Promise<unknown>;
}

export function createModelCredentialReader(options: ModelCredentialReaderOptions): ModelCredentialReader {
  const ttlMs = options.ttlMs ?? DEFAULT_MODEL_CREDENTIAL_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { value: string; readAt: number } | undefined;
  /** The newest store read, while its answer is outstanding. */
  let reading: { readonly refresh: boolean; readonly answer: Promise<string> } | undefined;
  /** Counts the reads started: only the newest one's answer is kept. */
  let started = 0;

  function load(refresh: boolean): Promise<string> {
    // Concurrent callers share one store read, but a refresh joins only another
    // refresh: a read begun before it may answer the value the provider refused.
    if (reading !== undefined && (reading.refresh || !refresh)) return reading.answer;
    started += 1;
    const turn = started;
    const answered = (): void => {
      if (turn === started) reading = undefined;
    };
    const answer = (async () => {
      let read: ModelCredentialValue;
      try {
        // The inner function turns a store's synchronous throw into a rejection, so this read is on record before it fails.
        read = await (async () => options.store.read(options.name))();
      } catch (error) {
        answered();
        throw error;
      }
      // A refresh overtook this read: its answer serves its own callers, and is neither cached nor reported as the value this app holds.
      if (turn !== started) return read.value;
      answered();
      cached = { value: read.value, readAt: now() };
      await report({ name: options.name, ...(read.version === undefined ? {} : { version: read.version }) });
      return read.value;
    })();
    reading = { refresh, answer };
    return answer;
  }

  /** Settles when the report does or at the bound, whichever is first, and never rejects. */
  async function report(read: ModelCredentialRead): Promise<void> {
    if (options.onRead === undefined) return;
    const onRead = options.onRead;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DEFAULT_KERNEL_FETCH_TIMEOUT_MS);
    });
    // A report never fails the model call: the rejection is dropped here. The kernel report client logs its own failures; another `onRead` logs its own.
    const sent = Promise.resolve()
      .then(() => onRead(read))
      .then(
        () => undefined,
        () => undefined,
      );
    try {
      await Promise.race([sent, bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async get() {
      if (cached !== undefined && now() - cached.readAt < ttlMs) return cached.value;
      return load(false);
    },
    async refresh() {
      cached = undefined;
      return load(true);
    },
  };
}

/**
 * Runs one model call with the credential. When `unauthorized` says the
 * provider refused the value, the store is read again and, when it now holds
 * a different value, the call runs once more with it: a rotation reaches the
 * next call at once instead of after the TTL. The same value again is the
 * provider's refusal, rethrown.
 */
export async function withModelCredential<T>(
  reader: ModelCredentialReader,
  call: (value: string) => Promise<T>,
  unauthorized: (error: unknown) => boolean,
): Promise<T> {
  const value = await reader.get();
  try {
    return await call(value);
  } catch (error) {
    if (!unauthorized(error)) throw error;
    const fresh = await reader.refresh();
    if (fresh === value) throw error;
    return call(fresh);
  }
}

/** The named secret is not one this store holds or may write. */
export class SecretNotHeld extends Error {
  constructor(readonly secretName: string) {
    super(`The secret store holds no secret named ${secretName}.`);
    this.name = "SecretNotHeld";
  }
}

/**
 * A secret store in memory, both ports at once: the kernel's writer and an
 * app's reader over the same values, so a test rotates and reads back with
 * no host. Each write moves the version on by one. A name outside
 * `credentials` is refused, as the narrowed host credential refuses it.
 */
export function createMemorySecretStore(
  credentials: readonly ModelCredentialEntry[],
  initial: Readonly<Record<string, string>> = {},
): SecretStoreWriter & SecretStoreReader {
  const names = new Set(credentials.map((entry) => entry.name));
  const values = new Map<string, { value: string; version: number }>();
  for (const [name, value] of Object.entries(initial)) {
    if (!names.has(name)) throw new SecretNotHeld(name);
    values.set(name, { value, version: 1 });
  }
  return {
    credentials,
    async write(name, value) {
      if (!names.has(name)) throw new SecretNotHeld(name);
      const version = (values.get(name)?.version ?? 0) + 1;
      values.set(name, { value, version });
      return { version: String(version) };
    },
    async read(name) {
      const held = values.get(name);
      if (held === undefined) throw new SecretNotHeld(name);
      return { value: held.value, version: String(held.version) };
    },
  };
}

/** The kernel's path for an app's read report, below its base URL. */
export const KERNEL_MODEL_CREDENTIAL_READ_PATH = "/v1/model-credentials/reads";

export interface KernelModelCredentialReportConfig {
  /** The kernel's report route: its base URL and `KERNEL_MODEL_CREDENTIAL_READ_PATH`. */
  endpoint: string;
  /** Called per report because the token is short-lived (`JWT-05`); the app's service token, which holds `kernel:model_credential.report`. */
  serviceToken: () => Promise<string>;
  /** The call's budget in milliseconds, its retry included. Default 10 s; the reader waits on a report no longer than that. */
  timeoutMs?: number;
  /**
   * Writes `outbound_call_failed` per failed attempt and for a token mint that
   * threw (`reason: "token"`), target `kernel_model_credential` (`ARCH-21b`);
   * identifiers only, never the token, a header or a body (`SEC-05`).
   */
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

/** The kernel refused the report itself: an unbound service, a name it does not list. */
export class ModelCredentialReportRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`The kernel refused the credential read report: status ${String(status)}, code ${code}.`);
    this.name = "ModelCredentialReportRefused";
  }
}

/**
 * An app's read reports to the kernel, for `createModelCredentialReader`'s
 * `onRead`: a `POST` of the name and version under the app's service token.
 * The kernel takes the app from the token's service binding. It throws
 * `KernelUnreachable` when the kernel cannot be reached or answers `429` or
 * `5xx`, and `ModelCredentialReportRefused` on a refusal. Every failure writes
 * one `outbound_call_failed` line to `logger`: the fetch's own per failed
 * attempt (network, `429`, `5xx`), one for a token mint that threw, and one for
 * a `4xx` refusal. So a caller that drops the rejection, as the reader does,
 * still leaves a line.
 */
export function createKernelModelCredentialReport(
  config: KernelModelCredentialReportConfig,
): (read: ModelCredentialRead) => Promise<void> {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  return async (read) => {
    let token: string;
    try {
      token = await config.serviceToken();
    } catch (cause) {
      // `SEC-05`: the cause (its message may hold a token) is never written; the fixed reason alone.
      config.logger.internal("outbound_call_failed", {
        method: "POST",
        target: "kernel_model_credential",
        reason: "token",
      });
      throw new KernelUnreachable("model_credential", cause);
    }
    let response: Response;
    try {
      response = await fetchWithDeadline(config.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: read.name, ...(read.version === undefined ? {} : { version: read.version }) }),
        deadlineMs: timeoutMs,
        // The kernel keeps the latest read per app and name, so a repeat records the same thing.
        retry: { methods: "all" },
        target: "kernel_model_credential",
        fetch: doFetch,
        logger: config.logger,
      });
    } catch (error) {
      if (error instanceof OutboundCallFailed) throw new KernelUnreachable("model_credential", error);
      throw error;
    }
    if (unreachableStatus(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new KernelUnreachable("model_credential");
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      // `SEC-05`: the code only, never the detail.
      const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
      // Bounded: a peer's code is never an unbounded log field.
      const refused = typeof code === "string" ? code.slice(0, 64) : "unknown";
      // `SEC-05`: the status and the code alone, never the detail or the body. One line: the fetch logged none for a `4xx` it does not retry.
      config.logger.internal("outbound_call_failed", {
        method: "POST",
        target: "kernel_model_credential",
        reason: "refused",
        status: response.status,
        error_code: refused,
      });
      throw new ModelCredentialReportRefused(response.status, refused);
    }
  };
}
