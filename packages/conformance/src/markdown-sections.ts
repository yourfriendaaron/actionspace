/** Each heading of a Markdown text, lower-cased, with the lines under it up to the next heading; a repeated heading's lines join the first's, and a fenced block holds no heading. */
export function markdownSections(markdown: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | undefined;
  let fence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      current = (heading[1] ?? "").toLowerCase();
      out.set(current, out.get(current) ?? "");
    } else if (current !== undefined) {
      out.set(current, `${out.get(current) ?? ""}${line}\n`);
    }
  }
  return out;
}
