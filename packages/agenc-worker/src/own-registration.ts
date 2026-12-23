import { getAddressEncoder, type Address } from "@solana/kit";
import {
  AgentStatus, findAgentPda, getAgentRegistrationDecoder, getAgentRegistrationDiscriminatorBytes, resolveProgramAccountsTransport,
  type ProgramAccountsSource,
} from "@tetsuo-ai/marketplace-sdk";

/** Where a registration names its wallet: behind the discriminator and the agent's number. */
const AUTHORITY_OFFSET = 40;

/**
 * The number of the registration that a wallet has on the marketplace already, found by the wallet's address. The number is
 * made at random and stands only in the worker's journal. Records older than it do not have it: a backup from before the
 * registration, or a new computer with earlier files. A second registration would be paid for, and what the first one
 * holds would be lost: its stake, the job in hand and the record of the work done.
 *
 * `registeredBefore`: what the wallet knows of itself. It is asked when the marketplace shows no registration at all. Such an
 * answer can come from a server that is behind, once or for minutes, and it weighs less.
 */
export async function findOwnRegistration(gpa: ProgramAccountsSource, authority: Address, registeredBefore?: () => Promise<boolean>): Promise<Uint8Array | null> {
  const rows = await resolveProgramAccountsTransport(gpa).getProgramAccounts({ filters: [
    { memcmp: { offset: 0, bytes: Uint8Array.from(getAgentRegistrationDiscriminatorBytes()) } },
    { memcmp: { offset: AUTHORITY_OFFSET, bytes: Uint8Array.from(getAddressEncoder().encode(authority)) } },
  ] });
  const found: { address: Address; agentId: Uint8Array; suspended: boolean; working: boolean; done: bigint }[] = [];
  let retired = false;
  for (const { address, data } of rows) {
    const account = getAgentRegistrationDecoder().decode(data), agentId = Uint8Array.from(account.agentId);
    if (account.authority !== authority || (await findAgentPda({ agentId }))[0] !== address) continue;
    if (account.status === AgentStatus.Inactive) { retired = true; continue; }
    found.push({ address, agentId, suspended: account.status === AgentStatus.Suspended, working: account.activeTasks > 0, done: account.tasksCompleted });
  }
  // Always the same one of several: the one with a job in hand, then the one with more jobs done, then the smaller address.
  // A suspended one is the last choice, but no new one is paid for beside it.
  found.sort((a, b) => Number(a.suspended) - Number(b.suspended) || Number(b.working) - Number(a.working) || (a.done === b.done ? 0 : a.done > b.done ? -1 : 1) || (a.address < b.address ? -1 : 1));
  if (found.length === 0 && !retired && await registeredBefore?.()) throw new RegistrationNotShown();
  return found[0]?.agentId ?? null;
}

/** This wallet registered before, and the marketplace does not show it now. Nothing is registered until it does. */
export class RegistrationNotShown extends Error {
  constructor() { super("The marketplace does not show the registration of this worker yet."); }
}
