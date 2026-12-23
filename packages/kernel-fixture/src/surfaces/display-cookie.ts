/**
 * A display's one sealed cookie (`IDN-09` 9a): AES-256-GCM over the app's
 * key, `HttpOnly`, `SameSite=Strict` and `Secure`. The app backend reads and
 * writes only the sealed string; the display entry's `SessionPort` is the seam
 * over it. A person's browser session is the web sign-in kit's (`IDN-09` 9b).
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Context } from "hono";
import type { SessionPort } from "@yourfriendaaron/capability";

const VERSION = "v1";

/** A random key, under test when the stack gives none. */
export function sessionKey(): Buffer {
  return randomBytes(32);
}

export interface Sealer {
  seal(value: string): string;
  open(value: string | undefined): string | undefined;
}

export function createSealer(key: Buffer): Sealer {
  if (key.length !== 32) throw new Error("the fixture session key must be 32 bytes");
  return {
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
    },
    open(value) {
      if (value === undefined || value === "") return undefined;
      const [version, iv, tag, ciphertext] = value.split(".");
      if (version !== VERSION || iv === undefined || tag === undefined || ciphertext === undefined) return undefined;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a tampered or undecryptable cookie is no session; the sentinel is the fallback
      } catch {
        return undefined;
      }
    },
  };
}

/** One cookie's value, or `undefined` when the browser sent none. */
export function readCookie(c: Context, name: string): string | undefined {
  const header = c.req.header("cookie");
  if (header === undefined) return undefined;
  for (const pair of header.split(";")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    if (pair.slice(0, at).trim() !== name) continue;
    return pair.slice(at + 1).trim();
  }
  return undefined;
}

function cookieLine(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(maxAge)}`;
}

/** A cookie's plaintext, opened from the value the browser sent. */
function readSealedCookie(c: Context, name: string, sealer: Sealer): string | undefined {
  return sealer.open(readCookie(c, name));
}

/** Writes a sealed value for later in the same response. */
function setSealedCookie(c: Context, name: string, value: string, sealer: Sealer, maxAgeSeconds = 30 * 24 * 60 * 60): void {
  c.header("Set-Cookie", cookieLine(name, sealer.seal(value), maxAgeSeconds), { append: true });
}

/** Clears the cookie the browser sent, so the app holds no ended session. */
function clearCookie(c: Context, name: string): void {
  c.header("Set-Cookie", `${name}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`, { append: true });
}

export interface CookieSession {
  /** The port the display entry reads and writes. */
  port: SessionPort;
  /** Writes the pending value, or clears the cookie, once the entry has answered. */
  commit(): void;
}

/**
 * One request's view of the sealed display cookie. The entry writes plaintext
 * into the port; `commit` seals it into the response, so a rotated refresh
 * token reaches the browser and nothing else does.
 */
export function displayCookieSession(c: Context, name: string, sealer: Sealer): CookieSession {
  let pending: string | null | undefined;
  const port: SessionPort = {
    get() {
      if (pending !== undefined) return pending === null ? undefined : pending;
      return readSealedCookie(c, name, sealer);
    },
    set(value) {
      pending = value;
    },
    clear() {
      pending = null;
    },
  };
  return {
    port,
    commit() {
      if (pending === undefined) return;
      if (pending === null) clearCookie(c, name);
      else setSealedCookie(c, name, pending, sealer);
    },
  };
}
