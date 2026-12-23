import { expect, it, vi } from "vitest";
import { address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, findProtocolConfigPda,
  getTaskEncoder, getTaskDecoder, getAgentRegistrationEncoder, getAgentRegistrationDecoder,
  getProtocolConfigEncoder, getProtocolConfigDecoder } from "@tetsuo-ai/marketplace-sdk";
import { AGENT_METHODS } from "../src/client/protocol.js";
import { USDC_MINT } from "../src/client/format.js";
import type { ReviewQuote } from "../src/client/reviews.js";
import type { JobRecord } from "../src/store.js";
import { boundPostPayees } from "../src/bound-post.js";
import { sendApproval } from "../src/market.js";
import type { Chain } from "../src/chain.js";

const key = (n: number) => address(String(n).repeat(44));
const main = key(2), workerAuthority = key(3), treasury = key(4), provider = key(5), listing = key(6), task = key(7);
const binding = { main, workerAuthority, treasury, provider, task, jobSpecHash: "a".repeat(64), expiresAt: 51000 };
const job = { role: "buying", payer: "main", kind: "request", agentId: "", mint: USDC_MINT, priceLamports: "1000000", task,
  providerAgent: provider, listing: "", jobSpecHashHex: binding.jobSpecHash, terms: { listingDurationSecs: null,
    reviewWindowSecs: 86400, eligibility: { minReputation: 0, requiredCapabilities: "1" } } } as unknown as JobRecord;
const quote = { payer: main, reviewEndsAt: 91000, submissionBound: true, submissionCount: 1, canPay: true,
  fee: { mint: null, lamports: "55000" } } as unknown as ReviewQuote;
const host = { main, network: "mainnet", payer: main, now: 1000, child: false };

it("leaves the bound method out of the agent API and returns exactly two pinned payees", () => {
  expect(AGENT_METHODS).not.toContain("jobs.approveBoundPost");
  expect(boundPostPayees(binding, job, quote, host)).toEqual({ workerAuthority, treasury });
});

it("refuses other terms, wrong payer, changed task or provider, changed claim and stale owner reviews", () => {
  for (const patch of [{main: provider}, {provider: main}, {task: provider}, {listing: provider}, {jobSpecHash: "b".repeat(64)},
    {expiresAt: 999}, {expiresAt: 91001}, {workerAuthority: main}, {treasury: workerAuthority}, {treasury: "invalid"}])
    expect(() => boundPostPayees({...binding, ...patch}, job, quote, host)).toThrow();
  for (const patch of [{priceLamports: "1000001"}, {mint: key(6)}, {kind: "hire"}, {agentId: "unrelated"}, {listing}, {providerAgent: main}, {payer: "agent"}, {role: "working"}])
    expect(() => boundPostPayees(binding, {...job, ...patch} as JobRecord, quote, host)).toThrow();
  for (const patch of [{payer: provider}, {submissionCount: 2}, {canPay: null}, {fee: {mint:null,lamports:"55001"}}])
    expect(() => boundPostPayees(binding, job, {...quote, ...patch} as ReviewQuote, host)).toThrow();
  for (const patch of [{network: "devnet"}, {payer: provider}, {child: true}])
    expect(() => boundPostPayees(binding, job, quote, {...host, ...patch})).toThrow();
});

it.each(["worker", "treasury", "operator", "referrer"])("rejects a changed %s in the final market read before any signing client", async change => {
  const zero = new Uint8Array(4096);
  const [config] = await findProtocolConfigPda();
  const data = new Map([
    [task, getTaskEncoder().encode({ ...getTaskDecoder().decode(zero),
      ...(change === "operator" && { operator: listing, operatorFeeBps: 1 }),
      ...(change === "referrer" && { referrer: listing, referrerFeeBps: 1 }) })],
    [provider, getAgentRegistrationEncoder().encode({ ...getAgentRegistrationDecoder().decode(zero),
      authority: change === "worker" ? listing : workerAuthority })],
    [config, getProtocolConfigEncoder().encode({ ...getProtocolConfigDecoder().decode(zero),
      treasury: change === "treasury" ? listing : treasury })],
  ]);
  const clientFor = vi.fn(() => { throw Error("Unexpected signing client"); });
  const read = async (account: typeof task) => ({ owner: AGENC_COORDINATION_PROGRAM_ADDRESS, executable: false, lamports: 1n, data: data.get(account) ?? new Uint8Array() });
  const chain = { clientFor, clusterTime: async () => 1, readAccountInfo: read, readRawAccount: read } as unknown as Chain;
  // No signer exists in this fixture. The guard must fail before one would be used.
  await expect(sendApproval(chain, undefined as never, task, provider, quote, boundPostPayees(binding, job, quote, host)))
    .rejects.toMatchObject({ code: "PRICE_CHANGED" });
  expect(clientFor).not.toHaveBeenCalled();
});
