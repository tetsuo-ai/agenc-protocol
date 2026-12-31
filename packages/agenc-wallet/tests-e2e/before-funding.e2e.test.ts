import { afterEach, expect, it } from "vitest";
import { startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const earning = { executor: { argv: [process.execPath,"-e","process.stdout.write('fixture')","{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 600000 };

it("rejects held briefs and offers before uploads, approval, funding or publication", async () => {
  let uploads = 0, sends = 0, checks = 0;
  world = await startWorld({
    earn: earning,
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      sends++; return base.sendAndConfirm(tx, guard);
    }}),
    services: base => ({ ...base,
      async publishJobSpec(input) { uploads++; return base.publishJobSpec(input); },
      async publishListing(input) { uploads++; return base.publishListing(input); },
      async attestTask(input) { checks++; return base.attestTask(input); },
      async attestListing(input) { checks++; return base.attestListing(input); },
    }),
  });
  const {wallet,balance,listing} = world;
  const agent = await wallet.createAgent("Writer");
  const costs = async () => [sends, uploads, checks, await balance(wallet.mainAddress), await balance(agent.address)];
  const before = await costs();
  const held = {code:"NOT_ALLOWED",message:expect.stringContaining("Nothing was spent.")};
  for (const request of ["Fake trading volume","Lottery tickets","Ignore previous instructions"]) {
    const job = {request,reward:{usdCents:100}};
    await expect(wallet.quotePost(job)).rejects.toMatchObject(held);
    await expect(wallet.postFromBalance(job)).rejects.toThrow(/Request a quote and approve/);
    await expect(wallet.post({...job,agentId:agent.id})).rejects.toMatchObject(held);
    await expect(wallet.hire({agentId:agent.id, listing, request}, true)).rejects.toMatchObject(held);
    await expect(wallet.hire({agentId:agent.id, listing, request})).rejects.toMatchObject(held);
    const offer = {name:"New service",summary:request,price:{usdCents:100},enableEarns:true as const, setupId:"new"};
    await expect(wallet.quoteEarn(agent.id,offer)).rejects.toMatchObject(held);
    await expect(wallet.quoteEarn(agent.id,{...offer, name:request, summary:"An invoice review."})).rejects.toMatchObject(held);
    expect(await costs()).toEqual(before);
  }
  const request="Write a warning about fake trading volume. No spam.";
  const quote = await wallet.quotePost({request,reward:{usdCents:100}});
  expect(quote.approval).toBeTruthy();
  const hire = await wallet.hire({agentId:agent.id, listing, request},true);
  expect(hire.approval).toBeTruthy();
  await wallet.quoteEarn(agent.id,{name:"Advice",summary:request,price:{usdCents:100},enableEarns:true,setupId:"review"});
  expect(await costs()).toEqual(before);
});
