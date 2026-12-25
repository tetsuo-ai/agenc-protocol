// Market reads that are the same for everyone, taken from AgenC's storefront instead of the chain.
//
// Rule: what comes from here may be shown and may decide WHEN to read the chain. It never decides
// WHAT is signed. A claim, an accept, a reject or a fund reads the task account on chain first
// (`assertTaskMatchesChain`) and stops on any difference. The program id, the treasury and the
// moderator set are pinned in this code; the storefront's copy only raises a mismatch note.
//
// Every read falls back to the chain by itself: a timeout, a 5xx, a 429, a bad shape or `stale: true`
// answers null here, and the caller reads the chain as before. A failing route is left alone for a
// while (a breaker per route) so a storefront outage does not add load or delay. A host that gives no
// answer at all is waited for once. After that it is asked beside the callers, until it answers.
import { address, type Address } from "@solana/kit";
import { AGENC_COORDINATION_PROGRAM_ADDRESS, findTaskJobSpecPda } from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { WalletError } from "./errors.js";
import { requestJson } from "./hosted-http.js";
import { getTaskJobSpecDecoder, getTaskJobSpecDiscriminatorBytes } from "@tetsuo-ai/marketplace-sdk";
import { readProgramAccount, readTask } from "./market.js";

export const SHARED_DEFAULT_BASE = "https://marketplace.agenc.tech";
/** Only AgenC's own hosts are read, whatever the policy says. */
export const SHARED_HOST = /(^|\.)agenc\.(tech|ag)$/i;

/** Pinned. A storefront that says otherwise is only reported. */
export const PINNED_PROGRAM_ID: string = AGENC_COORDINATION_PROGRAM_ADDRESS;
export const PINNED_TREASURY = "4tA32m8FRM1mVKTasuiEvbRksBJTGBvwF9jsT4WLM84n";

export const SHARED_TIMEOUT_MS = 3_000;
export const SHARED_MAX_BYTES = 2 * 1024 * 1024;
export const BREAKER_FIRST_MS = 60_000;
export const BREAKER_MAX_MS = 10 * 60_000;

export interface SharedReadsOptions {
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  baseUrl?: string;
  enabled?: boolean;
  /** Hosts allowed besides AgenC's (tests). */
  allowHost?: (host: string) => boolean;
}

export interface SharedStats { requests: number; notModified: number; fallbacks: number; breakerOpens: number }

interface Entry { etag: string; body: unknown }
interface Breaker { until: number; next: number }

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Pure: the next quiet time after a failure, with jitter. */
export function breakerDelay(level: number, retryAfterMs: number | null, random: number): number {
  const base = Math.min(BREAKER_MAX_MS, level);
  const wait = retryAfterMs !== null ? Math.min(BREAKER_MAX_MS, Math.max(retryAfterMs, 1_000)) : base;
  return Math.round(wait * (0.8 + 0.4 * random));
}

export class SharedReads {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #allowHost: (host: string) => boolean;
  #base: string;
  #enabled: boolean;
  readonly #etags = new Map<string, Entry>();
  readonly #breakers = new Map<string, Breaker>();
  /** The host gave no answer: until when none of its routes is asked. Undefined once it answered. */
  #silentUntil: number | undefined;
  #isAway: () => boolean = () => false;
  readonly stats: SharedStats = { requests: 0, notModified: 0, fallbacks: 0, breakerOpens: 0 };

  constructor(options: SharedReadsOptions = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#allowHost = options.allowHost ?? (host => SHARED_HOST.test(host));
    this.#base = SHARED_DEFAULT_BASE;
    this.#enabled = options.enabled ?? true;
    if (options.baseUrl !== undefined) this.#base = this.#clean(options.baseUrl) ?? SHARED_DEFAULT_BASE;
  }

  #clean(value: unknown): string | null {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
      if (!this.#allowHost(url.hostname) && !(local && this.#allowHost("localhost"))) return null;
      if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
      if (url.username || url.password) return null;
      return url.origin;
    } catch {
      return null;
    }
  }

  /** What the host passes: `enabled` (the person's switch and the server's) and the storefront's origin. A bad origin keeps the default. */
  set(input: { enabled?: unknown; baseUrl?: unknown }): { enabled: boolean; baseUrl: string } {
    if (typeof input.enabled === "boolean") this.#enabled = input.enabled;
    if (input.baseUrl === null) this.#base = SHARED_DEFAULT_BASE;
    else if (input.baseUrl !== undefined) this.#base = this.#clean(input.baseUrl) ?? SHARED_DEFAULT_BASE;
    return { enabled: this.#enabled, baseUrl: this.#base };
  }

  get enabled(): boolean { return this.#enabled; }
  get baseUrl(): string { return this.#base; }

  /** True while a route is being left alone after failures. */
  breakerOpen(route: string): boolean {
    const breaker = this.#breakers.get(route);
    return breaker !== undefined && this.#now() < breaker.until;
  }

  /** `isAway`: somebody else knows that the host does not answer now. */
  follow(isAway: () => boolean): void {
    this.#isAway = isAway;
  }

  #fail(route: string, retryAfterMs: number | null, silent = false): null {
    const breaker = this.#breakers.get(route) ?? { until: 0, next: BREAKER_FIRST_MS };
    const wait = breakerDelay(breaker.next, retryAfterMs, this.#random());
    if (silent) this.#silentUntil = this.#now() + wait;
    this.#breakers.set(route, { until: this.#now() + wait, next: Math.min(BREAKER_MAX_MS, breaker.next * 2) });
    this.stats.breakerOpens += 1;
    this.stats.fallbacks += 1;
    return null;
  }

  /** One GET with If-None-Match. The parsed body, or null for "read the chain yourself". */
  async #get(route: string, path: string): Promise<Record<string, unknown> | null> {
    if (!this.#enabled) return null;
    const silent = this.#silentUntil !== undefined, now = this.#now();
    if (this.breakerOpen(route) || this.#isAway() || (silent && now < this.#silentUntil!)) {
      this.stats.fallbacks += 1;
      return null;
    }
    if (!silent) return this.#ask(route, path);
    this.#silentUntil = now + BREAKER_FIRST_MS;
    void this.#ask(route, path);
    this.stats.fallbacks += 1;
    return null;
  }

  async #ask(route: string, path: string): Promise<Record<string, unknown> | null> {
    const url = `${this.#base}${path}`;
    const known = this.#etags.get(url);
    this.stats.requests += 1;
    let response;
    try {
      response = await requestJson(this.#fetch, url, {
        method: "GET",
        ...(known ? { headers: { "if-none-match": known.etag } } : {}),
      }, { timeoutMs: SHARED_TIMEOUT_MS, maxBytes: SHARED_MAX_BYTES });
    } catch {
      return this.#fail(route, null, true);
    }
    this.#silentUntil = undefined;
    if (response.status === 304 && known) {
      this.stats.notModified += 1;
      this.#breakers.delete(route);
      return known.body as Record<string, unknown>;
    }
    if (response.status === 429 || response.status === 503) {
      const retry = Number(response.headers?.get("retry-after"));
      return this.#fail(route, Number.isFinite(retry) && retry > 0 ? retry * 1000 : null);
    }
    const body = response.body;
    if (response.status !== 200 || typeof body !== "object" || body === null || Array.isArray(body)) return this.#fail(route, null);
    if ((body as { stale?: unknown }).stale === true) return this.#fail(route, null);
    const etag = response.headers?.get("etag");
    if (etag) this.#etags.set(url, { etag, body });
    this.#breakers.delete(route);
    return body as Record<string, unknown>;
  }

  /** Dollars per SOL for display, or null. Money-binding reads go to the chain, never here. */
  async price(): Promise<number | null> {
    const body = await this.#get("price", "/api/price/sol-usd");
    const value = body?.solUsd;
    // A price outside any believable range is dropped here, whatever the server says.
    return typeof value === "number" && Number.isFinite(value) && value > 1 && value < 100_000 ? value : null;
  }

  /** The storefront's chain constants (display only), plus what differs from the pinned values. */
  async constants(sizes: readonly number[] = []): Promise<{ values: Record<string, unknown>; mismatches: string[] } | null> {
    const query = sizes.length > 0 ? `?sizes=${[...new Set(sizes)].sort((a, b) => a - b).join(",")}` : "";
    const body = await this.#get("constants", `/api/chain/constants${query}`);
    if (body === null || typeof body.programId !== "string" || typeof body.treasury !== "string") return null;
    const mismatches: string[] = [];
    if (body.programId !== PINNED_PROGRAM_ID) mismatches.push("programId");
    if (body.treasury !== PINNED_TREASURY) mismatches.push("treasury");
    return { values: body, mismatches };
  }

  /**
   * The keys of the task accounts the index says are in these statuses, or null. Only used to decide
   * whether the sweep must read the chain: an index that lies can delay a new job, never feed one.
   */
  async taskKeys(statuses: readonly string[]): Promise<string[] | null> {
    const keys: string[] = [];
    for (let offset = 0, page = 0; page < 20; page += 1) {
      const body = await this.#get("tasks", `/api/tasks?status=${statuses.join(",")}&closed=false&hasJobSpec=true&limit=100&offset=${offset}`);
      if (body === null || !Array.isArray(body.tasks) || typeof body.total !== "number") return null;
      for (const task of body.tasks) {
        const pda = (task as { taskPda?: unknown } | null)?.taskPda;
        if (typeof pda !== "string" || !BASE58.test(pda)) return this.#fail("tasks", null);
        keys.push(pda);
      }
      offset += body.tasks.length;
      if (body.tasks.length === 0 || offset >= body.total) return [...new Set(keys)].sort();
    }
    return null;
  }

  /** The probe the Earns scan reads through (earn-scan.ts). */
  probe(): ScanProbe {
    return {
      keys: async kind => {
        if (kind === "open") return this.taskKeys(["open"]);
        const tasks = await this.taskKeys(["open", "inProgress", "pendingValidation"]);
        if (tasks === null) return null;
        return (await Promise.all(tasks.map(async task => (await findTaskJobSpecPda({ task: address(task) }))[0]))).sort();
      },
    };
  }
}

/** Solana's rent-exempt minimum: (bytes + 128 of account overhead) x 3,480 lamports per byte-year x 2 years. */
export const rentFormula = (space: number): bigint => BigInt(space + 128) * 6_960n;

/**
 * A chain whose rent reads are answered once per size and kept: from the storefront when it
 * agrees with the formula to the lamport (so a wrong or hostile figure is never used), else from
 * the chain. Every other member is the chain's own.
 */
export function withSharedRent(chain: Chain, shared: SharedReads): Chain {
  // The storefront is on the host of AgenC's connection.
  shared.follow(() => chain.standIn !== undefined && !chain.personal);
  const known = new Map<number, Promise<bigint>>();
  const rent = (space: number): Promise<bigint> => {
    let hit = known.get(space);
    if (!hit) {
      hit = (async () => {
        const reply = shared.enabled ? await shared.constants([space]) : null;
        const value = (reply?.values.rent as Record<string, unknown> | undefined)?.[String(space)];
        if (typeof value === "string" && /^\d{1,18}$/.test(value) && BigInt(value) === rentFormula(space)) return BigInt(value);
        return chain.getMinimumBalanceForRentExemption(space);
      })();
      known.set(space, hit);
      hit.catch(() => { known.delete(space); });
    }
    return hit;
  };
  return new Proxy(chain, {
    get: (target, key) => key === "getMinimumBalanceForRentExemption" ? rent : Reflect.get(target, key, target),
  });
}

/** What the scan asks of the shared index. null: not available, read the chain. */
export interface ScanProbe {
  keys(kind: "open" | "pins"): Promise<string[] | null>;
}

/** A price source that tries the storefront only for reads that say `display: true` and the chain for every other read. */
export function sharedPrice(shared: SharedReads, chainPrice: import("./pricing.js").PriceSource): import("./pricing.js").PriceSource {
  return {
    ...(chainPrice.remainingMs ? { remainingMs: () => chainPrice.remainingMs!() } : {}),
    storefront: () => shared.price(),
    async solUsd(options) {
      if (options?.display === true && options.fresh !== true) {
        const shown = await shared.price();
        if (shown !== null) return shown;
      }
      return chainPrice.solUsd(options);
    },
  };
}

/** What a storefront record claims about a task. Anything that leads to a signature is compared with the chain. */
export interface SharedTaskClaim {
  taskPda: string;
  creator?: string;
  rewardAmount?: string;
  deadline?: string;
  status?: string;
  jobSpecHash?: string | null;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * Before any claim, accept, reject or fund that started from a storefront record: read the task
 * account (and the job-spec pin) from the chain and stop on any difference. A task that is not on
 * chain stops too. Fields the record does not carry are not compared; the ones it carries all are.
 */
export async function assertTaskMatchesChain(chain: Chain, claim: SharedTaskClaim): Promise<void> {
  const refuse = (what: string): never => {
    throw new WalletError("BAD_REQUEST", `The task on the chain does not match what the marketplace listed (${what}). Nothing was signed. Refresh the list.`);
  };
  if (!BASE58.test(claim.taskPda)) refuse("task address");
  const task = await readTask(chain, address(claim.taskPda));
  if (task === null) return refuse("task not found");
  if (claim.creator !== undefined && String(task.creator) !== claim.creator) refuse("creator");
  if (claim.rewardAmount !== undefined && String(task.rewardAmount) !== claim.rewardAmount) refuse("reward");
  if (claim.deadline !== undefined && String(task.deadline) !== claim.deadline) refuse("deadline");
  if (claim.status !== undefined) {
    const status = String((task as { status: unknown }).status);
    const names = ["open", "inProgress", "pendingValidation", "completed", "cancelled", "disputed", "rejectFrozen"];
    const asName = /^\d+$/.test(status) ? names[Number(status)] : status.charAt(0).toLowerCase() + status.slice(1);
    if (asName !== claim.status) refuse("status");
  }
  if (claim.jobSpecHash !== undefined && claim.jobSpecHash !== null) {
    const [pin] = await findTaskJobSpecPda({ task: address(claim.taskPda) });
    const spec = await readProgramAccount(chain, pin as Address, getTaskJobSpecDiscriminatorBytes(), data => getTaskJobSpecDecoder().decode(data));
    if (spec === null || hex(spec.jobSpecHash as Uint8Array) !== claim.jobSpecHash.toLowerCase()) refuse("job spec");
  }
}
