/**
 * The REST surface, mounted by walking the registry (`CAP-13`); no
 * business rule or authorization decision lives here. Hono idioms only
 * (`no-foreign-framework-idiom`). A deprecated capability answers with a
 * successor `Link` (`CAP-24`); no `Deprecation`/`Sunset`, which need a date the
 * descriptor lacks. `authenticate` here and in the pipeline are independent (`SEC-10`).
 */

import type { Context, Hono } from "hono";
import type { CapabilityFields } from "../descriptor.js";
import { defaultSuccessStatus } from "../descriptor.js";
import type { AuthzContext } from "../context.js";
import type { Invoke } from "../pipeline.js";
import type { Registry } from "../registry.js";
import { erasedPathTemplate } from "../registry.js";
import { ClientOutdated, DomainError } from "../errors.js";
import type { Logger } from "../ports.js";
import type { FileIntake } from "../file-intake.js";
import { UPLOAD_PATH_PREFIX, UPLOAD_ROUTE, declaresFileIntake } from "../file-intake.js";
import { coerceScalars } from "./coerce.js";
import { acceptCorrelationId } from "./correlation.js";
import {
  CACHE_CONTROL,
  CORRELATION_HEADER,
  assignedCorrelationId,
  RETRY_AFTER_HEADER,
  failureAnswer,
  readBoundedText,
} from "./edge.js";
import { securityHeaders } from "./security-headers.js";

/** `SEC-17`; nothing renders a capability response as a document. */
const SECURITY_HEADERS = securityHeaders("json");

/** `API-20`. The running build stamp (`AUD-06c`) on every response. */
export const BUILD_HEADER = "Actionspace-Build";
/** `API-20`. The app's compatibility level (`CAP-14`) on every response. */
export const COMPAT_HEADER = "Actionspace-Compat";
/** `API-20`. The build stamp the bundle sends on every request. */
export const CLIENT_BUILD_HEADER = "Actionspace-Client-Build";
/** `API-20`. The compatibility level the bundle sends on every request. */
export const CLIENT_COMPAT_HEADER = "Actionspace-Client-Compat";

export interface RestDeps {
  registry: Registry;
  invoke: Invoke;
  /** Verify (`JWT-06`) or throw `InvalidToken`; pass `correlation_id` on to `verify`. */
  authenticate: (c: Context, request: { correlation_id: string }) => Promise<AuthzContext>;
  typeBaseUri: string;
  newCorrelationId: () => string;
  newRequestId: () => string;
  /** Every 5xx and 401 is logged (`OBS-05`). */
  logger: Logger;
  /** The direct peer's address, where the server exposes one; the `node-server` bridge passes none, so behind a proxy name `trustedProxyHops`. */
  clientAddress?: (c: Context) => string | undefined;
  /** Proxies appending to `X-Forwarded-For`; zero ignores the header, which any caller can write. */
  trustedProxyHops?: number;
  /** Larger is `413` (`API-08`); match a lower platform cap (`guides/platform-adapters.md`). */
  maxBodyBytes?: number;
  /**
   * `API-20`: the running build stamp (`AUD-06c`). Required: every response
   * names it and the app's compatibility level (`CAP-14`), refusals included.
   * The level is `registry.compatLevel`; `compat` is accepted only to be
   * checked against it, so the header and the snapshot cannot disagree.
   */
  build: { stamp: string; compat?: number };
  /**
   * `SEC-25`, `SEC-29`, `MCP-33`: the app's file intake. Required where the
   * registry declares an upload ticket issuer, and then `PUT /v1/uploads/<ticket>`
   * is served; absent otherwise, and no such route exists.
   */
  fileIntake?: FileIntake;
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** `/v1/firms/{firmId}` to `/v1/firms/:firmId`. */
export function toHonoPath(path: string): string {
  return path.replace(/\{([A-Za-z0-9_]+)\}/g, ":$1");
}

/**
 * A request's correlation id (`API-09`): the client's well-formed
 * `x-correlation-id`, else the one the web session's middleware logged
 * under, else `mint()`. An app's own route that answers beside `mountRest`
 * reads it here, so its answer joins the kit's line as REST's does.
 */
export function requestCorrelationId(c: Context, mint: () => string): string {
  return acceptCorrelationId(c.req.header(CORRELATION_HEADER)) ?? assignedCorrelationId(c.req.raw) ?? mint();
}

const correlationId = requestCorrelationId;

/** `hops` entries from the right of `X-Forwarded-For`; anything further left is caller-written. */
export function clientIp(
  forwardedFor: string | undefined,
  peer: string | undefined,
  hops: number,
): string | undefined {
  if (hops <= 0 || forwardedFor === undefined) return peer;
  const entries = forwardedFor.split(",").map((entry) => entry.trim());
  const client = entries[entries.length - hops];
  return client === undefined || client === "" ? peer : client;
}

/** `MCP-16c`: the boot check and per-request HTTPS evidence behind a TLS-terminating ingress. */
export { TlsConfigRefused, ingressTerminatedTls } from "./ingress-tls.js";
export type { TlsIngress, TlsTermination } from "./ingress-tls.js";

export interface RequestParts {
  body: Record<string, unknown>;
  query: Record<string, string>;
  path: Record<string, string>;
}

/**
 * Path over query over body (`API-19`), so a body field cannot retarget the
 * URL's resource. Resolved, not refused: clients echo the URL's id in the body.
 */
export function restInput(
  cap: CapabilityFields,
  parts: RequestParts,
): Record<string, unknown> {
  return {
    ...parts.body,
    ...coerceScalars(cap.input, parts.query),
    ...coerceScalars(cap.input, parts.path),
  };
}

/** `API-08`, `OBS-05`. A failed `GET` is declared uncacheable as a successful one is (`API-18`). */
export function problemResponse(
  c: Context,
  err: unknown,
  correlation_id: string,
  typeBaseUri: string,
  logger: Logger,
  extra: Record<string, string> = {},
): Response {
  const answer = failureAnswer(logger, { surface: "rest", err, correlation_id, typeBaseUri });
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    ...extra,
    "content-type": "application/problem+json",
    [CORRELATION_HEADER]: correlation_id,
  };
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD") headers["cache-control"] = CACHE_CONTROL;
  // `API-17`.
  if (answer.retryAfter !== undefined) headers[RETRY_AFTER_HEADER] = String(answer.retryAfter);
  return c.body(JSON.stringify(answer.envelope), answer.status as 400, headers);
}

/** Fallbacks (unmatched route, `405` with `Allow`, unhandled throw) answer with the envelope too (`API-08`). */
export function mountRest(app: Hono, deps: RestDeps): void {
  const { registry, invoke, authenticate, typeBaseUri, logger } = deps;
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error("RestDeps.maxBodyBytes must be a positive integer.");
  }
  if (deps.build === undefined || typeof deps.build.stamp !== "string" || deps.build.stamp === "") {
    throw new Error("RestDeps.build is required: every response names the build (API-20).");
  }
  if (deps.build.compat !== undefined && (!Number.isSafeInteger(deps.build.compat) || deps.build.compat <= 0)) {
    throw new Error("RestDeps.build.compat must be a positive integer (CAP-14).");
  }
  if (deps.build.compat !== undefined && deps.build.compat !== registry.compatLevel) {
    throw new Error(
      `RestDeps.build.compat ${String(deps.build.compat)} disagrees with the registry's compat_level ${String(registry.compatLevel)} (CAP-14, API-20).`,
    );
  }
  // One read of the level at mount, so the response header and the 426
  // threshold cannot disagree (`API-20`, `ERR-14`).
  const compat = registry.compatLevel;
  const wire = buildHeaders({ stamp: deps.build.stamp, compat });
  // `ERR-14`: a caller below the level is answered 426 before routing,
  // authentication or the handler, on every route and both fallbacks.
  const outdatedAnswer = (
    c: Context,
    extra: Record<string, string> = wire,
  ): Response | undefined => {
    const outdated = outdatedClient(c, compat);
    if (outdated === undefined) return undefined;
    return problemResponse(c, outdated, correlationId(c, deps.newCorrelationId), typeBaseUri, logger, extra);
  };
  // Keyed on the erased template, so `{id}` and `{firmId}` share one `Allow`.
  const routes = new Map<string, { path: string; methods: Map<string, string> }>();

  if (declaresFileIntake(registry)) {
    mountUploadRoute(app, deps, wire, routes);
  } else if (deps.fileIntake !== undefined) {
    throw new Error("RestDeps.fileIntake is set and the registry declares no upload ticket issuer: declare one with defineFileIntake, or drop fileIntake.");
  }

  for (const cap of registry.offeredOn("rest")) {
    if (cap.rest === undefined) continue;
    const binding = cap.rest;
    // The upload route's prefix is the kit's own (`SEC-25`): a binding under
    // it lands on the same template as the anonymous upload route, which
    // shadows or is shadowed by it, so it is refused at mount.
    if (binding.path.startsWith(UPLOAD_PATH_PREFIX)) {
      throw new Error(
        `${cap.name}: rest ${binding.method} ${binding.path} is under ${UPLOAD_PATH_PREFIX}, the upload route's path; bind it outside that prefix (SEC-25).`,
      );
    }
    const successor = successorPath(registry, cap);
    const path = toHonoPath(binding.path);
    const erased = erasedPathTemplate(binding.path);
    // The registry refuses a route two bindings share (`CAP-13`).
    const route = routes.get(erased) ?? { path, methods: new Map<string, string>() };
    route.methods.set(binding.method, cap.name);
    routes.set(erased, route);

    app.on(binding.method, path, async (c) => {
      const correlation_id = correlationId(c, deps.newCorrelationId);
      const link = successor === undefined ? undefined : fillPath(successor, c.req.param());
      const extra: Record<string, string> =
        link === undefined
          ? { ...wire }
          : { ...wire, link: `<${link}>; rel="successor-version"` };
      const outdated = outdatedAnswer(c, extra);
      if (outdated !== undefined) return outdated;
      try {
        const ctx = await authenticate(c, { correlation_id });
        const input = await requestInput(c, cap, maxBodyBytes);
        const out = await invoke(cap, input, ctx, {
          correlation_id,
          request_id: deps.newRequestId(),
          surface: "rest",
          // Caller-written; the invocation record fits them to `AUD-06`'s bounds (`AUD-10`).
          ...ipOf(c, deps),
          ...header(c, "user-agent", "user_agent"),
          // `API-13`: carried only; pipeline step 4a dedupes.
          ...header(c, "idempotency-key", "idempotency_key"),
        });
        return successResponse(c, cap, out, correlation_id, extra, itemPathOf(registry, cap));
      } catch (err) {
        return problemResponse(c, err, correlation_id, typeBaseUri, logger, extra);
      }
    });
  }

  // After every route, so a match answers first. Hono serves HEAD from GET.
  for (const { path, methods: bound } of routes.values()) {
    const methods = new Set(bound.keys());
    const allowed = [...methods];
    if (methods.has("GET") && !methods.has("HEAD")) allowed.push("HEAD");
    const allow = allowed.join(", ");
    app.all(path, (c) => {
      const correlation_id = correlationId(c, deps.newCorrelationId);
      const outdated = outdatedAnswer(c);
      if (outdated !== undefined) return outdated;
      logger.internal("method_not_allowed", {
        surface: "rest",
        correlation_id,
        method: c.req.method,
        route: path,
      });
      return problemResponse(
        c,
        new DomainError({ code: "method_not_allowed", detail: `Allowed: ${allow}.` }),
        correlation_id,
        typeBaseUri,
        logger,
        { allow, ...wire },
      );
    });
  }

  // The method only: an unmatched path is caller-written text (`OBS-09`).
  app.notFound((c) => {
    const correlation_id = correlationId(c, deps.newCorrelationId);
    const outdated = outdatedAnswer(c);
    if (outdated !== undefined) return outdated;
    logger.internal("route_not_found", { surface: "rest", correlation_id, method: c.req.method });
    return problemResponse(
      c,
      new DomainError({ code: "not_found", detail: "No route matched." }),
      correlation_id,
      typeBaseUri,
      logger,
      wire,
    );
  });

  app.onError((err, c) => {
    const correlation_id = correlationId(c, deps.newCorrelationId);
    const outdated = outdatedAnswer(c);
    if (outdated !== undefined) return outdated;
    return problemResponse(c, err, correlation_id, typeBaseUri, logger, wire);
  });
}

/**
 * `SEC-25`, `SEC-29`, `MCP-33`. The upload route: anonymous, the ticket in
 * its path the only credential. The ticket is never logged, echoed or kept:
 * the route's log lines name the file reference, and its refusals name what
 * to do.
 */
function mountUploadRoute(
  app: Hono,
  deps: RestDeps,
  wire: Record<string, string>,
  routes: Map<string, { path: string; methods: Map<string, string> }>,
): void {
  const intake = deps.fileIntake;
  if (intake === undefined) {
    throw new Error("The registry declares an upload ticket issuer and RestDeps.fileIntake is absent: pass the app's createFileIntake() (SEC-29).");
  }
  for (const cap of deps.registry.all()) {
    if (cap.file_intake === undefined || cap.file_kind === undefined) continue;
    const name = cap.file_kind.name;
    if (!intake.kinds.some((kind) => kind.name === name)) {
      throw new Error(`${cap.name} issues upload tickets for file kind "${name}", which RestDeps.fileIntake does not take in (SEC-29).`);
    }
  }
  const extra = { ...wire, "cache-control": CACHE_CONTROL, "referrer-policy": "no-referrer" };
  routes.set(UPLOAD_ROUTE, { path: UPLOAD_ROUTE, methods: new Map([["PUT", "upload"]]) });
  app.put(UPLOAD_ROUTE, async (c) => {
    const correlation_id = correlationId(c, deps.newCorrelationId);
    try {
      const answer = await intake.receive({ ticket: c.req.param("ticket"), body: c.req.raw.body, correlation_id });
      if (!answer.ok) return problemResponse(c, answer.error, correlation_id, deps.typeBaseUri, deps.logger, extra);
      // A direct ticket (`MCP-33`): the client repeats the PUT and its body at the presigned URL.
      if ("redirect" in answer) {
        return c.body(null, 307, { ...SECURITY_HEADERS, ...extra, location: answer.redirect, "cache-control": "no-store", [CORRELATION_HEADER]: correlation_id });
      }
      return c.body(JSON.stringify(answer.body), 201, {
        ...SECURITY_HEADERS,
        ...extra,
        "content-type": "application/json",
        [CORRELATION_HEADER]: correlation_id,
      });
    } catch (err) {
      return problemResponse(c, err, correlation_id, deps.typeBaseUri, deps.logger, extra);
    }
  });
}

/** `API-20`. Both headers on every response, refusals included. */
function buildHeaders(build: { stamp: string; compat: number }): Record<string, string> {
  return { [BUILD_HEADER]: build.stamp, [COMPAT_HEADER]: String(build.compat) };
}

/**
 * `ERR-14`. A caller whose level is below the server's is refused before
 * authentication, so an outdated tab reloads even while signed out. A request
 * with no level, or one that is not a decimal integer, is served (`API-20`).
 */
function outdatedClient(c: Context, compat: number): ClientOutdated | undefined {
  const raw = c.req.header(CLIENT_COMPAT_HEADER)?.trim();
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return undefined;
  const level = Number(raw);
  if (!Number.isSafeInteger(level) || level >= compat) return undefined;
  return new ClientOutdated(compat);
}

/** `CAP-24`. */
function successorPath(registry: Registry, cap: CapabilityFields): string | undefined {
  if (cap.lifecycle !== "deprecated" || cap.replaced_by === undefined) return undefined;
  const next = registry.find("rest", cap.replaced_by);
  if (next?.rest === undefined) return undefined;
  return next.rest.path;
}

/** Nothing when the successor names a parameter this route does not carry. */
function fillPath(template: string, params: Record<string, string>): string | undefined {
  let missing = false;
  const filledPath = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) {
      missing = true;
      return "";
    }
    return encodeURIComponent(value);
  });
  return missing ? undefined : filledPath;
}

function ipOf(c: Context, deps: RestDeps): { ip?: string } {
  const ip = clientIp(c.req.header("x-forwarded-for"), deps.clientAddress?.(c), deps.trustedProxyHops ?? 0);
  return ip === undefined ? {} : { ip };
}

function header(c: Context, name: string, as: "user_agent" | "idempotency_key") {
  const value = c.req.header(name);
  return value === undefined ? {} : { [as]: value };
}

function successResponse(
  c: Context,
  cap: CapabilityFields,
  out: unknown,
  correlation_id: string,
  extra: Record<string, string>,
  itemPath: string | undefined,
): Response {
  const status = cap.rest?.success ?? defaultSuccessStatus(cap);
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    ...extra,
    "content-type": "application/json",
    [CORRELATION_HEADER]: correlation_id,
  };
  if (cap.rest?.method === "GET") headers["cache-control"] = CACHE_CONTROL;
  // `API-07`.
  if (status === 201) {
    const location = locationOf(cap, out, itemPath);
    if (location !== undefined) headers["location"] = location;
  }
  if (status === 204) {
    // A 204 keeps the baseline (`SEC-17`) and `cache-control` (`API-18`).
    const bodyless: Record<string, string> = { ...headers };
    delete bodyless["content-type"];
    return c.body(null, 204, bodyless);
  }
  return c.body(JSON.stringify(out), status as 200, headers);
}

/** The `GET` for one `resource_type` item: a path ending in its single parameter. */
function itemPathOf(registry: Registry, cap: CapabilityFields): string | undefined {
  const item = registry
    .offeredOn("rest")
    .find(
      (other) =>
        other.resource_type === cap.resource_type &&
        other.rest?.method === "GET" &&
        /\/\{[A-Za-z0-9_]+\}$/.test(other.rest.path) &&
        (other.rest.path.match(/\{/g) ?? []).length === 1,
    );
  return item?.rest?.path;
}

/** `API-07`'s best effort: the item route, else a parameterless posted-to path plus id. */
function locationOf(
  cap: CapabilityFields,
  out: unknown,
  itemPath: string | undefined,
): string | undefined {
  if (cap.rest === undefined || typeof out !== "object" || out === null) return undefined;
  const values = Object.values(out as Record<string, unknown>);
  if (values.length !== 1) return undefined;
  const only = values[0];
  if (typeof only !== "object" || only === null) return undefined;
  const id = (only as { id?: unknown }).id;
  if (typeof id !== "string") return undefined;
  if (itemPath !== undefined) {
    return itemPath.replace(/\{[A-Za-z0-9_]+\}$/, encodeURIComponent(id));
  }
  // Under `/v1/invoices/{id}/approval` an appended id would name nothing.
  if (cap.rest.path.includes("{")) return undefined;
  return `${cap.rest.path}/${encodeURIComponent(id)}`;
}

type ParsedBody =
  | { readonly kind: "none" }
  | { readonly kind: "json"; readonly value: unknown }
  | { readonly kind: "malformed"; readonly raw: string };

/**
 * Not `c.req.json()`, which throws alike for an absent body (no fields) and an
 * unparseable one (invalid input). `413` over size; `415` if not JSON (`API-08`).
 */
async function readBody(c: Context, maxBytes: number): Promise<ParsedBody> {
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "DELETE" || method === "HEAD") return { kind: "none" };
  const raw = await readBoundedText(c.req.raw, maxBytes);
  if (raw.trim() === "") return { kind: "none" };
  if (!isJsonMediaType(c.req.header("content-type"))) {
    throw new DomainError({
      code: "unsupported_media_type",
      detail: "A request body must be sent as application/json.",
    });
  }
  try {
    return { kind: "json", value: JSON.parse(raw) as unknown };
    // An unparseable body is the expected answer `malformed`, which step 4
    // refuses on the audited path; nothing operational failed (`OBS-06`).
  } catch {
    return { kind: "malformed", raw };
  }
}

function isJsonMediaType(header: string | undefined): boolean {
  const type = header?.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "application/json" || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(type);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-object body goes to step 4 as itself, never `{}`, so it is refused on the audited path. */
async function requestInput(
  c: Context,
  cap: CapabilityFields,
  maxBodyBytes: number,
): Promise<unknown> {
  const parsed = await readBody(c, maxBodyBytes);
  if (parsed.kind === "none") {
    return restInput(cap, { body: {}, query: c.req.query(), path: c.req.param() });
  }
  if (parsed.kind === "json" && isPlainObject(parsed.value)) {
    return restInput(cap, {
      body: parsed.value,
      query: c.req.query(),
      path: c.req.param(),
    });
  }
  return parsed.kind === "json" ? parsed.value : parsed.raw;
}
