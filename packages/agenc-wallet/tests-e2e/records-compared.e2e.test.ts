// Once after each start a wallet behind the owner's lock compares its records with the chain. In the first test nothing came back
// older: a step of the wallet itself is signed and lands while the network still thinks about the question.
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AccountRole, type Address } from "@solana/kit";
import { afterEach, expect, it } from "vitest";
import type { AgencWallet } from "../src/wallet.js";
import { buyingWorld, limitsFor } from "./standing-world.js";

let live: AgencWallet | undefined;
afterEach(async () => { await live?.close(); live = undefined; });

it("keeps the limits on when a step of its own lands while its records are compared with the chain", async () => {
  const { world, wallet, id } = await buyingWorld({ config: { ownerGuard: true } });
  await wallet.tick();
  await wallet.setLimits(id, await limitsFor(world, { buy: { perOrderCents: 100 } }));
  const outside = await wallet.post({ agentId: id, request: "Write a line about rain.", idempotencyKey: "one", reward: { usdCents: 300 } });
  expect(outside.approval).toMatchObject({ outsideLimits: expect.stringMatching(/The limits allow/) });
  world.sandbox.advanceClock(300);
  await wallet.close();
  let asked!: () => void, answer!: () => void;
  const isAsked = new Promise<void>(resolve => { asked = resolve; }), mayAnswer = new Promise<void>(resolve => { answer = resolve; });
  const chain = new Proxy(world.sandbox.chain, { get: (target, key) => {
    const value = Reflect.get(target, key, target) as unknown;
    if (key === "recentSignatures") return async (...args: unknown[]) => { asked(); await mayAnswer; return (value as (...args: unknown[]) => unknown).apply(target, args); };
    return typeof value === "function" ? value.bind(target) : value;
  } });
  live = await world.reopen({ chain });
  const pass = live.tick();
  await isAsked;
  // The owner's yes from before the start goes out now.
  expect((await live.decideApproval(outside.approval!.id, true)).status).toBe("waiting");
  answer();
  await pass;
  await live.tick();
  expect(await live.limits(id)).toMatchObject({ state: "on" });
}, 60_000);

it.each([[0, true], [12, true], [45, true], [45, false]])("compares them past %i newer payments of others (orders missing: %s)", async (payments, missing) => {
  const { world, wallet, id, address } = await buyingWorld({ config: { ownerGuard: true } });
  live = wallet;
  const { sandbox, listing } = world;
  await wallet.tick();
  await wallet.setLimits(id, await limitsFor(world, { work: null, buy: { orders: 2, perOrderCents: 100, totalCents: 100, payAlone: false } }));
  sandbox.advanceClock(300);
  const alone = async (request: string) => (await live!.hire({ agentId: id, listing, request })).approval === null;
  if (!missing) expect(await alone("Order one.")).toBe(true);
  const older = path.join(mkdtempSync(path.join(tmpdir(), "records-compared-")), "wallet");
  const keep = () => cpSync(world.dataDir, older, { recursive: true, filter: file => !/service-lock|service\.lock/.test(file) });
  if (missing) { keep(); expect([await alone("Order one."), await alone("Order two."), await alone("Order three.")]).toEqual([true, true, false]); }
  const other = await sandbox.market.fundedSigner(), client = sandbox.chain.clientFor(other), data = new Uint8Array(12);
  data[0] = 2; data[4] = 1;
  for (let n = 0; n < payments; n += 1) {
    sandbox.market.expireBlockhash();
    await client.send([{ programAddress: "11111111111111111111111111111111" as Address, data,
      accounts: [{ address: other.address, role: AccountRole.WRITABLE_SIGNER, signer: other }, { address, role: AccountRole.WRITABLE }] } as never]);
  }
  await wallet.close();
  if (!missing) keep();
  live = await world.reopen({ dataDir: older });
  for (let passes = 0; passes < 4; passes += 1) await live.tick();
  expect((await live.limits(id)).state).toBe(missing ? "off" : "on");
  expect(await alone("One more order.")).toBe(!missing);
}, 90_000);
