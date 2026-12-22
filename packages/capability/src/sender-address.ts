import { KEY_KINDS } from "./search.js";

/** Stands where a quoted string stood: no address holds one, so text on either side never joins into an address. */
const QUOTED = '"';
/** What an address outside a quoted string is written with: none of the characters a header sets apart. */
const BARE = /^[^\s<>()[\]:;,\\"@]+@[^\s<>()[\]:;,\\"@]+$/;
const BRACKETED = /^([^<>]*)<([^<>]*)>$/;

/** The line with each comment read as a space and each quoted string as `QUOTED`; `undefined` where one never closes. */
function structureOf(line: string): string | undefined {
  let out = "";
  let comments = 0;
  let quoted = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line.charAt(at);
    if (char === "\\" && (quoted || comments > 0)) at += 1;
    else if (quoted) quoted = char !== '"';
    else if (char === "(") {
      if (comments === 0) out += " ";
      comments += 1;
    } else if (comments > 0) comments -= char === ")" ? 1 : 0;
    else if (char === '"') {
      quoted = true;
      out += QUOTED;
    } else out += char;
  }
  return quoted || comments > 0 ? undefined : out.trim();
}

/**
 * The one address a sender line carries, as `KEY_KINDS.email` normalises it.
 * `undefined` where it carries none, or more than one. A sender writes the
 * line: an address inside its quoted name or a comment is a name, and one it
 * only claims to be is never read as the one it writes from.
 */
export function senderAddress(sender: string): string | undefined {
  const line = structureOf(sender);
  if (line === undefined) return undefined;
  const bracketed = BRACKETED.exec(line);
  // An address written beside the brackets is a second one.
  if (bracketed?.[1]?.includes("@") === true) return undefined;
  const address = (bracketed?.[2] ?? line).trim();
  return BARE.test(address) ? KEY_KINDS.email.normalise(address) : undefined;
}
