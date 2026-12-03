/**
 * The desk's wall display: a shared screen an admin enrolls at the kernel.
 * The app backend holds its sealed session and mints its read token.
 */
import { createDisplayEntry } from "@yourfriendaaron/capability";
import type { DisplayEntry, DisplayFetch, Logger, SessionPort } from "@yourfriendaaron/capability";

export interface DeskDisplayOptions {
  kernel: string;
  clientSecret: () => string;
  session: SessionPort;
  logger: Logger;
  fetch?: DisplayFetch;
}

export function deskDisplay(options: DeskDisplayOptions): DisplayEntry {
  return createDisplayEntry({
    kernel: options.kernel,
    clientId: "desk",
    clientSecret: options.clientSecret,
    session: options.session,
    logger: options.logger,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
}
