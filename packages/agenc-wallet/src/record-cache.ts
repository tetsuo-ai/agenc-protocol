// Public payments only. Never write a buyer, a wallet, full receipts or an
// unsuccessful lookup. One task can have several paid contest entrants.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { address } from "@solana/kit";
import { USDC_MINT } from "./client/format.js";
import type { SettlementFacts } from "./settlement.js";

const MAX_ENTRIES = 16_384;
const MAX_BYTES = 6 * 1024 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const paymentKey = (task: string, worker: string) => task + ":" + worker;

function amount(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
    throw new Error("Invalid settlement amount.");
  }
  return BigInt(value);
}

/** Mainnet only. Version 1 was oldest first and could also contain worker-only lookups. */
export function publicSettlements(file: string) {
  const settledBy = new Map<string, string | null>();
  const settledFacts = new Map<string, SettlementFacts | null>();
  let dirty = false;
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= MAX_BYTES) {
      const text = readFileSync(file, "utf8");
      const { version, entries, checksum } = JSON.parse(text);
      if ((version !== 1 && version !== 2) || !Array.isArray(entries) || entries.length > MAX_ENTRIES ||
          (version === 1 && (entries.length > 512 || stat.size > 256 * 1024))) throw new Error("Unknown settlement file.");
      if (checksum !== digest(JSON.stringify(entries)))
        throw new Error("Damaged settlement file.");
      for (const { task, agent, paid } of version === 1 ? entries : entries.reverse()) {
        address(task);
        if (agent) settledBy.set(task, address(agent));
        if (paid) {
          const priceLamports = amount(paid.price), feeLamports = amount(paid.fee);
          if (!priceLamports || feeLamports > priceLamports || (paid.mint !== undefined && paid.mint !== USDC_MINT))
            throw new Error("Invalid settlement.");
          const worker = address(paid.worker);
          settledFacts.set(paymentKey(task, worker), { worker, listing: paid.listing === null ? null : address(paid.listing),
            priceLamports, feeLamports, ...(paid.mint && { mint: USDC_MINT }) });
        }
      }
    }
  } catch {
    // A missing or damaged file starts empty. The next good read replaces it.
    settledBy.clear();
    settledFacts.clear();
  }

  function touch(key: string) {
    const value = settledFacts.get(key);
    if (!value) return;
    settledFacts.delete(key);
    settledFacts.set(key, value);
    dirty = true;
  }

  function save() {
    if (!dirty) return;
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      const entries = [];
      let bytes = 128; // version, checksum and array delimiters
      for (const [key, facts] of [...settledFacts].reverse()) {
        if (!facts || !facts.priceLamports || facts.feeLamports > facts.priceLamports || (facts.mint && facts.mint !== USDC_MINT)) continue;
        const entry = { task: key.split(":")[0], paid: { worker: facts.worker, listing: facts.listing,
          price: String(facts.priceLamports), fee: String(facts.feeLamports), mint: facts.mint } };
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > MAX_BYTES || entries.length >= MAX_ENTRIES) break;
        entries.push(entry);
      }
      const text = JSON.stringify({ version: 2, entries, checksum: digest(JSON.stringify(entries)) });
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
      dirty = false;
    } catch {
      try { unlinkSync(tmp); } catch { /* The folder may be read-only. */ }
    }
  }
  return { settledBy, settledFacts, touch, save };
}
