/**
 * Runtime refusals for the paths the type checker never sees (JSON props, `any`
 * spreads, `.jsx`). They throw rather than fall back, because a plausible screen
 * built from an invalid value does not announce itself.
 */

const list = (values: readonly (string | number)[]): string => values.join(", ");

/** Thrown by every refusal, so a test can tell one from an incidental `TypeError`. */
export class DesignSystemRefusal extends Error {
  override readonly name = "DesignSystemRefusal";
}

/** Resolve one of a closed set of literals, or refuse. */
export function oneOf<T extends string | number>(
  component: string,
  prop: string,
  allowed: readonly T[],
  value: unknown,
): T {
  if (!(allowed as readonly unknown[]).includes(value)) {
    throw new DesignSystemRefusal(
      `<${component} ${prop}={…}> takes one of ${list(allowed)}. Received ${JSON.stringify(value)}.`,
    );
  }
  return value as T;
}

/**
 * Props that reopen free-form CSS (`DSN-01`). No props type admits them, so this
 * catches the spread the checker misses.
 */
const ESCAPE_HATCHES = ["style", "className", "class", "css", "sx"] as const;

export function refuseEscapeHatches(component: string, props: object): void {
  for (const hatch of ESCAPE_HATCHES) {
    if (hatch in props) {
      throw new DesignSystemRefusal(
        `<${component}> does not accept a \`${hatch}\` prop. ` +
          `Colour, spacing and type come from Carbon's tokens; a style or class ` +
          `passed in from outside reopens the free-form CSS \`DSN-01\` removes. If ` +
          `the screen cannot be built without it, that is a finding about this ` +
          `component, not a case for an escape hatch.`,
      );
    }
  }
}
