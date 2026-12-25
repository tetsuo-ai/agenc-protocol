import { USDC_MINT } from "@tetsuo-ai/marketplace-sdk";
import { lstatSync, readFileSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { WalletNetwork } from "./client/types.js";
import { liveRoomSelection, type LiveRoom } from "./room-selection.js";
import { AGENC_RPC_HOSTS } from "./rpc-limit.js";
import { WalletError } from "./errors.js";
import type { EarnOptions } from "./earn.js";

export interface Bootstrap {
  unlockSecret: string;
  ownerToken: string;
  /** The owner's lock (owner-guard.ts): the main balance and every owner step that spends need the owner's passphrase. */
  owner?: { guard: boolean };
  earn?: {
    oneJob?: NonNullable<EarnOptions["oneJob"]>;
    waitForKeyDoor?: boolean;
    /** Services are on offer only while the host says somebody is here (`earn.attend`). */
    attended?: boolean;
    executor: {
      argv: string[];
      mode: string;
      connectedAgent?: string;
      isolatedJobRoom?: boolean;
      jobRoom?: boolean;
      byHand?: boolean;
      reserveRevisionBudget?: boolean;
      envAllowlist?: string[];
      timeoutMs?: number;
      readiness?: { argv: string[]; timeoutMs?: number };
    } | null;
    defaultRoomSetting?: string;
    liveRoom?: LiveRoom;
    conditionalRoom?: {
      setting: string;
      when?: "core";
      executor: NonNullable<NonNullable<Bootstrap["earn"]>["executor"]>;
    };
    maxRewardLamports?: string | null;
    /** Take jobs only from this wallet's own addresses. */
    ownJobsOnly?: boolean;
    /** Path of Desktop's non-secret earning preference, supplied only at bootstrap. */
    chosenRoomSetting?: string;
    /** A different executor for named agents (a seller paired with a remote room). */
    agentExecutors?: Record<
      string,
      NonNullable<NonNullable<Bootstrap["earn"]>["executor"]>
    >;
  } | null;
  hosted?: {
    siteUrl?: string;
    attestUrl?: string;
    artifactBaseUrl?: string | null;
    artifactUploadUrl?: string | null;
    /** Marketplace registry the AgenC kit publishes deliveries to, read only. */
    artifactRegistryUrl?: string | null;
    /** AgenC's own content hosts may have inner addresses here (`HostedServicesOptions.innerContentHosts`). */
    innerContentHosts?: boolean;
  };
  /** Optional minimum price in micro-lamports per compute unit, subject to the transaction cap. */
  computeUnitPrice?: string;
  /**
   * The person's own Solana RPC endpoint. It often carries an API key, so a
   * host hands it over here, on stdin, and never as a flag another process
   * could read. `--rpc-url` wins when both are given.
   */
  rpcUrl?: string;
  /** AgenC's connection for this install, on mainnet beside a person's own `rpcUrl`: it steps in while that one is away. */
  standInUrl?: string;
  /** Operator configuration for this wallet's network, supplied only at startup. */
  usdcLookupTable?: { network: Exclude<WalletNetwork, "sandbox">; address: string };
  /** Play money given to an empty main balance in the sandbox. */
  practiceLamports?: string;
}

/** AgenC's connection beside a person's own, when the host named it. Only on mainnet, and only at AgenC's own address. */
export function standInUrl(network: WalletNetwork, { standInUrl: named }: Pick<Bootstrap, "standInUrl">): string | undefined {
  if (network !== "mainnet" || typeof named !== "string" || !URL.canParse(named)) return undefined;
  const { protocol, hostname } = new URL(named);
  return protocol === "https:" && AGENC_RPC_HOSTS.has(hostname) ? named : undefined;
}

function parseExecutor(
  executor: NonNullable<Bootstrap["earn"]>["executor"],
): EarnOptions["executor"] {
  if (executor === null) return null;
  if (
    !Array.isArray(executor.argv) ||
    executor.argv.length === 0 ||
    executor.argv.some((part) => typeof part !== "string") ||
    !executor.argv.includes("{prompt}")
  ) {
    throw new WalletError(
      "BAD_REQUEST",
      'The earn executor needs an argv list that includes "{prompt}".',
    );
  }
  if (
    executor.mode !== "sandboxed" &&
    executor.mode !== "safe" &&
    executor.mode !== "unsafe"
  ) {
    throw new WalletError(
      "BAD_REQUEST",
      "The earn executor mode is not valid.",
    );
  }
  if (executor.connectedAgent !== undefined && (typeof executor.connectedAgent !== "string" || !/^[a-z][a-z0-9:-]{0,63}$/.test(executor.connectedAgent) || executor.connectedAgent === "core"))
    throw new WalletError("BAD_REQUEST", "The connected agent name is invalid.");
  const readiness = executor.readiness;
  if (
    readiness !== undefined &&
    (readiness === null ||
      typeof readiness !== "object" ||
      !Array.isArray(readiness.argv) ||
      readiness.argv.length === 0 ||
      readiness.argv.some(
        (part) => typeof part !== "string" || part.includes("{prompt}"),
      ) ||
      (readiness.timeoutMs !== undefined &&
        (!Number.isSafeInteger(readiness.timeoutMs) ||
          readiness.timeoutMs <= 0 ||
          readiness.timeoutMs > 120_000)))
  ) {
    throw new WalletError(
      "BAD_REQUEST",
      "The readiness self-test needs an argv list and a timeout of at most 120 seconds.",
    );
  }
  return {
    argv: executor.argv,
    ...(executor.connectedAgent && {connectedAgent:executor.connectedAgent}),
    mode: executor.mode,
    envAllowlist: executor.envAllowlist ?? [],
    isolatedJobRoom: executor.isolatedJobRoom === true,
    ...(executor.jobRoom === true && { jobRoom: true }),
    ...(executor.byHand === true && { byHand: true }),
    reserveRevisionBudget: executor.reserveRevisionBudget === true,
    timeoutMs: executor.timeoutMs ?? 15 * 60_000,
    ...(readiness && { readiness }),
  };
}

export function earnOptions(bootstrap: Bootstrap): EarnOptions {
  const selectionLimit = bootstrap.earn?.oneJob;
  if (selectionLimit !== undefined) {
    const key = (value: unknown) => typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
    const u64 = (value: unknown) => typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
      BigInt(value) < (1n << 64n);
    const positive = (n: unknown) => u64(n) && n !== "0";
    const fields = Object.keys(selectionLimit ?? {});
    const amountOK = selectionLimit && (selectionLimit.rewardMint === undefined
      ? fields.length === 7 && positive(selectionLimit.rewardLamports)
      : fields.length === 9 && selectionLimit.rewardMint === USDC_MINT &&
        positive(selectionLimit.rewardUnits) && positive(selectionLimit.depositUnits));
    if (!amountOK || !key(selectionLimit.worker) || !key(selectionLimit.buyer) || !key(selectionLimit.task) ||
        !u64(selectionLimit.generation) ||
        typeof selectionLimit.specHash !== "string" || !/^[0-9a-f]{64}$/.test(selectionLimit.specHash) ||
        !Number.isSafeInteger(selectionLimit.expiresAt))
      throw new WalletError("BAD_REQUEST", "Invalid single-job limit.");
  }
  const conditional = bootstrap.earn?.conditionalRoom;
  if (
    conditional !== undefined &&
    (bootstrap.earn?.executor != null ||
      !conditional ||
      typeof conditional.setting !== "string" ||
      !path.isAbsolute(conditional.setting) ||
      (conditional.when !== undefined && conditional.when !== "core") ||
      conditional.executor?.mode !== "sandboxed" ||
      conditional.executor.isolatedJobRoom !== true ||
      !conditional.executor.readiness)
  )
    throw new WalletError(
      "BAD_REQUEST",
      "The selected room needs an isolated executor and a readiness check.",
    );
  const executor = conditional?.executor ?? bootstrap.earn?.executor ?? null;
  const live =
    bootstrap.earn?.liveRoom && liveRoomSelection(bootstrap.earn.liveRoom);
  const maxReward = bootstrap.earn?.maxRewardLamports;
  const chosenRoomSetting = bootstrap.earn?.chosenRoomSetting;
  const selection = bootstrap.earn?.defaultRoomSetting ?? conditional?.setting;
  if (
    selection !== undefined &&
    (typeof selection !== "string" || !path.isAbsolute(selection))
  )
    throw new WalletError(
      "BAD_REQUEST",
      "The room selection needs a host path.",
    );
  return {
    executor: parseExecutor(executor),
    ...(selectionLimit && { oneJob: Object.freeze({ ...selectionLimit }) }),
    ...(bootstrap.earn?.waitForKeyDoor === true && { waitForKeyDoor: true }),
    ...(bootstrap.earn?.attended === true && { attended: true }),
    ...(conditional && {
      defaultExecutorEnabled: () => {
        // Only the presence of the host setting matters. Its contents stay with the host.
        try {
          return (
            lstatSync(conditional.setting).isFile() &&
            conditional.when !== "core"
          );
        } catch (error) {
          return (
            (error as NodeJS.ErrnoException).code === "ENOENT" &&
            conditional.when === "core"
          );
        }
      },
    }),
    ...(selection && {
      defaultExecutorGeneration: () => {
        // Read the public epoch. Only stat the encrypted slot. A switch away and back has a new epoch.
        let epoch = "legacy",
          slot = "core";
        try {
          epoch = readFileSync(selection + ".epoch", "utf8");
          if (!/^[0-9a-f-]{36}$/.test(epoch))
            throw new Error("The job room selection is changing.");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
          const stat = lstatSync(selection, { bigint: true });
          slot = [stat.dev, stat.ino, stat.ctimeNs].join("-");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return epoch + "/" + slot;
      },
    }),
    ...(live && {
      liveRoomState: live,
      defaultExecutorEnabled: held => held ? live().heldReady === true : live().ready,
      defaultExecutorGeneration: () => live().generation,
    }),
    ...(maxReward === undefined
      ? {}
      : { maxRewardLamports: maxReward === null ? null : BigInt(maxReward) }),
    ...(typeof chosenRoomSetting === "string" &&
    path.isAbsolute(chosenRoomSetting)
      ? {
          watchChosenRoom: (revoke: () => void) => {
            let watcher: FSWatcher;
            try {
              watcher = watch(
                path.dirname(chosenRoomSetting),
                (_event, file) => {
                  if (!file || file === path.basename(chosenRoomSetting))
                    revoke();
                },
              );
            } catch {
              // A crowded computer has no watcher left (EMFILE). A take reads the setting every 25 ms as well.
              return () => {};
            }
            watcher.on("error", revoke);
            return () => watcher.close();
          },
          chosenRoomEnabled: () => {
            try {
              return (
                JSON.parse(readFileSync(chosenRoomSetting, "utf8"))
                  ?.takeJobsFromOthers === true
              );
            } catch {
              return false;
            }
          },
        }
      : {}),
    ...(bootstrap.earn?.ownJobsOnly === true ? { ownJobsOnly: true } : {}),
    ...(bootstrap.hosted?.innerContentHosts === true && { innerContentHosts: true }),
  };
}
