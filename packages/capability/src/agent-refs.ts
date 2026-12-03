/**
 * Refs: short stand-ins for long external ids in the text an app's own agent
 * shows its model (`MCP-28`). A long provider id costs close to a hundred
 * output tokens each time the model restates it in a tool call. The model
 * reads a ref (a fixed prefix and ten base32 characters) in its place, and
 * the turn expands each ref back to its id in the model's tool input before
 * the call reaches the pipeline, so no capability, surface, log line or
 * stored row sees a ref.
 *
 * - A ref is a digest of its id, never a counter: the shortened text sits in
 *   the cached prompt prefix, and the same id must render the same bytes on
 *   every turn and in every instance.
 * - Only a ref this instance issued expands (`SEC-21a`: only an id the turn
 *   showed resolves). Any other string passes through, and the capability
 *   answers it as it would any id.
 * - A ref stays bound to the first id that issued it; a second id with the
 *   same digest is left whole.
 * - The id pattern is the adopter's (`ARCH-19`): `standaloneId` wraps a
 *   pattern body so an id inside a longer token or a link (after `=` or
 *   before `%`) is left whole, and a link the model quotes still opens.
 *
 * The digest is Web Crypto, so no Node runtime is assumed (`ARCH-21`), which
 * makes `shorten` async; `expand` is sync.
 */

import { sha256Hex } from "./canonical.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const REF_CHARS = 10;
const PREFIX = /^[A-Za-z][A-Za-z0-9]{0,15}_$/;
/** A character that continues an id-like token or a link's query. */
const TOKEN_CHAR = "[A-Za-z0-9+/_=%-]";

/**
 * A global pattern matching `body` only where it stands alone: not inside a
 * longer token, not after `=` and not before `%`. `body` is a regex source.
 */
export function standaloneId(body: string): RegExp {
  return new RegExp(`(?<!${TOKEN_CHAR})(?:${body})(?!${TOKEN_CHAR})`, "g");
}

/** The ref for one id: `prefix` and the first 50 bits of its SHA-256 in base32. */
export async function agentRef(id: string, prefix = "ref_"): Promise<string> {
  // 13 hex characters hold 52 bits; the first 50 make ten base32 characters.
  const bits = BigInt(`0x${(await sha256Hex(id)).slice(0, 13)}`) >> 2n;
  let out = "";
  for (let i = REF_CHARS - 1; i >= 0; i--) {
    out += BASE32[Number((bits >> BigInt(i * 5)) & 31n)];
  }
  return `${prefix}${out}`;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export interface AgentRefsOptions {
  /** The standalone id pattern; must be global. `standaloneId` builds one. */
  readonly pattern: RegExp;
  /** The ref prefix: a letter, up to 15 letters or digits, then `_`. Default `ref_`. */
  readonly prefix?: string;
}

/**
 * One turn's table of the ids it showed the model, by ref. A host constructs
 * one instance per turn and never reuses one across turns (`SEC-21a`): a ref
 * another turn issued resolves only on that turn's table, so a stale table
 * would expand ids this turn never showed the model.
 */
export class AgentRefs {
  private readonly ids = new Map<string, string>();
  private readonly pattern: RegExp;
  private readonly prefix: string;

  constructor(options: AgentRefsOptions) {
    if (!options.pattern.global) {
      throw new Error("AgentRefs: the id pattern must be global (flag g).");
    }
    const prefix = options.prefix ?? "ref_";
    if (!PREFIX.test(prefix)) {
      throw new Error(`AgentRefs: prefix must be a letter, up to 15 letters or digits and "_", got ${JSON.stringify(prefix)}`);
    }
    this.pattern = new RegExp(options.pattern.source, options.pattern.flags);
    this.prefix = prefix;
  }

  /** `text` with each standalone id replaced by its ref, remembered for `expand`. */
  async shorten(text: string): Promise<string> {
    const matches = [...text.matchAll(this.pattern)].filter((m) => m[0] !== "");
    if (matches.length === 0) return text;
    const unique = [...new Set(matches.map((m) => m[0]))];
    const refs = new Map(
      await Promise.all(unique.map(async (id) => [id, await agentRef(id, this.prefix)] as const)),
    );
    let out = "";
    let at = 0;
    for (const match of matches) {
      const id = match[0];
      const ref = refs.get(id) as string;
      const held = this.ids.get(ref);
      out += text.slice(at, match.index);
      if (held !== undefined && held !== id) {
        // A second id with the same ref stays whole, so a ref never comes to mean another id.
        out += id;
      } else {
        this.ids.set(ref, id);
        out += ref;
      }
      at = match.index + id.length;
    }
    return out + text.slice(at);
  }

  /**
   * The model's tool input with every string that is exactly a ref this
   * instance issued put back to its id. Walks arrays and plain objects (values,
   * not keys); every other value is returned as it is.
   */
  expand(input: unknown): unknown {
    if (typeof input === "string") return this.ids.get(input) ?? input;
    if (Array.isArray(input)) return input.map((item) => this.expand(item));
    if (input !== null && typeof input === "object" && isPlainObject(input)) {
      return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, this.expand(value)]));
    }
    return input;
  }
}
