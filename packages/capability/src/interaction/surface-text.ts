/**
 * Text the app holds, as a surface can draw it: every control character the
 * catalog refuses becomes a space, and text over `max` is cut on a whole
 * character with an ellipsis. A record's own label or an act's preview is
 * the app's data, so an odd byte in it shortens or spaces a line and never
 * fails the surface.
 */
const UNDRAWABLE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export function surfaceText(held: string, max: number): string {
  const text = held.replace(UNDRAWABLE, " ");
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 2);
  // A high surrogate at the cut is half a character: it goes too.
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 2 : max - 1)}…`;
}
