import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Address, Instruction } from "@solana/kit";
import type { WorkSimulation } from "@tetsuo-ai/agenc-worker";
import { lighthouse } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { WalletError } from "./errors.js";
import { feeQuote, writeLocks } from "./priority-fee.js";

/** Only housekeeping uses this scope. It must never supply a budget to a signer. */
export const checkingOffer = new AsyncLocalStorage<boolean>();
const HELD_PREVIEW_MS = 60_000;
// Some program checks depend on the clock, even without an explicit clock account.
const RECHECK_FAILURE_MS = 15 * 60_000;
const LIMIT = 128;

function keep<T>(entries: Map<string, T>, key: string, value: T) {
  if (entries.size >= LIMIT) entries.delete(entries.keys().next().value!);
  entries.set(key, value);
}

/** Per connection, with no signer objects, transaction contents or account bytes retained. */
export class SimulationPreviews {
  readonly #display = new Map<string, { at: number; result: Promise<WorkSimulation | null> }>();
  readonly #blocked = new Map<string, number>();

  constructor(private readonly chain: Pick<Chain, "readRawAccounts" | "unitPriceFor" | "savingReserve">) {}

  // Include account contents as well as metas. For instance, topping up a
  // claim can change its release quote without changing the instruction.
  async #key(payer: Address, instructions: readonly Instruction[], held = false) {
    // heldWork rebuilds the clock guard from the current release window.
    // Its instruction bytes change at the boundary. The slot ticking inside
    // that window doesn't change the fee. Other clock reads still bind.
    const keys = [...new Set([payer, ...instructions.flatMap(ix => ix.accounts
      ?.filter(a => !(held && ix.programAddress === lighthouse.LIGHTHOUSE && a.address === "SysvarC1ock11111111111111111111111111111111"))
      .map(a => a.address) ?? [])])];
    const [accounts, price] = await Promise.all([
      this.chain.readRawAccounts(keys), this.chain.unitPriceFor!(writeLocks(payer, instructions)),
    ]);
    const terms = feeQuote.getStore();
    const hash = createHash("sha256").update(JSON.stringify([
      payer, String(price), String(terms?.maximumPriorityFee), String(terms?.expectedFee),
      instructions.map(ix => [ix.programAddress, ix.accounts?.map(a => [a.address, a.role]),
        ix.data && Buffer.from(ix.data).toString("base64")]),
    ]));
    for (const row of accounts) {
      if (!row) hash.update("null");
      else hash.update(JSON.stringify([row.owner, row.executable, String(row.lamports), row.data.length])).update(row.data);
    }
    return hash.digest("hex");
  }

  /** Open job offers last until an input changes. Held fee estimates also age out. */
  display(payer: Address, instructions: readonly Instruction[], kind: "open" | "held", fresh: () => Promise<WorkSimulation | null>) {
    return feeQuote.run({ prices: new Map(), ...feeQuote.getStore() }, async () => {
      const key = kind + await this.#key(payer, instructions, kind === "held");
      const old = this.#display.get(key);
      const now = Date.now();
      if (old && now >= old.at && (kind === "open" || now - old.at < HELD_PREVIEW_MS))
        return structuredClone(await old.result);
      if (kind === "open" && this.chain.savingReserve) return null;
      const drop = () => {
        if (this.#display.get(key)?.result === result) this.#display.delete(key);
      };
      const result = fresh().then(value => {
        if (!value) drop();
        return value;
      }, error => { drop(); throw error; });
      keep(this.#display, key, { at: now, result });
      return structuredClone(await result);
    });
  }

  /** A failed sizing probe can defer another automatic attempt. A success
   * always runs fresh. Never remember transport errors or an uncertain send. */
  async offer<T>(payer: Address, instructions: readonly Instruction[], fresh: () => Promise<T>): Promise<T> {
    if (!checkingOffer.getStore()) return fresh();
    if (this.chain.savingReserve)
      throw new WalletError("NOT_AVAILABLE", "This service is waiting for the daily send limit to reset.");
    return feeQuote.run({ prices: new Map(), ...feeQuote.getStore() }, async () => {
      const key = await this.#key(payer, instructions);
      const failedAt = this.#blocked.get(key);
      if (failedAt !== undefined && Date.now() >= failedAt && Date.now() - failedAt < RECHECK_FAILURE_MS)
        throw new WalletError("NOT_AVAILABLE", "This service is waiting for its transaction inputs to change.");
      this.#blocked.delete(key);
      try {
        return await fresh();
      } catch (error) {
        const err = error instanceof WalletError ? (error.cause as { context?: { err?: unknown } })?.context?.err : null;
        if (err && typeof err === "object" && ("InstructionError" in err || "InsufficientFundsForRent" in err))
          keep(this.#blocked, key, Date.now());
        throw error;
      }
    });
  }
}
