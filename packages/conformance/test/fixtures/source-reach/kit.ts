/** The few names the source-reach fixtures import, so each tree typechecks. */

export interface Ctx {
  invoke<I, O>(capability: Capability<I, O>, input: I): Promise<O>;
  query(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, string>[]>;
}

export interface Descriptor<I, O> {
  name: string;
  summary: string;
  side_effects: readonly string[];
  handler(input: I, ctx: Ctx): Promise<O>;
}

export type Capability<I, O> = Descriptor<I, O>;

export function define<I, O>(descriptor: Descriptor<I, O>): Capability<I, O> {
  return descriptor;
}

export function wrapExternal(tag: string, text: string): string {
  return `<${tag}>\n${text}\n</${tag}>`;
}

export interface Page<Item> {
  items: Item[];
  page: number;
  page_size: number;
  total_items: number;
}
