#!/usr/bin/env node
import { DEFAULT_OUTPUT_AGREEMENT, outputAgreementCriterion } from "./client/job-exchange.js";
import { earnOptions, standInUrl, type Bootstrap } from "./earn-bootstrap.js";
import { ownerGuarded, takeSecret } from "./owner-guard.js";
/**
 * Run the wallet as a local service.
 *
 * - `init`   save a standalone unlock credential in the OS credential store.
 * - `provision` create a vault for a background host using its private stdin.
 * - `serve`  open the wallet and serve it on a local socket until stopped.
 *            Credentials come from stdin or the OS credential store.
 * - `status` print the balances and agents of a running service.
 *
 * A desktop host starts `serve` as a child process, writes the bootstrap line
 * to its stdin, and keeps that pipe open: when the pipe closes, the service
 * stops. The service therefore never outlives the app that owns the keys'
 * unlock secret.
 *
 * With `--unlock-socket` the person's service manager starts `serve` instead,
 * so it keeps running when the app closes. It then starts locked, holding
 * nothing, until the app hands it the same line over that private socket
 * (`client/unlock.ts`); it stops when the service manager signals it.
 *
 * @module cli
 */
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { isAddress } from "@solana/kit";
import type { WalletNetwork } from "./client/types.js";
import { USDC } from "./token.js";
import { connectWallet } from "./client/socket-client.js";
import { formatMoney } from "./client/format.js";
import { PollPolicy } from "./poll-policy.js";
import { createRpcChain, DEFAULT_RPC_URLS, type Chain } from "./chain.js";
import { describeError, WalletError } from "./errors.js";
import { fixedPrice, pythPrice, type PriceSource } from "./pricing.js";
import { SharedReads, sharedPrice, withSharedRent } from "./shared-reads.js";
import {
  PRACTICE_OPEN_JOB_REWARD,
  PRACTICE_SERVICES,
  startSandbox,
  type OpenJob,
  type Sandbox,
} from "./sandbox.js";
import { defaultSocketPath, serveWallet } from "./server.js";
import { openDetailsCache } from "./listing-details.js";
import { createHostedServices, type MarketServices } from "./services.js";
import { readBackupFile, restoreBackup } from "./backup.js";
import { restoreForOwner } from "./owner-restore.js";
import { hideFromLog, logSafe } from "./log.js";
import { listenForUnlock } from "./unlock-server.js";
import { withAgentExecutors } from "./agent-executors.js";
import { unlockServerKeyFile } from "./client/unlock.js";
import { KeyVault } from "./vault.js";
import { acquireServiceLock } from "./store.js";
import { parseBootstrap, standaloneSession, standaloneSettings, standaloneStatusTokens } from "./standalone.js";
import { PaidExecutions, savedClaimStatus, savedHeldStatus, savedPaymentStatus, waitForParentLoss } from "./update-handover.js";
import { AgencWallet } from "./wallet.js";

const USAGE = `agenc-wallet

USAGE
  agenc-wallet init   [--data-dir <dir>]
  agenc-wallet provision [--data-dir <dir>] [--network <name>]
  agenc-wallet serve  [--data-dir <dir>] [--socket <path>] [--network <name>] [--rpc-url <url>]
                      [--unlock-socket <path>]
  agenc-wallet update-status --data-dir <dir> [--payments] [--held]
  agenc-wallet status [--data-dir <dir>] [--socket <path>]
  agenc-wallet restore --file <backup> [--data-dir <dir>] [--network <name>]

NETWORKS
  mainnet (default), devnet, localnet, or sandbox. The sandbox is a complete
  practice marketplace inside this process with play money.

SECRETS
  serve reads one JSON line from stdin: {"unlockSecret":"<base64>","ownerToken":"<text>"}.
  Without a startup line, serve uses the OS credential store and a fresh owner token.
  A host provisions a background wallet once through its child’s private stdin.
  Send provision one JSON line containing unlockSecret. Then start serve with
  --unlock-socket. The socket can only open an existing vault.

BACKUPS
  A backup is made from the running service (the "backup.export" method) and
  holds every key and the wallet's records, locked with a password. restore
  puts one back. Stop the service first. It reads one JSON line from stdin:
  {"unlockSecret":"<base64>","password":"<the backup's password>"}, or the
  unlock secret from the OS credential store and the password from AGENC_WALLET_BACKUP_PASSWORD.
  The wallet that was in the folder is moved into replaced-<time>, never deleted.
  Behind the owner's lock add "owner":{"guard":true,"secret":"<base64>"}: the
  passphrase secret the restored wallet is locked with.

FLAGS
  --data-dir <dir>   wallet folder (default ~/.local/share/agenc-wallet)
  --file <path>      the backup file to restore
  --socket <path>    socket path (default <data-dir>/wallet.sock, or a private
                     temp folder when that path is too long for a socket)
  --network <name>   mainnet | devnet | localnet | sandbox
  --rpc-url <url>    Solana RPC endpoint (default: the network's public one)
  --payments         update-status also looks for payments under way ("paying")
  --held             and for what needs this wallet later: orders whose price is
                     held ("ordered"), deliveries not paid yet ("unpaid")
  --unlock-socket <path>
                     run under a service manager: start locked and wait for
                     the host on this socket, in a folder private to you
  --help             this text
`;

function defaultDataDir(): string {
  const base = process.env.XDG_DATA_HOME?.trim() || path.join(homedir(), ".local", "share");
  return path.join(base, "agenc-wallet");
}

/**
 * Read the first line of stdin and leave the stream open. (Iterating the
 * stream with `for await` and returning early would destroy it, and the
 * service could then never notice its host going away.)
 */
function readStdinLine(): Promise<string> {
  return new Promise<string>((resolve) => {
    let buffered = "";
    const finish = (line: string): void => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      resolve(line);
    };
    const onData = (chunk: Buffer | string): void => {
      buffered += String(chunk);
      const newline = buffered.indexOf("\n");
      if (newline !== -1) finish(buffered.slice(0, newline));
      else if (buffered.length > 1024 * 1024) finish("");
    };
    const onEnd = (): void => finish(buffered);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
  });
}

/** The endpoint a host named at start-up, when it is one this service can use. */
function ownRpcUrl(bootstrap: Bootstrap): string | undefined {
  if (bootstrap.rpcUrl === undefined) return undefined;
  // It usually carries an API key: never in this service's own log.
  hideFromLog(bootstrap.rpcUrl);
  let url: URL;
  try {
    url = new URL(bootstrap.rpcUrl);
  } catch {
    throw new WalletError("BAD_REQUEST", "The Solana connection address is not a web address.");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new WalletError("BAD_REQUEST", "The Solana connection address must start with https://.");
  }
  return bootstrap.rpcUrl;
}

// The host selects the table. The SDK checks it against the current treasury
// and the wallet's mint when a packet actually needs a lookup.
function startupTable(network: WalletNetwork, table: Bootstrap["usdcLookupTable"]) {
  if (table === undefined) return undefined;
  if (
    network === "sandbox" ||
    !table || typeof table !== "object" || Array.isArray(table) ||
    table.network !== network ||
    typeof table.address !== "string" || !isAddress(table.address) ||
    Object.keys(table).some(key => key !== "network" && key !== "address")
  ) {
    throw new WalletError("BAD_REQUEST", "Check the USDC lookup table address and wallet network.");
  }
  return { address: table.address, mint: USDC };
}

function log(line: string): void {
  process.stderr.write(`${new Date().toISOString()} ${logSafe(line)}\n`);
}

/** A wallet open and served: what it takes to stop it again. */
interface OpenService {
  wallet: AgencWallet;
  socketPath: string;
  stop(): Promise<void>;
}

interface ServeTarget {
  background?: boolean;
  parentExecutions?: PaidExecutions;
  network: WalletNetwork;
  dataDir: string;
  socketPath: string;
  rpcUrlFlag: string | undefined;
}

/** Open the wallet named by `bootstrap` and serve it on the target's socket. */
async function openService(target: ServeTarget, bootstrap: Bootstrap): Promise<OpenService> {
  const { network, dataDir } = target;
  const rewardLookupTable = startupTable(network, bootstrap.usdcLookupTable);
  let sandbox: Sandbox | null = null;
  const polls = new PollPolicy();
  // Off until Desktop turns it on (shared.set): a wallet service that runs alone never reads the storefront.
  const shared = new SharedReads({ enabled: false });
  const wallet = await AgencWallet.openConfigured({
    dataDir, unlockSecret: Buffer.from(bootstrap.unlockSecret, "base64"), create: !target.background,
    ownerGuard: ownerGuarded(bootstrap),
  }, async () => {
    let chain: Chain;
    let services: MarketServices;
    let prices: PriceSource;
    if (network === "sandbox") {
      // The sandbox chain lives in memory, so its journal starts empty each run.
      rmSync(path.join(dataDir, "state.json"), { force: true });
      rmSync(path.join(dataDir, "earn"), { recursive: true, force: true });
      sandbox = await startSandbox({ workDir: path.join(dataDir, "house") });
      for (const service of PRACTICE_SERVICES) await sandbox.addService(service);
      chain = sandbox.chain;
      services = sandbox.services;
      prices = sandbox.prices;
    } else {
      const standIn = standInUrl(network, bootstrap);
      if (standIn) hideFromLog(standIn);
      chain = withSharedRent(createRpcChain({
        network,
        rpcUrl: target.rpcUrlFlag ?? ownRpcUrl(bootstrap) ?? DEFAULT_RPC_URLS[network],
        polls,
        standIn: { ...(standIn && { rpcUrl: standIn }), log },
        ...(rewardLookupTable && { rewardLookupTable }),
        ...(bootstrap.computeUnitPrice !== undefined
          ? { computeUnitPrice: BigInt(bootstrap.computeUnitPrice) }
          : {}),
      }), shared);
      services = createHostedServices({
        ...(bootstrap.hosted ?? {}),
        // What providers wrote about their services, once read and checked, is
        // kept with the wallet's other files: the list of services then fills
        // at once the next time, and stays readable while a provider's host
        // is down.
        detailsCache: openDetailsCache({ file: path.join(dataDir, "descriptions.json"), log }),
      });
      prices = network === "mainnet" ? sharedPrice(shared, pythPrice(chain)) : fixedPrice(0);
      if (network !== "mainnet") prices = { solUsd: async () => null };
    }

    return {
      ...(target.parentExecutions && { parentExecutions: target.parentExecutions }),
      chain,
      services,
      prices,
      polls,
      shared,
      earn: withAgentExecutors(earnOptions(bootstrap), bootstrap.earn?.agentExecutors,
        (executor) => earnOptions({ ...bootstrap, earn: { executor: executor as never } }).executor),
      log,
      // A private job's exchange is served beside the wallet's own socket (a named pipe on Windows has no folder).
      ...(process.platform !== "win32" && { privateSocketDir: path.dirname(target.socketPath) }),
    };
  });

  try {
    return await startServing(target, bootstrap, wallet, sandbox);
  } catch (error) {
    await wallet.close();
    throw error;
  }
}

async function startServing(
  target: ServeTarget, bootstrap: Bootstrap, wallet: AgencWallet, sandbox: Sandbox | null,
): Promise<OpenService> {
  const { dataDir, network } = target;
  if (sandbox !== null) {
    const practice = BigInt(bootstrap.practiceLamports ?? "500000000");
    if ((await sandbox.chain.getBalance(wallet.mainAddress)) === 0n && practice > 0n) {
      sandbox.fund(wallet.mainAddress, practice);
    }
  }
  const server = await serveWallet({
    wallet,
    socketPath: target.socketPath,
    grantFile: path.join(dataDir, "connection-grants.json"),
    network, background: target.background === true,
    ownerToken: bootstrap.ownerToken,
    agentExists: (agentId) => wallet.hasAgent(agentId),
    log,
  });
  wallet.start();
  const stopHeartbeats = wallet.startListingHeartbeats();

  let houseTimer: ReturnType<typeof setInterval> | null = null;
  if (sandbox !== null) {
    const practice = sandbox;
    let working = false;
    // The practice town: house providers deliver what is hired from them, and
    // a house buyer keeps one small public job on offer and pays for it once
    // someone (the person's own earning agent) has delivered.
    let offer: OpenJob | null = null;
    const turn = async (): Promise<void> => {
      await practice.workOnce();
      if (offer === null) {
        offer = await practice.postOpenJob({
          title: "Write one friendly line",
          instructions: "Write one short, friendly sentence welcoming a new neighbour.",
          brief: {instructions:"Write one short, friendly sentence welcoming a new neighbour.",
            acceptance:[outputAgreementCriterion(DEFAULT_OUTPUT_AGREEMENT)]},
          rewardLamports: PRACTICE_OPEN_JOB_REWARD,
        });
      } else if (await offer.delivered()) {
        await offer.approve();
        offer = null;
      }
    };
    houseTimer = setInterval(() => {
      if (working) return;
      working = true;
      void turn()
        .catch((error) => log(`practice town: ${describeError(error)}`))
        .finally(() => {
          working = false;
        });
    }, 3_000);
  }
  return {
    wallet,
    socketPath: server.socketPath,
    stop: async () => {
      stopHeartbeats();
      if (houseTimer !== null) clearInterval(houseTimer);
      await server.close();
      // Pauses this wallet's services on the marketplace: nobody is left to
      // do the work.
      await wallet.close();
    },
  };
}

async function serve(values: Record<string, string | boolean | undefined>): Promise<number> {
  const network = (values.network as WalletNetwork | undefined) ?? "mainnet";
  if (!["mainnet", "devnet", "localnet", "sandbox"].includes(network)) {
    throw new WalletError("BAD_REQUEST", `Unknown network: ${String(values.network)}`);
  }
  const baseDir = path.resolve((values["data-dir"] as string | undefined) ?? defaultDataDir());
  // Each network keeps its own journal; play money never shares one with real.
  const target: ServeTarget = {
    network,
    dataDir: path.join(baseDir, network === "sandbox" ? "practice" : network),
    socketPath:
      values.socket === undefined
        ? defaultSocketPath(baseDir)
        : path.resolve(values.socket as string),
    rpcUrlFlag: values["rpc-url"] as string | undefined,
  };
  if (typeof values["unlock-socket"] === "string") {
    return serveLocked({ ...target, background: true }, path.resolve(values["unlock-socket"]), unlockServerKeyFile(baseDir));
  }
  const piped = process.stdin.isTTY ? "" : (await readStdinLine()).trim();
  const hostManaged = piped.length > 0;
  let bootstrap: Bootstrap;
  let session: ReturnType<typeof standaloneSession> | undefined;
  if (hostManaged) {
    bootstrap = parseBootstrap(piped);
  } else {
    const settings = await standaloneSettings(baseDir);
    session = standaloneSession(baseDir, target.socketPath, settings.unlockSecret, true);
    bootstrap = { ...settings, ownerToken: session.ownerToken };
  }
  const executions = hostManaged && network === "mainnet" ? new PaidExecutions(bootstrap.earn?.executor?.byHand === true) : undefined;
  const parentGone = hostManaged ? waitForParentLoss(process.stdin, executions) : undefined;
  if (hostManaged) {
    // A vanished Desktop may also have closed both log pipes during startup.
    for (const stream of [process.stdout, process.stderr]) stream.on("error", error => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
    });
  }
  const open = await openService({ ...target, ...(executions && { parentExecutions: executions }) }, bootstrap);
  try {
    session?.publish(target.dataDir);
  } catch (error) {
    await open.stop();
    throw error;
  }

  process.stdout.write(
    `${JSON.stringify({ ready: true, socket: open.socketPath, network, mainAddress: open.wallet.mainAddress })}\n`,
  );

  let stopping = false;
  const stop = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${reason})`);
    await executions?.drain();
    await open.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
  void parentGone?.then(() => stop("the host went away"));
  return new Promise<number>(() => {});
}

/**
 * Run under the person's service manager: hold nothing until the host hands
 * over the start-up line on `unlockSocket`, then serve until signalled. The
 * unlock secret is only ever in this process's memory.
 */
async function serveLocked(target: ServeTarget, unlockSocket: string, serverKeyFile: string): Promise<number> {
  let open: OpenService | null = null;
  let secret: Buffer | null = null;
  let ownerToken: string | null = null;
  const unlockServer = await listenForUnlock({
    socketPath: unlockSocket,
    serverKeyFile,
    unlock: async (startup) => {
      const bootstrap = parseBootstrap(JSON.stringify(startup ?? null));
      open = await openService(target, bootstrap);
      secret = Buffer.from(bootstrap.unlockSecret, "base64");
      ownerToken = bootstrap.ownerToken;
      log("unlocked");
      process.stdout.write(
        `${JSON.stringify({ ready: true, socket: open.socketPath, network: target.network, mainAddress: open.wallet.mainAddress })}\n`,
      );
    },
    opened: () =>
      open === null || secret === null || ownerToken === null
        ? null
        : { unlockSecret: secret, ownerToken, socket: open.socketPath },
    log,
  });
  process.stdout.write(
    `${JSON.stringify({ locked: true, unlockSocket: unlockServer.socketPath, network: target.network })}\n`,
  );

  let stopping = false;
  const stop = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${reason})`);
    await unlockServer.close();
    if (open !== null) await open.stop();
    secret?.fill(0);
    process.exit(0);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
  return new Promise<number>(() => {});
}

async function init(values: Record<string, string | boolean | undefined>): Promise<number> {
  const baseDir = path.resolve((values["data-dir"] as string | undefined) ?? defaultDataDir());
  await standaloneSettings(baseDir, true);
  process.stdout.write("Wallet credential saved in the OS credential store.\n");
  return 0;
}

/** Only the host that spawns this child can supply its private stdin. */
async function provision(values: Record<string, string | boolean | undefined>): Promise<number> {
  const network = values.network ?? "mainnet";
  if (typeof network !== "string" || !["mainnet", "devnet", "localnet", "sandbox"].includes(network))
    throw new WalletError("BAD_REQUEST", "Choose a supported wallet network.");
  const baseDir = path.resolve((values["data-dir"] as string | undefined) ?? defaultDataDir());
  const dataDir = path.join(baseDir, network === "sandbox" ? "practice" : network);
  if (process.stdin.isTTY) throw new WalletError("BAD_REQUEST", "The host must supply the unlock secret on stdin.");
  let line: { unlockSecret?: string };
  try {
    line = JSON.parse(await readStdinLine());
  } catch {
    throw new WalletError("BAD_REQUEST", "The provisioning line is not valid JSON.");
  }
  if (typeof line?.unlockSecret !== "string" || Buffer.from(line.unlockSecret, "base64").length < 32)
    throw new WalletError("BAD_REQUEST", "The host must supply a 32-byte unlock secret on stdin.");
  const release = acquireServiceLock(dataDir);
  try {
    const file = path.join(dataDir, "vault.json");
    if (existsSync(file)) throw new WalletError("BAD_REQUEST", "A wallet already exists here.");
    KeyVault.open({ file, secret: Buffer.from(line.unlockSecret, "base64") });
  } finally {
    release();
  }
  return 0;
}

async function status(values: Record<string, string | boolean | undefined>): Promise<number> {
  const baseDir = path.resolve((values["data-dir"] as string | undefined) ?? defaultDataDir());
  const socketPath =
    values.socket === undefined
      ? defaultSocketPath(baseDir)
      : path.resolve(values.socket as string);
  const [token, legacy] = await standaloneStatusTokens(baseDir, socketPath);
  const client = await connectWallet({ socketPath, token }).catch(error => {
    if (!legacy || error.code !== "NOT_ALLOWED") throw error;
    return connectWallet({ socketPath, token: legacy });
  });
  try {
    const overview = await client.call("overview", {});
    const lines = [
      `network:  ${overview.network}`,
      `balance:  ${formatMoney(overview.main.balance)}`,
      `add money by sending SOL to: ${overview.main.address}`,
      `held in jobs: ${formatMoney(overview.held)}`,
      `waiting for your approval: ${overview.pendingApprovals}`,
    ];
    for (const agent of overview.agents) {
      lines.push(
        `agent ${agent.name}: allowance ${formatMoney(agent.balance)}, spent ${formatMoney(agent.spent)}, earned ${formatMoney(agent.earned)}`,
      );
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    client.close();
  }
}

/** Put a backup back. The service must be stopped: it replaces the wallet. */
async function restore(values: Record<string, string | boolean | undefined>): Promise<number> {
  const network = (values.network as WalletNetwork | undefined) ?? "mainnet";
  if (!["mainnet", "devnet", "localnet"].includes(network)) {
    throw new WalletError("BAD_REQUEST", "A backup can be restored on mainnet, devnet or localnet.");
  }
  if (typeof values.file !== "string" || values.file.length === 0) {
    throw new WalletError("BAD_REQUEST", "Say which backup to restore with --file <path>.");
  }
  const baseDir = path.resolve((values["data-dir"] as string | undefined) ?? defaultDataDir());
  const dataDir = path.join(baseDir, network);
  const piped = process.stdin.isTTY ? "" : (await readStdinLine()).trim();
  let unlockSecret: string;
  let password: string;
  let ownerSecret: Buffer | undefined;
  if (piped.length > 0) {
    let line: { unlockSecret?: unknown; password?: unknown; owner?: Record<string, unknown> };
    try {
      line = JSON.parse(piped) as typeof line;
    } catch {
      throw new WalletError("BAD_REQUEST", "The start-up line is not valid JSON.");
    }
    if (typeof line.unlockSecret !== "string" || typeof line.password !== "string") {
      throw new WalletError("BAD_REQUEST", "The start-up line needs an unlockSecret and a password.");
    }
    unlockSecret = line.unlockSecret;
    password = line.password;
    if (ownerGuarded(line)) ownerSecret = takeSecret(line.owner!, "secret");
  } else {
    unlockSecret = (await standaloneSettings(baseDir)).unlockSecret;
    password = process.env.AGENC_WALLET_BACKUP_PASSWORD ?? "";
  }
  const secret = Buffer.from(unlockSecret, "base64");
  if (secret.length < 32) {
    throw new WalletError("BAD_REQUEST", "The unlock secret is too short.");
  }
  const input = {
    dataDir,
    unlockSecret: secret,
    text: readBackupFile(path.resolve(values.file)),
    password,
    network,
    now: Date.now(),
  };
  const { header, replaced } = await (ownerSecret ? restoreForOwner({ ...input, ownerSecret }).finally(() => ownerSecret!.fill(0)) : restoreBackup(input));
  process.stdout.write(
    `${JSON.stringify({ ok: true, main: header.main, agents: header.agents, createdAt: header.createdAt, replaced })}\n`,
  );
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      socket: { type: "string" },
      network: { type: "string" },
      "rpc-url": { type: "string" },
      "unlock-socket": { type: "string" },
      file: { type: "string" },
      payments: { type: "boolean" },
      held: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (values.help === true || command === undefined) {
    process.stdout.write(USAGE);
    return values.help === true ? 0 : 2;
  }
  if (command === "update-status") {
    if (!values["data-dir"]) return 2;
    const data = path.resolve(values["data-dir"], "mainnet");
    let word: string = savedClaimStatus(data);
    if (word === "idle" && values.payments) word = savedPaymentStatus(data);
    if (word === "idle" && values.held) word = savedHeldStatus(data);
    process.stdout.write(word + "\n");
    return 0;
  }
  if (command === "provision") return provision(values);
  if (command === "init") return init(values);
  if (command === "public-discovery") return (await import("./public-discovery.js")).servePublicCatalog(values.file);
  if (command === "serve") return serve(values);
  if (command === "status") return status(values);
  if (command === "restore") return restore(values);
  process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
  return 2;
}

main().then(
  (code) => {
    process.stdin.destroy();
    process.exitCode = code;
  },
  (error) => {
    // The host can keep its pipe open while it waits for a failed child to exit.
    process.stdin.destroy();
    process.stderr.write(
      `${error instanceof WalletError ? error.message : describeError(error)}\n`,
    );
    process.exitCode = 1;
  },
);
