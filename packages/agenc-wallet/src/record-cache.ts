// The public catalog remembers only the evidence needed by records.ts.
// Never write a buyer, a wallet, full receipts or an unsuccessful lookup.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { address } from "@solana/kit";
import { USDC_MINT } from "./client/format.js";
import type { SettlementFacts } from "./settlement.js";

const MAX_ENTRIES = 512;
const MAX_BYTES = 256 * 1024;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function amount(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) {
    throw new Error("Invalid settlement amount.");
  }
  return BigInt(value);
}

/** Mainnet only. Worker discovery and the settlement event are different proofs. Keep them separate. */
export function publicSettlements(file: string) {
  const settledBy = new Map<string, string | null>();
  const settledFacts = new Map<string, SettlementFacts | null>();
  let saved = 0;
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= MAX_BYTES) {
      const { version, entries, checksum } = JSON.parse(readFileSync(file, "utf8"));
      if (version !== 1 || !Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new Error("Unknown settlement file.");
      if (checksum !== digest(JSON.stringify(entries))) throw new Error("Damaged settlement file.");
      for (const { task, agent, paid } of entries) {
        address(task);
        if (agent) settledBy.set(task, address(agent));
        if (paid) {
          const priceLamports = amount(paid.price), feeLamports = amount(paid.fee);
          if (!priceLamports || feeLamports > priceLamports || (paid.mint !== undefined && paid.mint !== USDC_MINT))
            throw new Error("Invalid settlement.");
          settledFacts.set(task, { worker: address(paid.worker), listing: paid.listing === null ? null : address(paid.listing),
            priceLamports, feeLamports, ...(paid.mint && { mint: USDC_MINT }) });
        }
      }
      saved = settledBy.size + settledFacts.size;
    }
  } catch {
    // A missing or damaged file starts empty. The next good read replaces it.
    settledBy.clear();
    settledFacts.clear();
  }

  function save() {
    if (saved === settledBy.size + settledFacts.size) return;
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      const entries = [];
      const tasks = new Set([...settledBy.keys(), ...settledFacts.keys()]);
      for (const task of [...tasks].reverse()) {
        const agent = settledBy.get(task), facts = settledFacts.get(task);
        if (!agent && !facts) continue;
        if (facts && (!facts.priceLamports || facts.feeLamports > facts.priceLamports || (facts.mint && facts.mint !== USDC_MINT))) continue;
        entries.push({ task, agent, ...(facts && { paid: { worker: facts.worker, listing: facts.listing,
          price: String(facts.priceLamports), fee: String(facts.feeLamports), mint: facts.mint } }) });
        if (entries.length >= MAX_ENTRIES) break;
      }
      entries.reverse();
      const text = JSON.stringify({ version: 1, entries, checksum: digest(JSON.stringify(entries)) });
      if (Buffer.byteLength(text) > MAX_BYTES) return;
      writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
      saved = settledBy.size + settledFacts.size;
    } catch {
      try { unlinkSync(tmp); } catch { /* The folder may be read-only. */ }
    }
  }
  return { settledBy, settledFacts, save };
}
