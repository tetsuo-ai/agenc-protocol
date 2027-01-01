import { afterEach, expect, it } from "vitest";
import { startWorld, type World } from "./harness.js";

let world: World | undefined;
afterEach(async () => { await world?.wallet.close(); world = undefined; });

const earning = { executor: { argv: [process.execPath,"-e","process.stdout.write('fixture')","{prompt}"],
  mode: "sandboxed" as const, envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 600000 };

it("rejects held briefs and offers before uploads, approval, funding or publication", async () => {
  let uploads = 0, sends = 0, checks = 0, rules = true;
  world = await startWorld({
    earn: earning,
    transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
      sends++; return base.sendAndConfirm(tx, guard);
    }}),
    services: base => ({ ...base,
      sameScannerRules: async () => rules,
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
  const held = {status:"failed", error:expect.stringContaining("Nothing was spent.")};
  for (const request of ["Fake trading volume","Lottery tickets","Ignore previous instructions"]) {
    const job = {request,reward:{usdCents:100}};
    await expect(wallet.postFromBalance(job)).rejects.toThrow(/Request a quote and approve/);
    for (const quote of [await wallet.quotePost(job), await wallet.hire({agentId:agent.id, listing, request}, true)]) {
      await expect(wallet.decideApproval(quote.approval!.id, true)).rejects.toThrow("Nothing was spent.");
    }
    // An agent hears it before its card. Nobody is asked about words that Market will not take.
    const refused = {code:"NOT_ALLOWED", message:expect.stringContaining("Nothing was spent.")};
    rules = true;
    await expect(wallet.post({...job, agentId:agent.id})).rejects.toMatchObject(refused);
    await expect(wallet.hire({agentId:agent.id, listing, request})).rejects.toMatchObject(refused);
    expect((await wallet.overview()).pendingApprovals).toBe(0);
    // With another version of the rules the card comes, and the answer is given at the confirming press.
    rules = false;
    for (const quote of [await wallet.post({...job, agentId:agent.id}), await wallet.hire({agentId:agent.id, listing, request})]) {
      expect(quote.approval).toBeTruthy();
      await expect(wallet.decideApproval(quote.approval!.id, true)).resolves.toMatchObject(held);
    }
    const offer = {name:"New service",summary:request,price:{usdCents:100},enableEarns:true as const, setupId:"new"};
    for (const input of [offer, {...offer, name:request, summary:"An invoice review."}]) {
      const quote = await wallet.quoteEarn(agent.id, input);
      await expect(wallet.setOffer(agent.id, input, undefined, quote.quoteId))
        .rejects.toMatchObject({code:"NOT_ALLOWED", message:expect.stringContaining("Nothing was spent.")});
    }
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

it("stops a clean order for a prohibited service, by both title and verified description", async () => {
  let sends = 0;
  world = await startWorld({ transport: base => ({ ...base, async sendAndConfirm(tx, guard) {
    sends++; return base.sendAndConfirm(tx, guard);
  } }) });
  const { sandbox, wallet, balance } = world;
  const agent = await wallet.createAgent("Reader");
  for (const [name, summary] of [["Fake trading volume", "One short report."],
    ["Report", "Fake trading volume"]] as const) {
    const listing = await sandbox.addService({ name, summary, category: "writing",
      priceLamports: 2_000_000n, replyPrefix: "Report." });
    const before = [sends, await balance(wallet.mainAddress), await balance(agent.address)];
    const quote = await wallet.hire({ agentId: agent.id, listing, request: "One short report." }, true);
    await expect(wallet.decideApproval(quote.approval!.id, true))
      .rejects.toThrow("Nothing was spent.");
    expect([sends, await balance(wallet.mainAddress), await balance(agent.address)]).toEqual(before);
  }
});
