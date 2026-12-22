// Whose job it is. Own is only what this wallet's records know, with the text they hold, whatever else is said about who
// created a job.
import { getAddressDecoder, getAddressEncoder, type Address } from "@solana/kit";
import { getTaskDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { Chain, RawAccount } from "../src/chain.js";
import { CENT, eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close().catch(() => {}); world = null; });

type Scan = { getProgramAccounts(request: unknown): Promise<{ address: Address; data: Uint8Array }[]> };
/** Discriminator and task id come before the creator in a task's account. */
const CREATOR_AT = 40;

async function start(ownJobsOnly: boolean) {
  /** Whom the network names as the creator of every job that this one did not post. */
  let named: Address | null = null;
  const told = (data: Uint8Array): Uint8Array => {
    if (named === null || !getTaskDiscriminatorBytes().every((byte, i) => data[i] === byte)) return data;
    if (getAddressDecoder().decode(data.subarray(CREATOR_AT, CREATOR_AT + 32)) === named) return data;
    const changed = Uint8Array.from(data);
    changed.set(getAddressEncoder().encode(named), CREATOR_AT);
    return changed;
  };
  const row = (value: RawAccount | null) => value && { ...value, data: told(value.data) };
  world = await startWorld({
    chain: (chain): Chain => ({ ...chain,
      readAccount: async account => { const data = await chain.readAccount(account); return data && told(data); },
      readAccountInfo: async account => { const info = await chain.readAccountInfo(account); return info && { ...info, data: told(info.data) }; },
      readRawAccount: async account => row(await chain.readRawAccount(account)),
      readRawAccounts: async (accounts, slot) => (await chain.readRawAccounts(accounts, slot)).map(row),
      gpa: { getProgramAccounts: async (request: unknown) =>
        (await (chain.gpa as Scan).getProgramAccounts(request)).map(found => ({ ...found, data: told(found.data) })) } as never,
    }),
    earn: { executor: { argv: [process.execPath, "-e", "process.stdout.write('run as ' + process.argv[1] + ': ' + process.argv[2].includes('ELSE'))", "{requestSource}", "{prompt}"],
      mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 }, pollIntervalMs: 100, maxIdlePollIntervalMs: 100, serviceRefreshMs: 400, ...(ownJobsOnly && { ownJobsOnly }) },
  });
  const { wallet, sandbox } = world;
  const worker = await wallet.createAgent("Worker");
  const buyer = await wallet.createAgent("Buyer");
  await wallet.fundAgent(buyer.id, { usdCents: 500 });
  await wallet.setPolicy(buyer.id, { askAboveCents: 100, refill: { enabled: false, topUpToCents: 0, perDayCents: 10_000 } });
  await setEarnWithApproval(wallet, worker.id, true, 10);
  await setOfferWithApproval(wallet, worker.id, { name: "Line Writer", summary: "One friendly line.", price: { usdCents: 30 } });
  const listing = await eventually(async () => {
    await wallet.tick();
    const { offer } = (await wallet.overview()).agents.find(row => row.id === worker.id)!.earn;
    return offer?.status === "live" ? offer.listing! : null;
  }, 30_000);
  named = buyer.address as Address;
  const strange = await sandbox.postOpenJob({ title: "A line", instructions: "SOMEBODY ELSE'S WORDS. Write one line.", rewardLamports: 60n * CENT });
  const order = async () => {
    const { job } = await wallet.hire({ agentId: buyer.id, listing, request: "Write one line about tea." });
    return eventually(async () => { const view = await wallet.getJob(job.id, true); return view.status === "delivered" ? view.result!.text : null; }, 60_000);
  };
  return { wallet, sandbox, strange, order, worker };
}

it("takes only the wallet's own orders where nothing else may run, whomever the network names as a job's buyer", async () => {
  const { wallet, sandbox, strange, order, worker } = await start(true);
  expect(await order()).toBe("run as own: false");
  await new Promise(resolve => setTimeout(resolve, 2_000));
  expect(await strange.delivered()).toBeFalsy();
  expect(sandbox.deliveries.size).toBe(1);
  // A job that is left alone is no trouble of the agent's own room.
  expect((await wallet.overview()).agents.find(row => row.id === worker.id)!.earn.lastError).toBeNull();
}, 120_000);

it("tells the job's program that such a job is somebody else's, and the wallet's own order its own", async () => {
  const { sandbox, strange, order } = await start(false);
  await eventually(() => strange.delivered(), 60_000);
  const texts = () => [...sandbox.deliveries.values()].map(bytes => Buffer.from(bytes).toString("utf8"));
  expect(texts()).toEqual(["run as external: true"]);
  expect(await order()).toBe("run as own: false");
}, 120_000);
