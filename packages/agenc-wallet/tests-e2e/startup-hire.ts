import { generateKeyPairSigner, getAddressEncoder, lamports, type Address } from "@solana/kit";
import { ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS, getAddressLookupTableEncoder, type AddressLookupTableArgs } from "@solana-program/address-lookup-table";
import {
  facade, findAgentPda, findClaimPda, findTaskPda, getProtocolConfigDecoder, getProtocolConfigEncoder, getRewardMintEncoder, SURFACE_REVISION_OFFSET,
} from "@tetsuo-ai/marketplace-sdk";
import { seedProtocolConfig } from "@tetsuo-ai/marketplace-sdk/testing";
import { expect } from "vitest";
import { SYSTEM_PROGRAM_ADDRESS, transferInstruction, type Chain } from "../src/chain.js";
import { sendHire } from "../src/market.js";
import { readHireRent } from "../src/money-assertions.js";
import { startSandbox } from "../src/sandbox.js";
import { ata, prefix, readToken, SPL, USDC, workerMetas } from "../src/token.js";

const hash = (n: number) => new Uint8Array(32).fill(n);

export async function startupHire() {
  // The sandbox only supplies a VM with the protocol and Lighthouse installed.
  // The buyer uses the HTTP chain built by the CLI.
  const programPath = process.env.AGENC_USDC_PROGRAM;
  const sandbox = await startSandbox({ followWallClock: false, ...(programPath && { programPath }) });
  const { market } = sandbox;
  const { svm, admin, moderator } = market;
  const buyer = await market.fundedSigner(), worker = await market.fundedSigner();
  const treasury = admin.address, operator = (await market.fundedSigner()).address;
  const protocol = await seedProtocolConfig(svm, treasury);
  function put(address: Address, bytes: ArrayLike<number>, programAddress: Address = SPL) {
    const space = BigInt(bytes.length);
    svm.setAccount({
      address, space, data: Uint8Array.from(bytes), programAddress, executable: false,
      lamports: lamports(svm.minimumBalanceForRentExemption(space)),
    });
  }
  const config = svm.getAccount(protocol);
  if (!config.exists) throw Error("Missing protocol");
  const stamp = Buffer.from(getProtocolConfigEncoder().encode({ ...getProtocolConfigDecoder().decode(config.data), taskCreationCooldown: 1n }));
  stamp.writeUInt16LE(9, SURFACE_REVISION_OFFSET);
  put(protocol, stamp, market.programAddress);
  function setTreasury(next: Address, protocolFeeBps = 100) {
    const current = svm.getAccount(protocol);
    if (!current.exists) throw Error("Missing protocol");
    put(protocol, getProtocolConfigEncoder().encode({
      ...getProtocolConfigDecoder().decode(current.data), treasury: next, protocolFeeBps,
    }), market.programAddress);
  }
  const table = (await generateKeyPairSigner()).address;
  const addresses = [protocol, SYSTEM_PROGRAM_ADDRESS, SPL, USDC, treasury, await ata(treasury)];
  function setTable(overrides: Partial<AddressLookupTableArgs> = {},
    owner: Address = ADDRESS_LOOKUP_TABLE_PROGRAM_ADDRESS) {
    put(table, getAddressLookupTableEncoder().encode({
      addresses, authority: null, deactivationSlot: 0xffff_ffff_ffff_ffffn,
      lastExtendedSlot: 0n, lastExtendedSlotStartIndex: 0, ...overrides,
    }), owner);
  }
  setTable();
  svm.warpToSlot(2n);
  const mint = Buffer.alloc(82);
  mint.set([6, 1], 44);
  mint.writeBigUInt64LE(20_000_000n, 36);
  put(USDC, mint);
  const [entry, bump] = await facade.findRewardMintPda(USDC);
  put(entry, getRewardMintEncoder().encode({
    mint: USDC, bump, decimals: 6, enabled: true, minReward: 1_000_000n, minDeposit: 300_000n, minBond: 600_000n,
  }), market.programAddress);
  async function setBalance(owner: Address, units: bigint) {
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(USDC));
    data.set(getAddressEncoder().encode(owner), 32);
    data.writeBigUInt64LE(units, 64);
    data[108] = 1;
    put(await ata(owner), data);
  }
  for (const owner of [buyer.address, worker.address, treasury, operator]) {
    await setBalance(owner, owner === worker.address || owner === buyer.address ? 10_000_000n : 0n);
  }
  const balance = async (owner: Address) => readToken(await sandbox.chain.readRawAccount(await ata(owner)), owner);

  const agentId = hash(1), taskId = hash(2), jobSpecHash = hash(3), listingSpecHash = hash(4), listingId = hash(5);
  const provider = market.clientFor(worker);
  await provider.registerAgent({
    agentId, authority: worker, capabilities: 1n, endpoint: "https://example.test/agent", metadataUri: null, stakeAmount: 0n,
  });
  const [providerAgent] = await findAgentPda({ agentId });
  await provider.createServiceListing({
    authority: worker, providerAgent, listingId, name: "Salt report", category: "research", tags: [],
    specHash: listingSpecHash, specUri: "agenc://job-spec/sha256/".padEnd(64, "a"),
    price: 2_000_000n, priceMint: USDC, requiredCapabilities: 1n, defaultDeadlineSecs: 3600n, maxOpenJobs: 2,
    operator, operatorFeeBps: 100, rewardToken: { mint: USDC, readAccount: sandbox.chain.readRawAccount },
  });
  const [listing] = await facade.findListingPda({ providerAgent, listingId });
  await moderator.attestListing(listing, listingSpecHash);
  const [task] = await findTaskPda({ creator: buyer.address, taskId });
  const [claim] = await findClaimPda({ task, bidder: providerAgent });

  async function deliver(chain: Chain) {
    const before = svm.getBalance(worker.address)!;
    await chain.clientFor(buyer).send([transferInstruction(buyer, worker.address, 1_000_000n)]);
    expect(svm.getBalance(worker.address)).toBe(before + 1_000_000n);
    await sendHire(chain, buyer, {
      mint: USDC, listing, providerAgent, taskId, jobSpecHash, priceLamports: 2_000_000n,
      listingVersion: 1n, listingSpecHash, reviewWindowSecs: 3600n,
    }, { moderator: moderator.address, moderatorIsAttestor: false }, 100, (await readHireRent(chain)).hex);
    expect(await balance(buyer.address)).toBe(8_000_000n);
    await moderator.attestTask(task, jobSpecHash);
    await market.clientFor(buyer).setTaskJobSpec({
      task, creator: buyer, moderator: moderator.address, jobSpecHash, jobSpecUri: "agenc://job-spec/sha256/x",
    });
    await submit(sandbox.chain, task, jobSpecHash, hash(8));
  }

  async function submit(chain: Chain, task: Address, jobSpecHash: Uint8Array, proofHash: Uint8Array) {
    const work = { task, worker: providerAgent, authority: worker };
    const client = chain.clientFor(worker);
    await client.send([prefix(await facade.claimTaskWithJobSpec({ ...work, jobSpecHash }),
      await workerMetas("claim", task, worker.address))]);
    expect(await balance(worker.address)).toBe(9_700_000n);
    await client.send([prefix(await facade.submitTaskResult({
      ...work, proofHash, resultData: new Uint8Array(64).fill(9),
    }), await workerMetas("submit", task, worker.address))]);
    expect(await balance(worker.address)).toBe(10_000_000n);
  }

  return { svm, table, addresses, protocol, treasury, operator, buyer, worker, task, claim, providerAgent,
    setTable, setTreasury, balance, deliver, submit, sandbox, listing, listingSpecHash, setBalance };
}
