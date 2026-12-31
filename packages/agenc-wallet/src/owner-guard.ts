// The owner's lock (0.1.39), on when the start-up line carries `"owner": {"guard": true}`.
//
// On a computer shared with a bot the owner connection proves nothing: the bot can reach it too. With the lock on, that
// connection reads, asks for quotes, says no and switches things off. Every other owner method runs inside `owner.run`,
// one method per passphrase.
//
// - `OWNER_RULES` names every method. One that is in no list is refused, so a new method starts locked.
// - Wrong passphrases are counted in a file of their own, before each one is looked at: a restart or a stop in the
//   middle gives no free try. A backup does not carry the count.
import path from "node:path";
import type { GuardedMethod, OwnerGuardState } from "./client/owner-guard.js";
import type { WalletMethod } from "./client/protocol.js";
import { WalletError } from "./errors.js";
import { withOpening, type OwnerOpening } from "./owner-seal.js";
import { readPrivateFile, writePrivateFileAtomic, type KeyVault } from "./vault.js";

type Params = Record<string, unknown>;
/**
 * What the owner connection may call without the passphrase.
 * "read": always, also before a passphrase is set. A function: with exactly these parameters. "untaken": for an order
 * nobody has taken. "secret": never. "lock": the method proves the passphrase itself.
 */
type OwnerRule = "read" | "secret" | "untaken" | "lock" | ((params: Params) => boolean);

const declines = (params: Params) => params.approve === false;

/** The standing limits are a part of their own (`limits.*`, `work.apply`). They are named here so that they fit in as they are. */
type LimitMethod = `limits.${string}` | "work.apply";

export const OWNER_RULES: Readonly<Record<Exclude<WalletMethod, LimitMethod>, OwnerRule>> & Readonly<Record<string, OwnerRule>> = {
  "owner.state": "read", "owner.enroll": "lock", "owner.check": "lock", "owner.change": "lock", "owner.run": "lock",
  "chain.finality": "read",

  overview: "read", "polls.set": "read", "shared.set": "read", "activity.list": "read", "business.status": "read",
  "market.find": "read", "market.contacts": "read", "agents.contact": "read", "listings.inquiries": "read",
  "wallet.prepareHire": "read", "wallet.quoteHire": "read", "wallet.quotePost": "read", "wallet.transferQuote": "read", "wallet.creditQuote": "read",
  "wallet.usdcCredits": "read", "wallet.pendingTransfers": "read", "wallet.operationOutcome": "read", "wallet.moneyHistory": "read",
  "approvals.page": "read", "approvals.get": "read", "approvals.outcome": "read", "approvals.refresh": "read",
  "approvals.list": "read", "approvals.wait": "read", "approvals.decide": declines,
  "jobs.list": "read", "jobs.get": "read", "jobs.wait": "read", "jobs.delivery": "read", "jobs.file": "read", "jobs.inbox": "read",
  // A notice the background part has dealt with. It moves nothing.
  "jobs.dismiss": () => true,
  "jobs.callOutcome": "read", "jobs.reviewRecord": "read", "jobs.draftReview": "read", "jobs.ratingQuote": "read",
  "jobs.turnDownQuote": "read", "jobs.readDeliveryChunk": "read",
  "jobs.contestPage": "read", "jobs.contestReceipts": "read", "jobs.contestQuote": "read", "jobs.quoteContest": "read",
  "jobs.contestRegistrations": "read", "jobs.contestStake": "read", "jobs.decideContest": declines,
  // Files for an order the bot will ask for: kept in this wallet's folder, sent and paid by nobody until the order is.
  "jobs.stageInputs": () => true,
  // Reading the setting names no value.
  "jobs.unreadableSetting": params => params.on === undefined,
  "jobs.exchange": params => ["status", "history", "grantPreview"].includes((params.request as Params | undefined)?.action as string),
  "jobs.refund": "untaken",
  "work.list": "read", "work.quote": "read", "work.pending": "read", "work.inspect": "read", "work.quoteManual": "read",
  "work.decide": declines,
  "earn.quote": "read", "earn.operation": "read", "earn.set": params => params.enabled === false,
  "earn.attend": params => params.seconds === 0, "earn.withdraw": () => true, "earn.retireOffer": "secret",
  "earn.keepOnOffer": params => params.on === false,
  "child.timeline": "read", "child.delivery": "read", "child.part": "read", "child.decide": declines,
  "connections.list": "read", "connections.check": "read", "agents.self": "read", "connections.info": "read", "connections.changes": "read",
  "handoff.status": "read", "handoff.delivery": "read", "handoff.file": "read",
  "backup.check": "read",

  "agents.create": "secret", "agents.setBudget": "secret", "agents.rename": "secret", "agents.setContact": "secret", "agents.setPolicy": "secret",
  "agents.fund": "secret", "agents.reclaim": "secret", "agents.retire": "secret",
  "market.hire": "secret", "market.post": "secret", "market.postContest": "secret", "wallet.post": "secret",
  "wallet.confirmTransfer": "secret", "wallet.withdraw": "secret", "backup.export": "secret", "business.resume": "secret",
  "jobs.approve": "secret", "jobs.approveBoundPost": "secret", "jobs.confirmReview": "secret", "jobs.askChanges": "secret",
  "jobs.acceptTurnDown": "secret", "jobs.dispute": "secret", "jobs.rate": "secret", "jobs.publishReview": "secret",
  "jobs.retireRegistration": "secret", "jobs.bindRoom": "secret",
  "jobs.acknowledgeDeliveryChunk": "secret",
  "work.choose": "secret", "work.correct": "secret", "work.write": "secret", "work.startManual": "secret",
  "earn.approveFunding": "secret", "earn.offer": "secret", "earn.renew": "secret", "earn.checkRoom": "secret",
  "listings.preferences": "secret", "listings.message": "secret", "listings.heartbeat": "secret",
  "child.policy": "secret", "child.authorizeShare": "secret", "child.refresh": "secret", "child.request": "secret", "child.imported": "secret",
  "connections.invite": "secret", "connections.revoke": "secret", "connections.handoff": "secret", "connections.redeem": "secret",
  "connections.attach": "secret", "connections.tool": "secret", "connections.subscribe": "secret", "handoff.propose": "secret",

  "limits.get": "read", "limits.off": () => true, "limits.set": "secret", "limits.mine": "read", "work.apply": "secret",
};

/** Named in the overview while the lock is on. */
export const OWNER_GUARD_CAPABILITIES: readonly string[] = ["owner-guard-v1", "finality-v1"];

const FREE_TRIES = 5;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 15 * 60_000;
/** The longest one passphrase keeps the main key open. A step that is not signed by then is not signed any more. */
export const OWNER_RUN_MS = 120_000;
/**
 * How many wrong passphrases in a row, and when. A backup does not carry it, so a restored wallet starts with five new
 * tries. That is meant: a restore needs the recovery code, and whoever has that and the file needs no passphrase.
 */
const TRIES_FILE = "owner-tries.json";

/** How long a passphrase waits after this many wrong ones in a row. */
function waitMs(wrong: number): number {
  return wrong < FREE_TRIES ? 0 : Math.min(FIRST_WAIT_MS * 2 ** Math.min(wrong - FREE_TRIES, 10), LONGEST_WAIT_MS);
}

function waitWords(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.ceil(seconds / 60);
  return seconds <= 90 ? `${seconds} ${seconds === 1 ? "second" : "seconds"}` : `${minutes} minutes`;
}

/** Whether the start-up line switches the lock on. A line that means something else stops the start: never run unlocked by a slip. */
export function ownerGuarded(line: { owner?: unknown }): boolean {
  if (line.owner === undefined) return false;
  const guard = (line.owner as { guard?: unknown } | null)?.guard;
  if (typeof guard !== "boolean") throw new WalletError("BAD_REQUEST", "The start-up line's owner setting must say whether the guard is on.");
  return guard;
}

const notSetUp = () => new WalletError("NOT_ALLOWED", "Choose the owner's passphrase first.");

export class OwnerGuard {
  readonly #vault: KeyVault;
  readonly #file: string;
  readonly #now: () => number;
  readonly #runMs: number;
  /** Wrong passphrases in a row, and when the last one was tried. */
  #tries: { wrong: number; at: number };
  /** One passphrase is looked at at a time, so none overtakes the count. */
  #queue: Promise<unknown> = Promise.resolve();
  readonly #onEnrolled: (() => void)[] = [];
  readonly #beforeEnroll: () => void;

  /** `beforeEnroll` takes every permission to spend out of the wallet's records: with the passphrase the yes starts anew. */
  constructor(options: { vault: KeyVault; dataDir: string; now?: () => number; runMs?: number; beforeEnroll?: () => void }) {
    this.#vault = options.vault;
    this.#beforeEnroll = options.beforeEnroll ?? (() => {});
    this.#file = path.join(options.dataDir, TRIES_FILE);
    this.#now = options.now ?? Date.now;
    this.#runMs = options.runMs ?? OWNER_RUN_MS;
    this.#tries = this.#savedTries();
  }

  get enrolled(): boolean {
    return this.#vault.enrolled;
  }

  /** Run `work` once a passphrase is set: now, or right after `enroll`. */
  whenEnrolled(work: () => void): void {
    if (this.enrolled) work();
    else this.#onEnrolled.push(work);
  }

  state(): OwnerGuardState {
    return { enrolled: this.enrolled, waitUntil: this.#waitUntil() };
  }

  #savedTries(): { wrong: number; at: number } {
    try {
      const saved = JSON.parse(readPrivateFile(this.#file, 1024)) as { wrong: number; at: number };
      if (Number.isSafeInteger(saved.wrong) && saved.wrong >= 0 && Number.isSafeInteger(saved.at)) return { wrong: saved.wrong, at: saved.at };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { wrong: 0, at: 0 };
    }
    // An unreadable count is no reason for five new tries.
    return { wrong: FREE_TRIES, at: this.#now() };
  }

  #count(wrong: number): void {
    const tries = { wrong, at: this.#now() };
    writePrivateFileAtomic(this.#file, `${JSON.stringify(tries)}\n`);
    this.#tries = tries;
  }

  #waitUntil(): number | null {
    const now = this.#now();
    // A clock that went back must not make a short wait a long one.
    if (now < this.#tries.at) this.#tries = { ...this.#tries, at: now };
    const until = this.#tries.at + waitMs(this.#tries.wrong);
    return until > now ? until : null;
  }

  #alone<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Look at one passphrase. Only `#alone` calls it. */
  async #prove(secret: Uint8Array): Promise<OwnerOpening> {
    if (!this.enrolled) throw notSetUp();
    const until = this.#waitUntil();
    if (until !== null)
      throw new WalletError("NOT_ALLOWED", `Too many wrong passphrases. Try again in ${waitWords(until - this.#now())}.`, { retryable: true });
    const before = this.#tries.wrong;
    this.#count(before + 1);
    try {
      const opening = await this.#vault.openForOwner(secret);
      this.#count(0);
      return opening;
    } catch (error) {
      if (!(error instanceof WalletError && error.code === "NOT_ALLOWED")) this.#count(before);
      throw error;
    }
  }

  /** The caller overwrites every secret it hands over, here and below. */
  enroll(secret: Uint8Array): Promise<OwnerGuardState> {
    return this.#alone(async () => {
      if (this.enrolled) throw new WalletError("NOT_ALLOWED", "This wallet already has a passphrase.");
      this.#beforeEnroll();
      await this.#vault.sealForOwner(secret);
      for (const work of this.#onEnrolled.splice(0)) work();
      return this.state();
    });
  }

  check(secret: Uint8Array): Promise<{ ok: true }> {
    return this.#alone(async () => {
      (await this.#prove(secret)).close();
      return { ok: true };
    });
  }

  change(secret: Uint8Array, next: Uint8Array): Promise<{ ok: true }> {
    return this.#alone(async () => {
      const opening = await this.#prove(secret);
      try {
        await this.#vault.sealForOwner(next, opening);
      } finally {
        opening.close();
      }
      return { ok: true };
    });
  }

  /**
   * Open the main key for `work` alone and lock it again: when `work` ends or throws, after `OWNER_RUN_MS`, or when the
   * connection that brought the passphrase is `gone`. What was signed until then goes on. Nothing more is signed.
   */
  async run<T>(secret: Uint8Array, gone: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const opening = await this.#alone(() => this.#prove(secret));
    const close = () => opening.close();
    const timer = setTimeout(close, this.#runMs);
    gone?.addEventListener("abort", close, { once: true });
    try {
      if (gone?.aborted) throw new WalletError("NOT_AVAILABLE", "The connection ended before this step began. Nothing was sent.");
      return await withOpening(opening, work);
    } finally {
      clearTimeout(timer);
      gone?.removeEventListener("abort", close);
      close();
    }
  }

  /** Let a call through, or refuse it before its handler sees it. */
  async admit(method: string, params: Params, caller: { role: "owner" | "agent" }, untaken: (jobId: string) => boolean): Promise<void> {
    const rule = Object.hasOwn(OWNER_RULES, method) ? OWNER_RULES[method] : undefined;
    if (rule === "read") return;
    // What an agent may call is the server's own list. Until a passphrase is set it only reads.
    if (caller.role === "agent") {
      if (!this.enrolled) throw notSetUp();
      return;
    }
    if (rule === "lock") return;
    if (!this.enrolled) throw notSetUp();
    if (typeof rule === "function" && rule(params)) return;
    if (rule === "untaken" && typeof params.jobId === "string" && untaken(params.jobId)) return;
    throw new WalletError("NOT_ALLOWED", "This needs the owner's passphrase.");
  }
}

/** The bytes of a passphrase secret, taken out of the request so that nothing later can hand it on. */
export function takeSecret(params: Params, name: "secret" | "next"): Buffer {
  const value = params[name];
  delete params[name];
  const bytes = typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, "base64") : undefined;
  if (bytes?.length !== 32) throw new WalletError("BAD_REQUEST", "The passphrase secret must be 32 bytes in base64.");
  return bytes;
}

type Caller = { role: "owner" | "agent"; gone?: AbortSignal };

/** The lock's own methods. `call` runs another method of the same table for the same caller. */
export function ownerRoutes<C extends Caller>(guard: OwnerGuard, call: (method: GuardedMethod, params: Params, caller: C) => Promise<unknown>) {
  const own = (caller: C) => {
    if (caller.role !== "owner") throw new WalletError("NOT_ALLOWED", "Only the owner of this balance can do that.");
  };
  return {
    "owner.state": async (_params: Params, caller: C) => { own(caller); return guard.state(); },
    "owner.enroll": async (params: Params, caller: C) => {
      own(caller);
      const secret = takeSecret(params, "secret");
      try { return await guard.enroll(secret); } finally { secret.fill(0); }
    },
    "owner.check": async (params: Params, caller: C) => {
      own(caller);
      const secret = takeSecret(params, "secret");
      try { return await guard.check(secret); } finally { secret.fill(0); }
    },
    "owner.change": async (params: Params, caller: C) => {
      own(caller);
      const secret = takeSecret(params, "secret");
      let next: Buffer | undefined;
      try {
        next = takeSecret(params, "next");
        return await guard.change(secret, next);
      } finally { secret.fill(0); next?.fill(0); }
    },
    "owner.run": async (params: Params, caller: C) => {
      own(caller);
      const secret = takeSecret(params, "secret");
      try {
        const method = params.method;
        // Known before the passphrase is looked at: a slip in the request is not a wrong passphrase.
        if (typeof method !== "string" || !Object.hasOwn(OWNER_RULES, method) || method.startsWith("owner."))
          throw new WalletError("BAD_REQUEST", "Market does not know that request.");
        const input = params.params ?? {};
        if (typeof input !== "object" || Array.isArray(input)) throw new WalletError("BAD_REQUEST", "That request is not valid.");
        return await guard.run(secret, caller.gone, () => call(method as GuardedMethod, input as Params, caller));
      } finally { secret.fill(0); }
    },
  };
}
