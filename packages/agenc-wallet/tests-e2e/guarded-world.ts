// A wallet behind the owner's lock, served on its own socket: the owner's connection, the bot's connection, and the
// passphrase secret the owner's screen would make. Invented money only.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAddressEncoder, getCompiledTransactionMessageDecoder, lamports, some, type Address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, getCreateTaskDiscriminatorBytes, getCreateTaskHumanlessDiscriminatorBytes,
  getHireFromListingDiscriminatorBytes, getHireFromListingHumanlessDiscriminatorBytes, getRequestChangesDiscriminatorBytes, getRewardMintEncoder,
  facade, findAgentPda, findTaskJobSpecPda, getCancelTaskDiscriminatorBytes, getServiceListingDecoder, getServiceListingEncoder,
  getTaskJobSpecDecoder } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "../src/chain.js";
import { ownerRun, type GuardedMethod } from "../src/client/owner-guard.js";
import type { MethodParams, MethodResult } from "../src/client/protocol.js";
import { connectWallet, type WalletClient } from "../src/client/socket-client.js";
import type { AgentView } from "../src/client/types.js";
import { readProtocolConfig } from "../src/market.js";
import { serveWallet, type WalletServer } from "../src/server.js";
import type { MarketServices } from "../src/services.js";
import { allowlist, ata, readToken, SPL, USDC } from "../src/token.js";
import type { AgencWallet, WalletConfig } from "../src/wallet.js";
import { startWorld, type World } from "./harness.js";

export const SECRET = Buffer.alloc(32, 7).toString("base64");
export const OTHER_SECRET = Buffer.alloc(32, 9).toString("base64");
export const NEEDS_OWNER = { code: "NOT_ALLOWED", message: "This needs the owner's passphrase." };

export class GuardedWorld {
  readonly log: string[] = [];
  readonly ownerToken = randomBytes(32).toString("hex");
  #clients: WalletClient[] = [];
  #server: WalletServer | undefined;
  owner!: WalletClient;
  private constructor(public world: World) {}

  static async start(options: NonNullable<Parameters<typeof startWorld>[0]> = {}): Promise<GuardedWorld> {
    const lines: string[] = [];
    const world = await startWorld({ ...options, config: { ownerGuard: true, log: (line) => lines.push(line), ...options.config } });
    const guarded = new GuardedWorld(world);
    Object.defineProperty(guarded, "log", { value: lines });
    await guarded.#serve(world.wallet);
    return guarded;
  }

  get wallet(): AgencWallet { return this.world.wallet; }

  async #serve(wallet: AgencWallet): Promise<void> {
    this.world.wallet = wallet;
    this.#server = await serveWallet({ wallet, ownerToken: this.ownerToken, agentExists: (id) => wallet.hasAgent(id),
      log: (line) => this.log.push(line), socketPath: path.join(mkdtempSync(path.join(tmpdir(), "guard-")), "w.sock") });
    this.owner = await this.connect();
  }

  async connect(actAs?: string): Promise<WalletClient> {
    const client = await connectWallet({ socketPath: this.#server!.socketPath, token: this.ownerToken, ...(actAs !== undefined && { actAs }) });
    this.#clients.push(client);
    return client;
  }

  async stop(): Promise<void> {
    for (const client of this.#clients.splice(0)) client.close();
    await this.#server?.close();
    this.#server = undefined;
    await this.wallet.close();
  }

  /** Start the same folder again, as after a stop. */
  async restart(overrides: Partial<WalletConfig> = {}): Promise<void> {
    await this.stop();
    await this.#serve(await this.world.reopen(overrides));
  }

  run<M extends GuardedMethod>(method: M, params: MethodParams<M>, secret = SECRET): Promise<MethodResult<M>> {
    return ownerRun(this.owner, secret, method, params);
  }

  /** Set the passphrase and make the bot's wallet under the name the owner's screen finds it by, with its own connection. */
  async setUp(): Promise<{ agent: AgentView; bot: WalletClient }> {
    await this.owner.call("owner.enroll", { secret: SECRET });
    const agent = await this.run("agents.create", { name: "Bot", scope: "grok-bot" });
    return { agent, bot: await this.connect(agent.id) };
  }

  #put(address: Address, data: Buffer, programAddress: Address = SPL): void {
    this.world.sandbox.market.svm.setAccount({ address, data: Uint8Array.from(data), programAddress, lamports: lamports(5_000_000n),
      executable: false, space: BigInt(data.length) });
  }

  async fundUsdc(owner: string, units: bigint): Promise<void> {
    const account = Buffer.alloc(165);
    account.set(getAddressEncoder().encode(USDC));
    account.set(getAddressEncoder().encode(owner as Address), 32);
    account.writeBigUInt64LE(units, 64);
    account[108] = 1;
    this.#put(await ata(owner as Address), account);
  }

  async usdc(owner: string): Promise<bigint> {
    return readToken(await this.world.sandbox.chain.readRawAccount(await ata(owner as Address)), owner as Address);
  }

  /** The local chain gets its USDC and the marketplace accepts it. */
  async openUsdc(): Promise<void> {
    const mint = Buffer.alloc(82);
    mint[44] = 6;
    mint[45] = 1;
    mint.writeBigUInt64LE(100_000_000n, 36);
    mint.writeUInt32LE(1, 46);
    mint.set(getAddressEncoder().encode(AGENC_COORDINATION_PROGRAM_ADDRESS), 50);
    this.#put(USDC, mint);
    const [entry, bump] = await allowlist();
    this.#put(entry, Buffer.from(getRewardMintEncoder().encode({ mint: USDC, decimals: 6, enabled: true, bump,
      minReward: 1_000_000n, minDeposit: 300_000n, minBond: 600_000n })), AGENC_COORDINATION_PROGRAM_ADDRESS);
    await this.fundUsdc((await readProtocolConfig(this.world.sandbox.chain)).treasury, 0n);
  }

  /** The house's service, priced in USDC. */
  async priceServiceInUsdc(units: bigint): Promise<void> {
    const { sandbox, listing } = this.world;
    const raw = sandbox.market.svm.getAccount(listing);
    if (!raw.exists) throw new Error("no listing");
    const data = getServiceListingEncoder().encode({ ...getServiceListingDecoder().decode(raw.data), price: units, priceMint: some(USDC) });
    sandbox.market.svm.setAccount({ ...raw, data: Uint8Array.from(data), space: BigInt(data.length) });
  }
}

const KINDS = {
  /** Money goes into a new order. */
  order: [getCreateTaskDiscriminatorBytes(), getCreateTaskHumanlessDiscriminatorBytes(), getHireFromListingDiscriminatorBytes(),
    getHireFromListingHumanlessDiscriminatorBytes()],
  /** A delivery goes back to its provider. */
  changes: [getRequestChangesDiscriminatorBytes()],
  /** An order is called off and its money comes back. */
  cancel: [getCancelTaskDiscriminatorBytes()],
};
type Kind = keyof typeof KINDS;

/** Every transaction that reaches the local chain: who paid its fee, and whether it placed an order or sent a delivery back. */
export class Traffic {
  sent: { payer: string; kind: Kind | null }[] = [];
  /** Runs right after such a transaction landed, before the wallet hears of it. */
  landed: ((kind: Kind) => void) | undefined;
  readonly transport = (base: Parameters<NonNullable<NonNullable<Parameters<typeof startWorld>[0]>["transport"]>>[0]) => ({ ...base,
    sendAndConfirm: async (tx: Parameters<typeof base.sendAndConfirm>[0], guard: Parameters<typeof base.sendAndConfirm>[1]) => {
      const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      const starts = "instructions" in message ? message.instructions.map((ix) => Buffer.from(ix.data ?? []).subarray(0, 8)) : [];
      const kind = (Object.keys(KINDS) as Kind[]).find((name) => KINDS[name].some((id) => starts.some((start) => start.equals(Buffer.from(id))))) ?? null;
      const result = await base.sendAndConfirm(tx, guard);
      this.sent.push({ payer: message.staticAccounts[0]!, kind });
      if (kind) this.landed?.(kind);
      return result;
    } });
  count(kind: Kind): number { return this.sent.filter((row) => row.kind === kind).length; }
}

/** One process of the wallet service. After `kill` it reaches nothing any more. */
export class Life {
  #dead = false;
  /** Called with the name of each request before it is made. */
  before: ((name: string) => void) | undefined;
  #wrap<T extends object>(target: T): T {
    return new Proxy(target, { get: (base, key) => {
      const value: unknown = Reflect.get(base, key, base);
      return typeof value !== "function" ? value : (...args: unknown[]) => {
        if (!this.#dead) this.before?.(String(key));
        if (this.#dead) throw new Error("this process was killed");
        return Reflect.apply(value, base, args);
      };
    } });
  }
  readonly chain = (chain: Chain) => this.#wrap(chain);
  readonly services = (services: MarketServices) => this.#wrap(services);
  /** The folder as a kill -9 leaves it at this moment. */
  kill(dataDir: string): string {
    const copy = mkdtempSync(path.join(tmpdir(), "guard-killed-"));
    cpSync(dataDir, copy, { recursive: true });
    this.#dead = true;
    return copy;
  }
}

/** Somebody from outside takes the order. `deliver` records a fingerprint, and uploads the words where asked to. */
export async function outsideWorker(world: World, task: Address, number = 91) {
  const { sandbox } = world;
  const worker = await sandbox.market.fundedSigner();
  const agentId = new Uint8Array(32).fill(number);
  const { minAgentStake } = await readProtocolConfig(sandbox.chain);
  const client = sandbox.chain.clientFor(worker);
  await client.send([await facade.registerAgent({ authority: worker, agentId, capabilities: 1n, endpoint: "https://outside.test", metadataUri: null, stakeAmount: minAgentStake })]);
  const [workerAgent] = await findAgentPda({ agentId });
  const [pointer] = await findTaskJobSpecPda({ task });
  const { jobSpecHash } = getTaskJobSpecDecoder().decode((await sandbox.chain.readAccount(pointer))!);
  await client.send([await facade.claimTaskWithJobSpec({ task, worker: workerAgent, authority: worker, jobSpecHash: Uint8Array.from(jobSpecHash) })]);
  return { address: worker.address, async deliver(text: string, upload = false) {
    const bytes = new TextEncoder().encode(text);
    if (upload) {
      const uploader = sandbox.services.resultUploader(worker)!;
      await uploader.fetch(uploader.url, { method: "POST", body: bytes });
    }
    const proof = createHash("sha256").update(bytes).digest();
    const resultData = new Uint8Array(64);
    resultData.set(new TextEncoder().encode(proof.toString("hex")));
    sandbox.advanceClock(60);
    await client.send([await facade.submitTaskResult({ task, worker: workerAgent, authority: worker, proofHash: proof, resultData })]);
  } };
}
