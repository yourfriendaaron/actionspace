/** The app's own wrapper: the tag is set inside it, so a caller passes none. */
function externalTag(tag: string, text: string): string {
  return `<${tag}>\n${text}\n</${tag}>`;
}

export function wrapEventSubject(args: { content: string }): string {
  return externalTag("event_subject", args.content);
}

export function wrapEventBody(args: { content: string }): string {
  return externalTag("event_body", args.content);
}

export function summarize(row: Record<string, string>): { id: string; subject: string; body: string } {
  return {
    id: row["id"] ?? "",
    subject: wrapEventSubject({ content: row["subject"] ?? "" }),
    body: wrapEventBody({ content: row["body"] ?? "" }),
  };
}
