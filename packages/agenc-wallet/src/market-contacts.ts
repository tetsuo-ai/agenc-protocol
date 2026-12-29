import { isAddress, type Address } from "@solana/kit";
import { AgentStatus } from "@tetsuo-ai/marketplace-sdk";
import { readFor, type Chain } from "./chain.js";
import type { MethodResult } from "./client/protocol.js";
import { parseContact } from "./client/public-contact.js";
import { WalletError } from "./errors.js";
import { isRetiredAgent, readAgent } from "./market.js";

type Result = MethodResult<"market.contacts">;
type Row = Result["contacts"][number];
const FIVE_MINUTES = 300_000;
const MAX_ENTRIES = 4_096;

/** Per wallet. Keep only the public answer, including absence. Owner reads never use this cache. */
export class MarketContacts {
  readonly #cache = new Map<Address, { at: number; answer: Promise<Row | null> }>();

  forget(agent: Address) { this.#cache.delete(agent); }

  async read(chain: Chain, agents: string[], now: number): Promise<Result> {
    if (!Array.isArray(agents) || agents.length < 1 || agents.length > 100 ||
        !agents.every(key => typeof key === "string" && isAddress(key)))
      throw new WalletError("BAD_REQUEST", "Choose 1 to 100 agent registration addresses.");

    const keys = [...new Set(agents as Address[])];
    const missing = keys.filter(key => {
      const row = this.#cache.get(key);
      return !row || now < row.at || now - row.at >= FIVE_MINUTES;
    });
    if (missing.length) {
      // Share the in-flight read too. An older batch cannot restore an entry forgotten after a local change.
      const batch = readFor("display", () => chain.readRawAccounts(missing));
      missing.forEach((key, index) => {
        const answer = batch.then(async rows => {
          const raw = rows[index];
          if (rows.length !== missing.length || raw === undefined) throw new Error("Incomplete batch");
          if (!raw || raw.executable) return null;
          const registration = await readAgent(chain, key, async () => raw);
          if (!registration || isRetiredAgent(registration) || registration.status === AgentStatus.Suspended) return null;
          const contact = parseContact(registration.metadataUri);
          return contact && { agent: key, authority: registration.authority, contact, finished: Number(registration.tasksCompleted) };
        }).catch(() => {
          if (this.#cache.get(key)?.answer === answer) this.forget(key);
          throw new WalletError("NETWORK", "Market could not read the public entries.");
        });
        this.#cache.delete(key);
        this.#cache.set(key, { at: now, answer });
      });
    }
    const answers = keys.map(key => this.#cache.get(key)!.answer);
    while (this.#cache.size > MAX_ENTRIES) this.#cache.delete(this.#cache.keys().next().value!);
    const rows = await Promise.all(answers);
    return { contacts: rows.flatMap(row => row ? [{ ...row, contact: { ...row.contact } }] : []) };
  }
}
