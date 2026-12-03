/**
 * The harness the provider kits share (`runChannelProviderKit`,
 * `runPaymentProviderKit`): a call held to a time limit, and the text of what
 * an adapter threw, for the kit's `no_leak` check.
 */

export class KitHung extends Error {
  constructor() {
    super("The call did not return inside the kit's limit.");
    this.name = "KitHung";
  }
}

export type Called<T> = { readonly value: T } | { readonly threw: unknown };

/** Every message a thrown value carries, its causes included. */
export function thrownText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join("\n");
}

/** Run `work` inside `limit` ms; what it throws, a hang aside, lands in `thrown`. */
export async function within<T>(limit: number, thrown: string[], work: () => Promise<T>): Promise<Called<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new KitHung()), limit);
      }),
    ]);
    return { value };
  } catch (threw) {
    if (!(threw instanceof KitHung)) thrown.push(thrownText(threw));
    return { threw };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
