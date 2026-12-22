// A service or an agent that the marketplace shows as retired: nothing undoes that, so one answer is not enough for it, and a
// new listing in the place of a retired one costs its deposit once in a day.
import type { Address } from "@solana/kit";
import {
  getAgentRegistrationDecoder, getAgentRegistrationDiscriminatorBytes, getAgentRegistrationEncoder,
  getServiceListingDecoder, getServiceListingDiscriminatorBytes, getServiceListingEncoder,
} from "@tetsuo-ai/marketplace-sdk";
import { afterEach, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import type { EarnOptions } from "../src/earn.js";
import { eventually, setEarnWithApproval, setOfferWithApproval, startWorld, type World } from "./harness.js";

let world: World | null = null;
afterEach(async () => { await world?.wallet.close(); world = null; });

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RETIRED = 2;
const earn: EarnOptions = { pollIntervalMs: 150,
  executor: { argv: [process.execPath, "-e", "process.stdout.write('done')", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30_000 } };
const LINES = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };
const is = (data: Uint8Array, kind: ArrayLike<number>) => Array.from(kind).every((byte, index) => data[index] === byte);

/** The next `times` answers about a service, or about the seller, call it retired. */
async function seller() {
  const said = { service: 0, agent: 0 }, listings = new Set<string>();
  const say = <T extends Uint8Array | null>(account: Address, data: T): T => {
    if (data === null) return data;
    if (is(data, getServiceListingDiscriminatorBytes())) {
      const row = getServiceListingDecoder().decode(data);
      if (row.name[0] !== LINES.name.charCodeAt(0)) return data;
      listings.add(account);
      if (said.service > 0) { said.service -= 1; return Uint8Array.from(getServiceListingEncoder().encode({ ...row, state: RETIRED })) as unknown as T; }
    } else if (is(data, getAgentRegistrationDiscriminatorBytes()) && said.agent > 0) {
      said.agent -= 1;
      return Uint8Array.from(getAgentRegistrationEncoder().encode({ ...getAgentRegistrationDecoder().decode(data), reserved: new TextEncoder().encode("RETD") })) as unknown as T;
    }
    return data;
  };
  world = await startWorld({ earn, chain: (base: Chain): Chain => new Proxy(base, { get(target, name) {
    if (name === "readAccount") return async (key: Address) => say(key, await target.readAccount(key));
    if (name === "readRawAccount" || name === "readAccountInfo") return async (key: Address) => { const row = await target[name](key); return row && { ...row, data: say(key, row.data) }; };
    if (name === "readRawAccounts") return async (keys: Address[], slot?: number) => (await target.readRawAccounts(keys, slot)).map((row, i) => row && { ...row, data: say(keys[i]!, row.data) });
    const value = Reflect.get(target, name, target) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  } }) });
  const { wallet, sandbox, clock } = world;
  const agent = await wallet.createAgent("Seller");
  await wallet.fundAgent(agent.id, { lamports: "900000000" });
  await setEarnWithApproval(wallet, agent.id, true, 10);
  await setOfferWithApproval(wallet, agent.id, LINES);
  const earning = async () => (await wallet.overview()).agents.find(entry => entry.id === agent.id)!.earn;
  const offer = async () => (await earning()).offers[0]!;
  const pass = async (ms: number) => { clock.now += ms; sandbox.advanceClock(Math.round(ms / 1000)); await wallet.tick(); };
  const live = () => eventually(async () => { await pass(1_000); return (await offer()).status === "live"; }, 30_000);
  await live();
  return { agent, said, listings, earning, offer, pass, live, balance: () => world!.balance(agent.address) };
}

it("makes a new listing once in a day for a service the marketplace goes on calling retired, and says so", async () => {
  const { said, listings, offer, pass, live, balance } = await seller();
  const first = (await offer()).listing, before = await balance();
  said.service = Infinity;
  for (let round = 0; round < 10; round += 1) await pass(3 * MINUTE);
  const spent = before - await balance();
  expect(await offer()).toMatchObject({ status: "problem", statusText: "The marketplace says this service was taken off for good. Offer it again if you still want it." });
  // One deposit and one safety check: the same when it goes on for hours.
  expect(listings.size).toBe(2);
  expect(spent).toBeGreaterThan(0n);
  for (let round = 0; round < 10; round += 1) await pass(60 * MINUTE);
  expect(before - await balance()).toBe(spent);
  await pass(DAY);
  await pass(3 * MINUTE);
  expect(listings.size).toBe(3);
  said.service = 0;
  await live();
  expect((await offer()).listing).not.toBe(first);
}, 120_000);

it("keeps the listing when only one answer calls it retired", async () => {
  const { said, listings, offer, pass, live } = await seller();
  const { listing } = await offer();
  said.service = 1;
  await pass(3 * MINUTE);
  expect(said.service).toBe(0);
  await live();
  expect([(await offer()).listing, listings.size]).toEqual([listing, 1]);
}, 60_000);

it("stops an agent for good only when the marketplace says twice that it is retired", async () => {
  const { said, earning, pass, live } = await seller();
  said.agent = 1;
  await pass(3 * MINUTE);
  expect(said.agent).toBe(0);
  await live();
  expect(await earning()).toMatchObject({ enabled: true, retired: false });
  said.agent = Infinity;
  await pass(3 * MINUTE);
  expect(await earning()).toMatchObject({ enabled: false, retired: true });
}, 60_000);
