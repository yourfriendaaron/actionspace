/** `jwt-claims.md` "Adding a scope": `"desk"` reads `groups.DESK`; an unknown prefix yields `[]`. */
// Distributes over the groups so the return type is the full literal union, not `never`.
type ValueUnion<T> = T extends Readonly<Record<string, infer V>> ? V : never;

export function scopesForApp<
  const Groups extends Readonly<Record<string, Readonly<Record<string, string>>>>,
>(groups: Groups, prefix: string): readonly ValueUnion<Groups[keyof Groups]>[] {
  // Widened for the string-keyed read; the declared return restores the union.
  const vocabulary = groups as unknown as Readonly<
    Record<string, Readonly<Record<string, ValueUnion<Groups[keyof Groups]>>>>
  >;
  const group = vocabulary[prefix.toUpperCase()];
  return group === undefined ? [] : Object.values(group);
}
