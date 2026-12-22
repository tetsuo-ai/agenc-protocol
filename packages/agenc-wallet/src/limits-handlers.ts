import type { LimitsMethods } from "./client/limits.js";
import type { AgencWallet } from "./wallet.js";
import { WalletError } from "./errors.js";

type Caller = { role: "owner" | "agent"; agentId: string | null };
type Handlers = { [M in keyof LimitsMethods]: (input: LimitsMethods[M]["params"], caller: Caller) => Promise<LimitsMethods[M]["result"]> };

function named(id: unknown): string {
  if (typeof id !== "string" || id.length === 0) throw new WalletError("BAD_REQUEST", "The agent is missing.");
  return id;
}
/** An agent reads and uses its own limits. Whose they are comes from its connection, never from the request. */
function own(caller: Caller): string {
  if (caller.role !== "agent" || !caller.agentId) throw new WalletError("NOT_ALLOWED", "Only an agent uses its own limits.");
  return caller.agentId;
}

export function limitsHandlers(wallet: AgencWallet): Handlers {
  const owner = (caller: Caller) => {
    if (caller.role !== "owner") throw new WalletError("NOT_ALLOWED", "Only the owner decides the limits.");
  };
  return {
    "limits.set": async (p, caller) => { owner(caller); return wallet.setLimits(named(p.agentId), p.limits); },
    "limits.get": async (p, caller) => { owner(caller); return wallet.limits(named(p.agentId)); },
    "limits.off": async (p, caller) => { owner(caller); return wallet.endLimits(named(p.agentId)); },
    "limits.mine": async (_p, caller) => wallet.limits(own(caller)),
    "work.apply": async (p, caller) => {
      if (typeof p.id !== "string" || p.id.length === 0) throw new WalletError("BAD_REQUEST", "The quote is missing.");
      return wallet.applyWork(own(caller), p.id);
    },
  };
}
