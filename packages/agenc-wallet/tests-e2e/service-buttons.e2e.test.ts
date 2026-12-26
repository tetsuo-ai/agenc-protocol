import { expect, it } from "vitest";
import {
  address, compileTransaction, decompileTransactionMessage, getCompiledTransactionMessageDecoder, getTransactionDecoder,
  getTransactionEncoder, partiallySignTransaction,
} from "@solana/kit";
import {
  findProtocolConfigPda, getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction,
  SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET,
} from "@tetsuo-ai/marketplace-sdk";
import { createRpcChain } from "../src/chain.js";
import { eventually, startWorld } from "./harness.js";
import { vmRpc } from "./startup-rpc.js";
import { networkClock } from "./button-network.js";

it("times registration, offering, editing, pausing and resuming at 150 ms", async () => {
  const net = networkClock();
  const world = await startWorld({ earn: {
    executor: { argv: [process.execPath, "-e", "", "{prompt}"], mode: "sandboxed", envAllowlist: [], timeoutMs: 30000 }, pollIntervalMs: 60_000,
  } });
  const { sandbox } = world, { svm, moderator } = sandbox.market;
  const agent = await world.wallet.createAgent("Seller");
  await world.wallet.close();
  sandbox.fund(address(agent.address), 500_000_000n);
  const [protocol] = await findProtocolConfigPda();
  const config = svm.getAccount(protocol);
  if (!config.exists) throw Error("No protocol");
  const data = Buffer.from(config.data);
  data.writeUInt16LE(SURFACE_REVISION_CURRENT, SURFACE_REVISION_OFFSET);
  svm.setAccount({ ...config, data: Uint8Array.from(data) });
  const rpc = vmRpc(svm);
  let outside = false;
  const chain = createRpcChain({ network: "localnet", rpcUrl: "https://rpc.invalid", minRequestGapMs: 0,
    transport: async ({ payload }) => {
      const request = payload as Parameters<typeof rpc.respond>[0];
      if (!outside) await net.request(request.method);
      const result = request.method === "getEpochInfo" ? { blockHeight: 100, absoluteSlot: 1, epoch: 0, slotIndex: 0, slotsInEpoch: 432_000 }
        : request.method === "isBlockhashValid" ? { context: { slot: 1 }, value: true } : rpc.respond(request);
      if (!outside) net.reply(request.method, request.params?.[0], result);
      return { jsonrpc: "2.0", id: request.id, result } as never;
    } });
  const wallet = await world.reopen({ chain, services: {
    ...sandbox.services,
    trustedModerators: async () => [moderator.address],
    async publishListing(input) {
      await net.request("publish");
      return sandbox.services.publishListing(input);
    },
    async attestListing(input) {
      await net.request("attest");
      const payment = await sandbox.services.attestListing(input);
      if (!payment || !input.computeBudget) return payment;
      const tx = getTransactionDecoder().decode(payment.transaction);
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0 || msg.addressTableLookups?.length) throw Error("Unexpected moderation packet");
      const body = decompileTransactionMessage(msg);
      outside = true;
      try {
        const budget = await chain.computeBudgetFor!(input.payer, body.instructions);
        const priced = compileTransaction({ ...body, instructions: [
          getSetComputeUnitLimitInstruction(budget.computeUnitLimit),
          getSetComputeUnitPriceInstruction(budget.computeUnitPrice), ...body.instructions,
        ] } as Parameters<typeof compileTransaction>[0]);
        return { ...payment, transaction: Uint8Array.from(getTransactionEncoder().encode(await partiallySignTransaction([moderator.signer.keyPair], priced))) };
      } finally { outside = false; }
    },
  } });
  try {
    const { id } = agent;
    const enable = await wallet.quoteEarn(id, undefined, undefined, 10, true);
    await net.press("Register", async () => {
      await wallet.setEarn(id, true, 10, enable.quoteId);
      await eventually(async () => net.confirmed.size >= 1);
    });
    await new Promise(resolve => setTimeout(resolve, 750));
    const service = { name: "Line Writer", summary: "One friendly line about anything you name.", price: { usdCents: 30 } };
    const offer = async (label: string, input: typeof service, edit?: string) => {
      const quote = await wallet.quoteEarn(id, input, edit, undefined, true);
      return net.press(label, () => wallet.setOffer(id, input, edit, quote.quoteId));
    };
    const added = await offer("Offer", service);
    const item = added.earn.offers![0]!;
    expect(item.listed).toBe(true);
    const changed = { ...service, price: { usdCents: 40 } };
    await offer("Edit", changed, item.id);
    await net.press("Pause", () => wallet.setOffer(id, null, item.id));
    await offer("Resume", changed, item.id);
  } finally { await wallet.close(); }
}, 120_000);
