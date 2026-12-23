// Orders this wallet placed and does not know (0.1.39). Its records can be older than what it did: after a restore, because a
// backup is older than the computer it saves, and when a computer comes back with its folder as it was some time ago. What was
// ordered in between stands on the marketplace only, with the money held for it: a delivery would be paid unseen, and
// nobody would ever take back what nobody delivered.
//
// Behind the owner's lock the wallet then looks up every order of its own addresses there. One that is in no record gets
// one, filled from the chain. From then on it is an order like any other: the same steps, the same questions to the owner,
// no second way of sending anything. It never counts as inside limits, so the bot pays none alone.
//
// A service that went on offer in between is the other way round: it stays on offer for everybody, nobody does its orders,
// and only this wallet can take it off. So one that is in no record is taken off offer.
import { getAddressEncoder, type Address } from "@solana/kit";
import { fetchAndVerifyJobSpec, findOwnRegistration, parseJobBrief } from "@tetsuo-ai/agenc-worker";
import { facade, findTaskValidationConfigPda, getTaskDecoder, getTaskDiscriminatorBytes, getTaskValidationConfigDecoder, resolveProgramAccountsTransport, TASK_CREATOR_OFFSET, TaskType, values, type Task } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { jobTitle, UNTITLED_JOB } from "./client/job-title.js";
import type { WalletOverview } from "./client/types.js";
import { isContest } from "./contest.js";
import { describeError, WalletError } from "./errors.js";
import { readHireRecord, taskStatusName } from "./market.js";
import type { MarketServices } from "./services.js";
import type { JobRecord, StateStore, WalletState } from "./store.js";
import { taskMint } from "./token.js";

declare module "./store.js" {
  interface WalletState {
    /**
     * These records may be older than what the wallet did (`searchOrders`). `done`: every order of it on the marketplace is in
     * them. `services`: no service of it is on offer that they lack.
     */
    restoredOrders?: { since: number; done?: true; services?: true };
  }
  interface JobRecord {
    /** It was in no record and was found on the marketplace. `text`: its public text was read and fits its fingerprint. */
    found?: { text?: true };
  }
}

/** Say that the records may be older than what the wallet did. It looks from its next pass on, also when it did so before. */
export function searchOrders(state: WalletState, now: number): void {
  state.restoredOrders = { since: now };
}

/**
 * What was signed just before the records went back can still land for about a minute. Then the last look. It comes this long
 * after another one that worked, too: an answer without an order can come from a node that is behind.
 */
const SETTLED_MS = 3 * 60_000;
const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 10 * 60_000;

/** Every order `creator` placed, as the marketplace holds it now. Throws when that cannot be read. */
async function ordersOf(chain: Chain, creator: Address): Promise<{ address: Address; task: Task }[]> {
  const rows = await resolveProgramAccountsTransport(chain.gpa).getProgramAccounts({ filters: [
    { memcmp: { offset: 0, bytes: Uint8Array.from(getTaskDiscriminatorBytes()) } },
    { memcmp: { offset: TASK_CREATOR_OFFSET, bytes: Uint8Array.from(getAddressEncoder().encode(creator)) } },
  ] });
  return rows.map(({ address, data }) => ({ address, task: getTaskDecoder().decode(data) }))
    // The wallet posts no race.
    .filter(({ task }) => task.creator === creator && (task.taskType !== TaskType.Competitive || isContest(task)));
}

const hex = (bytes: ArrayLike<number>) => values.bytesToHex(Uint8Array.from(bytes));
/** Its record, under its address or, when the records are older than the order, as the quote it came from. */
const recordOf = (state: Readonly<WalletState>, address: Address, task: Task): JobRecord | undefined => {
  const id = hex(task.taskId);
  return Object.values(state.jobs).find((job) => job.task === address || job.taskIdHex === id);
};

/** Without its text nobody can say whether a delivery is what was ordered. */
export function requireOrderText(job: JobRecord): void {
  if (job.found && !job.found.text)
    throw new WalletError("NOT_AVAILABLE", "The text of this order could not be read yet. AgenC goes on trying. Look again in a few minutes.", { retryable: true });
}

/** What only the record of a contest has: its rules, and for the main balance the registration that holds a deposit of its own. */
async function contestFromChain(chain: Chain, address: Address, task: Task, agentId: string): Promise<Pick<JobRecord, "terms" | "contestRegistration">> {
  const [review, registration] = await Promise.all([findTaskValidationConfigPda({ task: address }).then(([config]) => chain.readAccount(config)),
    agentId === "" ? findOwnRegistration(chain.gpa, task.creator) : null]);
  const deadline = Number(task.deadline);
  return {
    terms: { deadline, reviewWindowSecs: review?.length ? Number(getTaskValidationConfigDecoder().decode(review).reviewWindowSecs) : 1, listingDurationSecs: null,
      eligibility: { minReputation: task.minReputation, requiredCapabilities: String(task.requiredCapabilities) },
      contest: { maxEntries: task.maxWorkers, entryDepositLamports: String(facade.CONTEST_ENTRY_DEPOSIT_LAMPORTS), releaseAt: deadline + Number(facade.CONTEST_SELECTION_WINDOW_SECS) } },
    ...(registration && { contestRegistration: { agentId: hex(registration), rent: "0", stake: "0" } }),
  };
}

/** The record of an order, from the chain alone. What only the lost computer knew stays empty. */
async function orderFromChain(chain: Chain, address: Address, task: Task, agentId: string, now: number): Promise<JobRecord> {
  const hire = await readHireRecord(chain, address);
  const description = Uint8Array.from(task.description);
  const mint = taskMint(task);
  const placedAt = Number(task.createdAt) * 1000;
  return {
    id: `job_found_${address.slice(0, 16)}`, found: {},
    role: "buying", kind: hire === null ? "request" : "hire",
    agentId, payer: agentId === "" ? "main" : "agent",
    createdAt: placedAt, updatedAt: now, idempotencyKey: null,
    listing: hire?.listing ?? "", providerAgent: hire?.designatedProvider ?? "",
    title: `Order ${address.slice(0, 4)}...${address.slice(-4)}`, request: "", acceptance: [],
    ...(mint && { mint }), priceLamports: String(task.rewardAmount),
    ...(hire === null && { requestDeadline: Number(task.deadline) }),
    ...(isContest(task) && await contestFromChain(chain, address, task, agentId)),
    expectedVersion: "0", listingSpecHashHex: "",
    taskIdHex: hex(task.taskId), task: address,
    // The task commits to its text: a request in the first half of this field, a hire in the second.
    jobSpec: {}, jobSpecHashHex: hex(hire === null ? description.subarray(0, 32) : description.subarray(32)), jobSpecUri: null,
    phase: "active", hireAttemptAt: placedAt, hiredAt: placedAt,
    chainStatus: taskStatusName(task), deadline: Number(task.deadline) || null, reviewDeadlineAt: null, autoRefundAt: null,
    outcome: null, changesRequested: false, result: null, rating: null, tidied: false, signatures: {}, changes: [], error: null,
  };
}

interface Parts {
  store: StateStore;
  chain: Chain;
  services: Pick<MarketServices, "resolveAgencUri">;
  main: Address;
  now: () => number;
  log: (line: string) => void;
  /** Says once in the activity that an order was found. */
  note: (draft: WalletState, job: JobRecord) => void;
  changed: (jobIds: readonly string[]) => void;
  /** Takes the services of this agent off offer that are in no record. False: not before the owner says that the old computer is gone. */
  withdrawForgotten: (agentId: string) => Promise<boolean>;
}

export class FoundOrders {
  readonly #p: Parts;
  #nextAt = 0;
  /** The first look that worked since this wallet opened. */
  #lookedAt: number | undefined;
  #tries = 0;
  #said = "";

  constructor(parts: Parts) { this.#p = parts; }

  /** For the overview. "looking": nobody may say yet that there are no other orders. */
  view(): Pick<WalletOverview, "restoredOrders"> {
    const { restoredOrders, jobs } = this.#p.store.state;
    return restoredOrders === undefined ? {} : { restoredOrders: {
      state: restoredOrders.done ? "done" : "looking", found: Object.values(jobs).filter((job) => job.found).length } };
  }

  /** One look, in a pass of the wallet. For orders it reads only. What did not work is tried again after 30 seconds, then ever later. */
  async look(): Promise<void> {
    const { store, now } = this.#p;
    const mark = store.state.restoredOrders;
    if (mark === undefined || now() < this.#nextAt) return;
    const unread = () => Object.values(store.state.jobs).filter((job) => job.found && !job.found.text && job.phase === "active");
    if (mark.done && mark.services && unread().length === 0) return;
    const troubles: unknown[] = [];
    if (this.#lookedAt !== undefined && this.#lookedAt > now()) this.#lookedAt = undefined;
    const lastFrom = Math.max(mark.since, this.#lookedAt ?? now()) + SETTLED_MS;
    if (!mark.done) await this.#search(lastFrom).catch((error) => { troubles.push(error); });
    if (!mark.services) await this.#searchServices(mark.since, lastFrom).catch((error) => { troubles.push(error); });
    for (const job of unread()) await this.#readText(job).catch((error) => { troubles.push(error); });
    if (troubles.length === 0) {
      this.#tries = 0;
      this.#lookedAt ??= now();
      this.#nextAt = store.state.restoredOrders?.done && store.state.restoredOrders.services ? 0 : Math.max(mark.since, this.#lookedAt) + SETTLED_MS;
      return;
    }
    this.#nextAt = now() + Math.min(FIRST_RETRY_MS * 2 ** Math.min(this.#tries, 10), LONGEST_RETRY_MS);
    this.#tries += 1;
    const said = describeError(troubles[0]);
    if (said !== this.#said) this.#p.log(`looking for orders this wallet does not know: ${this.#said = said}`);
  }

  /** `lastFrom`: from then on a look is the last one. */
  async #search(lastFrom: number): Promise<void> {
    const { store, chain, main, now } = this.#p;
    const began = now();
    const owners: [agentId: string, address: Address][] = [["", main],
      ...Object.values(store.state.agents).map((agent): [string, Address] => [agent.id, agent.address as Address])];
    for (const [agentId, creator] of owners) {
      for (const { address, task } of await ordersOf(chain, creator)) {
        const there = recordOf(store.state, address, task);
        if (there) {
          // Known as a quote only, perhaps as one that ran out. The wallet asks the chain about it and takes the order over.
          if (there.hiredAt === null && !there.fundingUnknown) {
            store.update((draft) => { draft.jobs[there.id]!.fundingUnknown = true; });
            this.#p.changed([there.id]);
          }
          continue;
        }
        const job = await orderFromChain(chain, address, task, agentId, now());
        store.update((draft) => {
          if (recordOf(draft, address, task)) return;
          draft.jobs[job.id] = job;
          this.#p.note(draft, job);
        });
        this.#p.changed([job.id]);
      }
    }
    if (began < lastFrom) return;
    store.update((draft) => { if (draft.restoredOrders) draft.restoredOrders.done = true; });
    this.#p.changed([]);
  }

  async #searchServices(since: number, lastFrom: number): Promise<void> {
    const { store, now, withdrawForgotten } = this.#p;
    const began = now();
    for (const agentId of Object.keys(store.state.agents)) if (!await withdrawForgotten(agentId)) return;
    if (began < lastFrom) return;
    store.update((draft) => { if (draft.restoredOrders?.since === since) draft.restoredOrders.services = true; });
  }

  /** The words the order was published with, when the marketplace's store still has them and they fit the task's fingerprint. */
  async #readText(job: JobRecord): Promise<void> {
    const { store, chain, services } = this.#p;
    const verified = await fetchAndVerifyJobSpec({ task: job.task as Address, readAccount: chain.readAccount,
      ...(services.resolveAgencUri && { resolveAgencUri: services.resolveAgencUri }) });
    if (hex(verified.jobSpecHash) !== job.jobSpecHashHex) throw new Error("The published text is not the one this order was placed with.");
    const spec = JSON.parse(new TextDecoder().decode(verified.content)) as Record<string, unknown>;
    const brief = parseJobBrief(spec);
    store.update((draft) => {
      const entry = draft.jobs[job.id];
      if (!entry) return;
      Object.assign(entry, brief, { jobSpec: spec, jobSpecUri: verified.jobSpecUri, publicationVerified: true, found: { text: true } });
      // A hire is published under "Hire: " and the service's name.
      const title = jobTitle(entry.kind === "hire" && typeof spec.title === "string" ? spec.title.replace(/^Hire: /, "") : spec.title);
      if (title !== UNTITLED_JOB) entry.title = title;
    });
    this.#p.changed([job.id]);
  }
}
