/** The kernel app's own capabilities: none. The kernel package's are declared into the runtime the kernel builds when it serves. */
import { Registry } from "@yourfriendaaron/capability";

export function createKernelAppRegistry(): Registry {
  return new Registry();
}
