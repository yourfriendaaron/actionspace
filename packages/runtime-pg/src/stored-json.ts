/**
 * A value as the text of a `jsonb` parameter. PostgreSQL refuses `U+0000`
 * (`22P05`) and a lone UTF-16 surrogate (`22P02`) in `jsonb` however escaped,
 * and model, vendor and user text can carry both, so each is stored as
 * `U+FFFD`, in keys and values: the replacement `wellFormedAuditText` makes in
 * an audit row. Refusing the write instead would lose the record of an act
 * that already happened, or repeat a write that can never succeed.
 */
export function storedJson(value: unknown): string | undefined {
  // `JSON.stringify` escapes only a lone surrogate as `\ud…`; a pair stays as it is.
  // Every escape is matched whole, so an escaped backslash never lends its second half to the next one.
  // It answers `undefined` for `undefined`, which the driver binds as NULL.
  return (JSON.stringify(value) as string | undefined)?.replace(/\\(?:u0000|ud[89a-f][0-9a-f]{2}|[^])/g, (escape) => (escape.length > 2 ? "\ufffd" : escape));
}
