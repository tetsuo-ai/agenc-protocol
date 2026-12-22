import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Address, Instruction } from "@solana/kit";
import type { AccountInfoReader, WorkerContext, WorkSimulation } from "@tetsuo-ai/agenc-worker";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, COMPLETE_TASK_DISCRIMINATOR, lighthouse,
  RELEASE_CLAIM_DISCRIMINATOR, SUBMIT_TASK_RESULT_DISCRIMINATOR,
} from "@tetsuo-ai/marketplace-sdk";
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

/** heldWork also displays the other button. Only that alternative can use
 * the read-only preview. Unknown operations, including cleanup, stay fresh.
 * The chosen action's size, fee and transfer checks never use this cache. */
export function forWorkAction(ctx: WorkerContext, action: "release" | "submit", preview: Chain["previewWork"],
  prices: Map<string, bigint>): WorkerContext {
  const simulate = ctx.simulateWork;
  if (!simulate || (!preview && !ctx.byHand)) return ctx;
  const alternatives = action === "submit" ? [RELEASE_CLAIM_DISCRIMINATOR] :
    [SUBMIT_TASK_RESULT_DISCRIMINATOR, COMPLETE_TASK_DISCRIMINATOR];
  return { ...ctx, simulateWork: (ix, guards) => {
    if (ix.programAddress !== AGENC_COORDINATION_PROGRAM_ADDRESS ||
      !alternatives.some(tag => tag.every((byte, i) => ix.data?.[i] === byte))) return simulate(ix, guards);
    // A bot that works by hand has no other button to show.
    if (ctx.byHand || !preview) return Promise.resolve(null);
    // Sample at the card's prices, but keep the other button entirely out
    // of the approved packet's compute estimates and expected fee.
    return feeQuote.run({ prices }, () => preview(ctx.signer.address, ix, guards, "watch"));
  } };
}

/** Rebuild a view from a fresh observation. For a single job remember which
 * addresses to ask for together next time, never account bytes or eligibility. */
export class WorkDisplays {
  readonly #last = new Map<string, { keys: Address[]; at: number; prices: Map<string, bigint> }>();

  async read<T>(ctx: WorkerContext, preview: Chain["previewWork"], task: string | undefined,
    kind: "open" | "held" | "watch", clock: () => Promise<number>, view: (display: WorkerContext) => Promise<T>) {
    const fetch = ctx.readAccountInfo;
    if (!preview || !fetch) return view(ctx);
    const payer = ctx.signer.address;
    const key = task && [payer, task, kind === "open" ? "open" : "held"].join(":");
    const prior = key ? this.#last.get(key) : undefined;
    const now = Date.now();
    const fees = kind === "watch" && prior && now >= prior.at && now - prior.at < HELD_PREVIEW_MS
      ? prior : { at: now, prices: new Map<string, bigint>() };
    const rows = new Map<Address, ReturnType<AccountInfoReader>>();
    // createRpcChain joins these concurrent reads before taking a turn.
    for (const address of prior?.keys ?? []) rows.set(address, fetch(address));
    await Promise.all(rows.values());
    const used = new Set<Address>();
    const read: AccountInfoReader = address => {
      used.add(address);
      if (!rows.has(address)) rows.set(address, fetch(address));
      return rows.get(address)!;
    };
    const inputs: Chain["readRawAccounts"] = keys => Promise.all(keys.map(async address => {
      const row = await read(address);
      if (row === null) return null;
      return { ...row, lamports: row.lamports ?? await ctx.getBalance!(address) };
    }));
    let time: Promise<{ at: number; seconds: number }> | undefined;
    const result = await view({
      ...ctx,
      readAccount: async address => (await read(address))?.data ?? null,
      readAccountInfo: read,
      // The claim's lamports arrived with its bytes. Always respect the
      // wallet's reservation-aware balance reader for the payer.
      getBalance: async address => address === payer || !rows.has(address) ? ctx.getBalance!(address)
        : (await read(address))?.lamports ?? ctx.getBalance!(address),
      clusterTime: async () => {
        const sample = await (time ??= clock().then(seconds => ({ at: Date.now(), seconds })));
        return sample.seconds + Math.floor(Math.max(0, Date.now() - sample.at) / 1000);
      },
      simulateWork: (ix, guards) => feeQuote.run({ prices: fees.prices }, () =>
        preview(payer, ix, guards, kind, inputs)),
    });
    if (key && used.size && used.size <= 100) keep(this.#last, key, { at: fees.at, prices: fees.prices, keys: [...used] });
    else if (key) this.#last.delete(key);
    return result;
  }
}

/** Per connection, with no signer objects, transaction contents or account bytes retained. */
export class SimulationPreviews {
  readonly #display = new Map<string, { at: number; result: Promise<WorkSimulation | null> }>();
  readonly #blocked = new Map<string, number>();

  constructor(private readonly chain: Pick<Chain, "readRawAccounts" | "unitPriceFor" | "savingReserve">) {}

  // Include account contents as well as metas. For instance, topping up a
  // claim can change its release quote without changing the instruction.
  async #key(payer: Address, instructions: readonly Instruction[], held = false, read?: Chain["readRawAccounts"]) {
    // heldWork rebuilds the clock guard from the current release window.
    // Its instruction bytes change at the boundary. The slot ticking inside
    // that window doesn't change the fee. Other clock reads still bind.
    const keys = [...new Set([payer, ...instructions.flatMap(ix => ix.accounts
      ?.filter(a => !(held && ix.programAddress === lighthouse.LIGHTHOUSE && a.address === "SysvarC1ock11111111111111111111111111111111"))
      .map(a => a.address) ?? [])])];
    const [accounts, price] = await Promise.all([
      read ? read(keys) : this.chain.readRawAccounts(keys), this.chain.unitPriceFor!(writeLocks(payer, instructions)),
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

  /** Passive displays can keep an unchanged success. A person reopening
   * a held job gets a new fee preview after a minute even if nothing moved. */
  display(payer: Address, instructions: readonly Instruction[], kind: "open" | "held" | "watch",
    fresh: () => Promise<WorkSimulation | null>, read?: Chain["readRawAccounts"]) {
    return feeQuote.run({ prices: new Map(), ...feeQuote.getStore() }, async () => {
      const key = (kind === "open" ? "open" : "held") + await this.#key(payer, instructions, kind !== "open", read);
      const old = this.#display.get(key);
      const now = Date.now();
      if (old && now >= old.at && (kind !== "held" || now - old.at < HELD_PREVIEW_MS))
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
