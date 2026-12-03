// SECURITY: neutralizes ingested text before an agent reads it, `contracts/security.md` "Security-sensitive paths".
/**
 * The labeled wrapper for ingested text (`SEC-08`). Every opener and closer of
 * every tag in the app's vocabulary is neutralized, so the content can neither
 * end its own wrapper nor forge a sibling one; nothing else is escaped, since
 * sanitizing is not the defense.
 */

const TAG = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export interface WrapExternalOptions {
  /** Every tag the app wraps ingested text in; defaults to `[tag]`. */
  vocabulary?: readonly string[];
  /** Attributes on the wrapper after `source="external"`; each value is escaped. */
  attrs?: Readonly<Record<string, string>>;
}

function simpleIdentifier(what: string, value: string): string {
  if (!TAG.test(value)) {
    throw new Error(`wrapExternal: ${what} must be a simple identifier, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Escaped so a value cannot end the opening tag. */
function attributeValue(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Any opener or closer of a vocabulary tag: case-insensitive, whitespace
 * around the slash tolerated, and no `>` needed. The lookahead stops a longer
 * name such as `email_bodyx` matching `email_body`.
 */
function tagStart(vocabulary: readonly string[]): RegExp {
  // Validated, so no regex metacharacters.
  return new RegExp(`<\\s*(\\/\\s*)?(?=(?:${vocabulary.join("|")})(?![A-Za-z0-9_]))`, "gi");
}

/** Closers become `<\/name` and openers `<\name`: neither ends the wrapper or opens a forged one. */
export function wrapExternal(tag: string, text: string, options: WrapExternalOptions = {}): string {
  simpleIdentifier("tag", tag);
  const vocabulary = [...new Set([tag, ...(options.vocabulary ?? [])])].map((name) =>
    simpleIdentifier("vocabulary tag", name),
  );
  let attributes = ' source="external"';
  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    simpleIdentifier("attribute name", name);
    if (name.toLowerCase() === "source") throw new Error('wrapExternal: the "source" attribute is the wrapper\'s own');
    attributes += ` ${name}="${attributeValue(value)}"`;
  }
  const body = text.replace(tagStart(vocabulary), (_match, slash: string | undefined) =>
    slash === undefined ? "<\\" : "<\\/",
  );
  return `<${tag}${attributes}>\n${body}\n</${tag}>`;
}

/** A whole wrapper as `wrapExternal` writes it: its attribute values are escaped, so none holds a `>`. */
const WRAPPED = /^<([A-Za-z_][A-Za-z0-9_]{0,63})( source="external"[^>]*)>\n([\s\S]*)\n<\/\1>$/;

/**
 * Seals text `wrapExternal` already wrapped against a wider vocabulary, for a
 * prompt that carries more tags than the wrapper knew: every opener and
 * closer of the vocabulary inside it is neutralized, the wrapper's own stays
 * live. Text that is no whole wrapper is returned as it is.
 */
export function resealExternal(text: string, vocabulary: readonly string[]): string {
  const whole = WRAPPED.exec(text);
  if (whole === null) return text;
  const [, tag, attributes, body] = whole as unknown as [string, string, string, string];
  const sealed = [...new Set([tag, ...vocabulary])].map((name) => simpleIdentifier("vocabulary tag", name));
  const neutral = body.replace(tagStart(sealed), (_match, slash: string | undefined) => (slash === undefined ? "<\\" : "<\\/"));
  return `<${tag}${attributes}>\n${neutral}\n</${tag}>`;
}
