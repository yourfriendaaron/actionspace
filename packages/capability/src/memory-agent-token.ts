/**
 * An in-memory `AgentTokenPort` for tests (as-fsy.4): each exchange is
 * recorded and answered by the test's `mint` (a signed test token, or an
 * opaque string where nothing verifies it), and a switch makes the kernel
 * unreachable.
 */
import type { AgentTokenPort } from "./agent-ports.js";
import { KernelUnreachable } from "./agent-ports.js";

export type AgentTokenExchange = Parameters<AgentTokenPort["exchange"]>[0];

export interface MemoryAgentTokenPort extends AgentTokenPort {
  /** While true, every exchange throws `KernelUnreachable`. */
  unreachable: boolean;
  readonly exchanges: AgentTokenExchange[];
}

export function createMemoryAgentTokenPort(
  options: {
    mint?: (args: AgentTokenExchange) => Promise<string> | string;
    /** Seconds a minted token lives; default 300, the non-user ceiling (`JWT-05`). */
    lifetimeSeconds?: number;
    now?: () => Date;
  } = {},
): MemoryAgentTokenPort {
  const now = options.now ?? (() => new Date());
  const lifetime = options.lifetimeSeconds ?? 300;
  const mint = options.mint ?? ((args: AgentTokenExchange) => `agent-token:${args.agent_sub}:${args.envelope_id}:${args.audience}`);
  const port: MemoryAgentTokenPort = {
    unreachable: false,
    exchanges: [],
    async exchange(args) {
      port.exchanges.push({ ...args });
      if (port.unreachable) throw new KernelUnreachable("token");
      const access_token = await mint(args);
      return { access_token, exp: Math.floor(now().getTime() / 1000) + lifetime };
    },
  };
  return port;
}
