import { CONTEST_FILE_OWNER } from "./client/types.js";
import { runMarketTool, MARKET_TOOLS } from "./client/tools.js";
import { ShownServices } from "./client/discovery-tool.js";
// The wallet behind a local socket: newline-delimited JSON over a Unix domain
// socket (a named pipe on Windows). No TCP listener, ever.
//
// Two kinds of caller exist. The OWNER is the person's own app: it may do
// everything. An AGENT connection is bound to one agent id when it says
// hello and can reach only the methods in AGENT_METHODS, always as itself.
// The binding comes from the credential, never from a request argument.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { clearStoppedSocket } from "./socket-path.js";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import {
  AGENT_METHODS,
  MAX_FRAME_BYTES,
  type MethodParams,
  type MethodResult,
  type RpcHello,
  type RpcHelloReply,
  type RpcRequest,
  type RpcResponse,
  type WalletEvent,
  type WalletMethod,
} from "./client/protocol.js";
import { createLineReader, WalletClientError, type WalletClient } from "./client/socket-client.js";
import { onSubmission } from "./transport-scope.js";
import { askedFor, shownFor } from "./approved-send.js";
import { toWalletErrorShape, WalletError } from "./errors.js";
import { describeSendFailure, thrownAt } from "./send-refusal.js";
import type { AgencWallet } from "./wallet.js";

import { AssignedRooms } from "./assigned-room.js";
import { featureCall, featureRoutes } from "./feature-dispatch.js";
import { ConnectionGrants } from "./connection-grants.js";
import { ownerRoutes } from "./owner-guard.js";
import { listenLocal } from "./client/windows-pipe.js";
import { HELLO_NONCE, helloNonce, helloProof, sameProof, type HelloProofContext, type HelloProofStart } from "./client/hello-proof.js";
import type { ConnectionScope } from "./client/connections.js";
import { STANDING_AGENT_METHODS } from "./client/limits.js";
import type { OwnerGuardMethods } from "./client/owner-guard.js";

const CONNECTION_METHODS = new Set(["connections.attach", "connections.tool", "connections.info", "connections.changes", "connections.subscribe",
  "handoff.status", "handoff.delivery", "handoff.file", "handoff.propose"]);
const READ_METHODS = new Set(["market.find", "market.contacts", "wallet.prepareHire", "jobs.list", "jobs.get", "jobs.wait", "jobs.delivery",
  "jobs.reviewRecord", "jobs.callOutcome", "jobs.contestPage", "jobs.contestReceipts", "jobs.contestQuote",
  "approvals.wait", "work.list", "jobs.inbox", "earn.operation", "listings.inquiries", "jobs.readDeliveryChunk"]);
/** A person presses a button and waits for the answer: what a job says, what something costs, and the yes to it until it says what came of it. */
const WAITED_FOR = new Set<WalletMethod>(["jobs.get", "jobs.delivery", "wallet.transferQuote", "wallet.creditQuote", "wallet.quoteHire", "wallet.quotePost", "approvals.get", "approvals.refresh",
  "jobs.reviewRecord", "jobs.turnDownQuote", "jobs.ratingQuote", "jobs.contestQuote", "jobs.quoteContest", "earn.quote", "work.quote",
  "wallet.confirmTransfer", "wallet.withdraw", "agents.fund", "agents.reclaim", "agents.contact", "agents.setContact",
  "approvals.decide", "jobs.approve", "jobs.confirmReview", "jobs.refund",
  "jobs.acceptTurnDown", "jobs.decideContest", "jobs.rate", "work.decide", "earn.approveFunding", "earn.set", "earn.offer", "agents.retire"]);
export function brokerSocketPath(socket: string): string {
  if (process.platform === "win32") return socket + "-market";
  return path.join(path.dirname(socket), createHash("sha256").update(socket).digest("hex").slice(0,12) + ".mcp");
}

const MAX_CONNECTIONS = 64;
const MAX_IN_FLIGHT = 16;
const ANSWER_TOO_LARGE = "This is too large to show here.";
const HELLO_TIMEOUT_MS = 5_000;

/** Longest socket path every supported system accepts (macOS allows 103). */
const MAX_SOCKET_PATH_BYTES = 100;

/**
 * Where a wallet in `baseDir` listens. Socket paths are short by law of the
 * operating system, so a deep wallet folder gets a socket in a private
 * folder under the temp directory instead, named after the wallet folder.
 */
export function defaultSocketPath(baseDir: string): string {
  if (process.platform === "win32") {
    const name = createHash("sha256").update(baseDir).digest("hex").slice(0, 24);
    return `\\\\.\\pipe\\agenc-wallet-${name}`;
  }
  const inside = path.join(baseDir, "wallet.sock");
  if (Buffer.byteLength(inside) <= MAX_SOCKET_PATH_BYTES) return inside;
  const owner = typeof process.getuid === "function" ? process.getuid() : 0;
  const name = createHash("sha256").update(baseDir).digest("hex").slice(0, 24);
  return path.join(tmpdir(), `agenc-wallet-${owner}`, `${name}.sock`);
}

/** The credential for one agent, derived from the owner's. */
export function agentToken(ownerToken: string, agentId: string): string {
  return createHmac("sha256", ownerToken).update(`agent:${agentId}`).digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface ServeWalletOptions {
  wallet: AgencWallet;
  /** Absolute socket path. Its folder is created private if missing. */
  socketPath: string;
  /** The owner credential: at least 32 characters of high entropy. */
  ownerToken: string;
  /** Agent ids that may connect. Called per hello, so new agents work. */
  agentExists: (agentId: string) => boolean;
  grantFile?: string;
  network?: string;
  exchangeOrigin?: string;
  background?: boolean;
  log?: (line: string) => void;
}

export interface WalletServer {
  readonly socketPath: string;
  close(): Promise<void>;
}

interface Session {
  connection?: ConnectionScope;
  /** At most one verified download, never used in a payment. */
  download?: { key: string; bytes: Buffer; next: number; timer: NodeJS.Timeout };
  role: "owner" | "agent";
  agentId: string | null;
  /** Aborted when the connection ends. */
  gone?: AbortSignal;
}

type Handlers = {
  [M in WalletMethod]: (
    params: MethodParams<M>,
    session: Session,
  ) => Promise<MethodResult<M>>;
};

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WalletError("BAD_REQUEST", "That request is not valid.");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192) {
    throw new WalletError("BAD_REQUEST", `The ${what} is missing.`);
  }
  return value;
}

function handlers(wallet: AgencWallet, grants: ConnectionGrants | null, options: ServeWalletOptions): Handlers {
  const book = () => {
    if (!grants) throw new WalletError("NOT_AVAILABLE", "Pairing is not available here.");
    return grants;
  };
  const installation = (session: Session) => {
    if (!session.connection) throw new WalletError("NOT_ALLOWED", "This needs a paired installation.");
    return book().scope(session.connection.id);
  };
  // What market_find showed through each paired connection. An order it makes is held to that.
  const shown = new Map<string, ShownServices>();
  const shownTo = (id: string): ShownServices => {
    const known = shown.get(id) ?? new ShownServices();
    shown.set(id, known);
    return known;
  };
  const owner = (session: Session): boolean => session.role === "owner";
  // Agent calls, paired installations and the bot's guarded owner channel are never a press in Desktop.
  const sourceKey = (session: Session, value: unknown) => {
    if (value === undefined) return;
    if (!owner(session) || session.connection || session.agentId !== null || wallet.ownerGuard)
      throw new WalletError("NOT_ALLOWED", "Only the person using Market can open this file.");
    if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
      throw new WalletError("BAD_REQUEST", "Open the job again.");
    return value;
  };
  const scope = (session: Session): string | undefined => session.agentId ?? undefined;
  const purchaseTerms = (p:{privateCommitment?:string;childPolicyDigest?:string;listingAgreement?:unknown})=>{
    if ((p.privateCommitment!==undefined || p.childPolicyDigest!==undefined || p.listingAgreement!==undefined) &&
        typeof Reflect.get(wallet,"postListingMessage")!=="function") throw new WalletError("NOT_AVAILABLE","Update Market to verify these purchase terms.");
  };
  const rooms = options.grantFile ? new AssignedRooms(path.join(path.dirname(options.grantFile),"assigned-rooms"),
    options.network==="mainnet" ? "https://agenc.ag" : options.exchangeOrigin) : undefined;
  // The seller's room run reads the same owner assignment as jobs.exchange.
  if (rooms) wallet.useAssignedRooms?.(rooms);
  // Without the owner's lock its methods stay unknown requests, as before.
  const lock = (wallet.ownerGuard ? {
    ...ownerRoutes<Session>(wallet.ownerGuard, (method, params, session) => Reflect.apply(table[method], table, [params, session])),
    "chain.finality": (p: MethodParams<"chain.finality">) => wallet.finality(p.signatures),
  } : {}) as Pick<Handlers, keyof OwnerGuardMethods>;
  const table: Handlers = {
    ...lock,
    ...featureRoutes(wallet, rooms),
    "connections.invite": async p => {
      if (!wallet.hasAgent(p.agentId)) throw new WalletError("NOT_FOUND", "Choose one of your agents.");
      return book().invite(p);
    },
    "connections.attach": async (_,s) => book().attach(installation(s).id),
    "connections.redeem": async p => book().redeem(p.ticket),
    "connections.check": async p => book().scope(p.id),
    "connections.list": async () => book().list(),
    "connections.revoke": async p => { shown.delete(p.id); return book().revoke(p.id); },
    "connections.handoff": async p => {
      const job = await wallet.getJob(text(p.jobId, "job"), true);
      return book().grant(p.id, job.id, job.agentId, p.permissions);
    },
    "agents.self": async (_,s) => {
      const agent = (await wallet.overview()).agents.find(a=>a.id === s.agentId);
      if (!agent) throw new WalletError("NOT_FOUND","No connected agent.");
      return {id:agent.id,address:agent.address};
    },
    "connections.info": async (_, s) => ({ ...installation(s), network: options.network ?? "sandbox", background: options.background === true }),
    "connections.tool": async (p, s) => {
      const grant = installation(s);
      if (!MARKET_TOOLS.some(t => t.name === p.name)) throw new WalletError("BAD_REQUEST", "Unknown Market tool.");
      const purchase = p.name === "market_hire" || p.name === "market_post";
      if (purchase && (typeof p.operationId !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(p.operationId)))
        throw new WalletError("BAD_REQUEST", "A purchase needs a stable operation ID.");
      if (purchase && grant.access==="read") return {ok:false,message:"This connection has read access only."};
      if (purchase) {
        const matches = book().purchase(grant.id, p.operationId!, p.name, object(p.args), true);
        if (!matches && p.lookup) return null;
        if (!matches) {
          try {
            await wallet.callOutcome(grant.agentId, p.name === "market_hire" ? "hire" : "request", p.operationId!);
            throw new WalletError("NOT_ALLOWED", "This operation belongs to another connection.");
          } catch (error) {
            if (!(error instanceof WalletError && error.code === "NOT_FOUND")) throw error;
          }
          book().purchase(grant.id, p.operationId!, p.name, object(p.args), false);
        }
      }
      if (p.lookup && !purchase) throw new WalletError("BAD_REQUEST", "Choose a purchase to look up.");
      if (p.lookup) {
        try { await wallet.callOutcome(grant.agentId, p.name === "market_hire" ? "hire" : "request", p.operationId!); }
        catch (err) { if (err instanceof WalletError && err.code === "NOT_FOUND") return null; throw err; }
      }
      const client: WalletClient = {
        role: "agent", agentId: grant.agentId, close() {},
        async call(method, params) {
          const current = installation(s);
          if (!AGENT_METHODS.includes(method) || (current.access === "read" && !READ_METHODS.has(method))) {
            throw new WalletClientError("NOT_ALLOWED", "The connection has read access only.");
          }
          try { return await table[method](params,s); }
          catch (err) { if (err instanceof WalletError) throw new WalletClientError(err.code,err.message); throw err; }
        },
      };
      return runMarketTool(client,grant.agentId,p.name,object(p.args),{
        ...(p.operationId ? { idempotencyKey: p.operationId } : {}), readOutcomeOnly: p.lookup === true, approvalWaitMs: 1, statusWaitMs: 1000,
        shown: shownTo(grant.id),
      });
    },
    "connections.changes": async (p,s) => book().changes(installation(s).id, p.cursor),
    "connections.subscribe": async (p,s) => {
      const c = installation(s), jobId = text(p.jobId,"job");
      try { await wallet.getJob(jobId, false, c.agentId); }
      catch (error) {
        if (!(error instanceof WalletError) || error.code !== "NOT_FOUND") throw error;
        book().permission(c.id, jobId, "status");
      }
      return book().subscribe(installation(s).id, jobId);
    },
    "handoff.status": async (p,s) => {
      const grant = book().permission(installation(s).id, p.jobId, "status");
      const job = await wallet.getJob(grant.jobId, false, grant.payer);
      const inbox = await featureCall<{ actions: import("./client/business.js").JobAction[] }>(
        wallet, "jobInbox", grant.payer,
      ).catch(() => null);
      book().permission(installation(s).id, p.jobId, "status");
      return {
        jobId: job.id, payer: grant.payer, title: job.title, status: job.status,
        task: job.task, updatedAt: job.updatedAt,
        ...(job.parties && { parties: job.parties }),
        ...(inbox ? { actions: inbox.actions.filter(action => action.jobId === grant.jobId) } : { actions_unavailable: true }),
      };
    },
    "handoff.delivery": async (p,s) => {
      const g = book().permission(installation(s).id,p.jobId,"artifacts");
      const result = await wallet.jobDelivery(g.jobId,false,g.payer);
      book().permission(installation(s).id,p.jobId,"artifacts");
      return {result};
    },
    "handoff.file": async (p,s) => {
      const g = book().permission(installation(s).id,p.jobId,"artifacts"), sha256 = text(p.sha256,"file");
      // Only what `handoff.delivery` shows this connection. The file itself is then read as the owner, who granted it.
      const {files} = await wallet.jobDelivery(g.jobId,false,g.payer);
      if (!files.some(file => file.sha256 === sha256)) throw new WalletError("NOT_FOUND", "That file is not part of this delivery.");
      const file = await wallet.handoffFile(g.jobId,sha256);
      book().permission(installation(s).id,p.jobId,"artifacts");
      return {file};
    },
    "handoff.propose": async (p,s) => {
      const g = book().permission(installation(s).id,p.jobId,"propose");
      if (!["change","reject","dispute"].includes(p.action)) throw new WalletError("BAD_REQUEST", "Choose a review proposal.");
      const draft = await wallet.draftReview(g.jobId,p.action,text(p.note,"note"),undefined,g.payer);
      book().proposed(g.connectionId,g.jobId,g.payer);
      return {draft};
    },
    overview: (p) => wallet.overview({ fresh: p?.fresh === true, localOnly: p?.localOnly === true }),
    "polls.set": async (p, session) => {
      if (!owner(session)) throw new WalletError("NOT_ALLOWED", "Only the person's own app sets the polling pace.");
      return { ...wallet.setPolls(object(p ?? {})) };
    },
    "shared.set": async (p, session) => {
      if (!owner(session)) throw new WalletError("NOT_ALLOWED", "Only the person's own app sets the shared reads.");
      return wallet.setShared(object(p ?? {})) ?? { enabled: false, baseUrl: "" };
    },
    "work.list": (p, session) => p.resultWatch === true && p.workWatch === true && !p.scopedWork && owner(session)
      ? Promise.resolve({ jobs: [], next: null, held: null }) : p.facts === true && wallet.worksByHand(session.agentId ?? text(p.agentId, "agent"))
      ? wallet.openWorkFacts(session.agentId ?? text(p.agentId, "agent"), p.orders === true) : wallet.openWork(session.agentId ?? text(p.agentId, "agent"), p.offset, p.task, p.resultWatch === true, !owner(session)),
    "work.quote": (p, session) => wallet.quoteWork(session.agentId ?? text(p.agentId, "agent"), text(p.task, "task"), p.action, p.expectedResultHash, !owner(session), p.scopedWork === true),
    "work.pending": (p) => wallet.readPendingWork(p?.scopedWork === true, p?.workWatch === true),
    "work.decide": (p) => wallet.decideWork(text(p.id, "quote"), p.approve === true),
    "work.choose": async (p) => wallet.chooseWork(text(p.agentId, "agent"), p.manual),
    "agents.create": (params) =>
      wallet.createAgent(
        typeof params.name === "string" ? params.name : undefined,
        typeof params.scope === "string" ? params.scope : null,
      ),
    "agents.setBudget": (params) =>
      wallet.setBudget(text(params.agentId, "agent"), params.perDayCents),
    "agents.rename": (params) =>
      wallet.renameAgent(text(params.agentId, "agent"), text(params.name, "name")),
    "agents.contact": (params) => wallet.agentContact(text(params.agentId, "agent")),
    "agents.setContact": (params) => wallet.setContact(text(params.agentId, "agent"), params.contact, params.expected),
    "agents.setPolicy": (params) =>
      wallet.setPolicy(text(params.agentId, "agent"), params.policy),
    "agents.fund": (params) => wallet.fundAgent(text(params.agentId, "agent"), params.amount),
    "agents.reclaim": (params) =>
      wallet.reclaimFromAgent(text(params.agentId, "agent"), params.amount),
    "agents.retire": (params) => wallet.retireAgent(text(params.agentId, "agent")),
    "market.find": (params) => wallet.findPage(params),
    "market.contacts": (params) => wallet.marketContacts(params.agents),
    "market.hire": (params, session) => {
      if (owner(session)) throw new WalletError("NOT_ALLOWED", "Request a quote and approve its ID before hiring.");
      purchaseTerms(params);
      return wallet.hire({
        ...params,
        // An agent can only ever hire as itself.
        agentId: session.agentId ?? text(params.agentId, "agent"),
      });
    },
    "market.postContest": (params, session) => {
      if (owner(session)) throw new WalletError("NOT_ALLOWED", "Request a quote and approve its ID before posting.");
      purchaseTerms(params);
      return wallet.post({ ...params, contestEntries: params.contestEntries ?? 0, agentId: session.agentId ?? text(params.agentId, "agent") });
    },
    "market.post": (params, session) => {
      if (owner(session)) throw new WalletError("NOT_ALLOWED", "Request a quote and approve its ID before posting.");
      purchaseTerms(params);
      return wallet.post({
        ...params,
        // An agent can only ever post as itself, from its own money.
        agentId: session.agentId ?? text(params.agentId, "agent"),
      });
    },
    "wallet.post": async (params) => ({ job: await wallet.postFromBalance(params) }),
    "wallet.prepareHire": async params => {
      await wallet.prepareHire(text(params.listing, "service"), params.version, params.provider);
      return null;
    },
    "wallet.quoteHire": (params) => {
      purchaseTerms(params);
      return wallet.hire(params, true);
    },
    "wallet.quotePost": (params) => {purchaseTerms(params);return wallet.quotePost(params);},
    "jobs.callOutcome": (params, session) => wallet.callOutcome(session.agentId ?? text(params.agentId, "agent"), params.kind, text(params.key, "call key")),
    "approvals.page": params => wallet.approvalPage(params.after),
    "approvals.get": params => wallet.getApproval(text(params.approvalId, "request")),
    "approvals.outcome": params => wallet.approvalOutcome(text(params.approvalId, "request")),
    "approvals.refresh": params => wallet.refreshApproval(text(params.approvalId, "request")),
    "approvals.list": params => wallet.approvalListPage(params.after),
    "approvals.decide": async (params) => ({
      job: await wallet.decideApproval(text(params.approvalId, "request"), params.approve === true),
    }),
    "approvals.wait": (params, session) =>
      wallet.waitApproval(text(params.approvalId, "request"), params.timeoutMs, scope(session)),
    "jobs.list": async (params, session) => ({
      jobs: await wallet.listJobs(
        { ...params, ...(session.agentId !== null ? { agentId: session.agentId } : {}) },
        owner(session),
      ),
    }),
    "jobs.contestPage": async (params, session) => wallet.contestPage(text(params.jobId, "job"), params.after, scope(session)),
    "jobs.contestReceipts": async (params, session) => wallet.contestReceipts(text(params.jobId, "job"), params.after, scope(session)),
    "jobs.contestQuote": async (params, session) => wallet.savedContestQuote(text(params.jobId, "job"), text(params.quoteId, "quote"), scope(session)),
    "jobs.quoteContest": async (params, session) => ({ job: await wallet.quoteContest(text(params.jobId, "job"), params, scope(session)) }),
    "jobs.decideContest": async (params, session) => {
      if (!owner(session) || session.connection || session.agentId !== null) throw new WalletError("NOT_ALLOWED", CONTEST_FILE_OWNER);
      return { job: await wallet.decideContest(text(params.jobId, "job"), text(params.quoteId, "quote"),
        params.approve === true, params.shown, params.checkedFile) };
    },
    "jobs.get": async (params, session) => {
      const key = sourceKey(session, params.openSource);
      const id = text(params.jobId, "job");
      return { job: key ? await wallet.openJobSource(id, key) : await wallet.getJob(id, owner(session), scope(session)) };
    },
    "jobs.delivery": async (params, session) => ({
      result: await wallet.jobDelivery(text(params.jobId, "job"), owner(session), scope(session), params.entryId),
    }),
    "jobs.file": async (params, session) => {
      const id = text(params.jobId, "job"), sha256 = text(params.sha256, "file");
      if (params.offset === undefined) {
        await wallet.getJob(id, owner(session), scope(session));
        return { file: await featureCall(wallet, "jobFile", id, sha256, scope(session)) };
      }
      if (!owner(session) || session.connection || session.agentId !== null || wallet.ownerGuard)
        throw new WalletError("NOT_ALLOWED", CONTEST_FILE_OWNER);
      const { offset, entryId } = params;
      const key = JSON.stringify([id, entryId ?? null, sha256]);
      if (offset === 0) {
        const bytes = await wallet.fileForSave(id, sha256, entryId);
        session.gone?.throwIfAborted();
        clearTimeout(session.download?.timer);
        const timer = setTimeout(() => { delete session.download; }, 60_000).unref();
        session.download = { key, bytes, next: 0, timer };
      }
      const download = session.download;
      if (!download || key !== download.key || offset !== download.next)
        throw new WalletError("NOT_AVAILABLE", "This download ended. Save the file again.");
      // Leave space for base64 and the envelope in the one MiB frame.
      const piece = download.bytes.subarray(offset, offset + MAX_FRAME_BYTES / 2);
      download.next += piece.length;
      if (download.next === download.bytes.length) {
        clearTimeout(download.timer);
        delete session.download;
      }
      return { file: { offset, sha256, name: "delivery", type: "application/octet-stream",
        bytes: download.bytes.length, base64: piece.toString("base64") } };
    },
    "jobs.wait": (params, session) =>
      wallet.waitJob(
        text(params.jobId, "job"),
        params.until,
        params.timeoutMs,
        owner(session),
        scope(session),
      ),
    "jobs.approve": async (params, session) => ({
      job: await featureCall(wallet, "approveJob",
        text(params.jobId, "job"),
        params.ratingQuoteId ? params.rating : undefined,
        owner(session),
        scope(session),
        params.quoteId, params.ratingQuoteId,
        // The reviewer that inspected the bytes must be the one approving.
        session.connection?.id, owner(session) ? params.shown : undefined,
        undefined, owner(session) ? params.checkedFile : undefined,
      ),
    }),
    "jobs.approveBoundPost": async (params, session) => {
      if (!owner(session) || session.connection || session.agentId !== null)
        throw new WalletError("NOT_ALLOWED", "Only the owner can review this public request.");
      return { job: await featureCall(wallet, "approveBoundPost", params) };
    },
    "jobs.reviewRecord": (params, session) => {
      sourceKey(session, params.openEvidence);
      return wallet.reviewRecord(text(params.jobId, "job"), scope(session), params);
    },
    "jobs.draftReview": async (params, session) => ({
      draft: await wallet.draftReview(text(params.jobId, "job"), params.action, params.note, params.attachments, scope(session)),
    }),
    "jobs.confirmReview": async (params, session) => ({
      job: await wallet.confirmReview(text(params.jobId, "job"), params.review, owner(session)),
    }),
    "jobs.askChanges": async (params, session) => ({
      job: await wallet.askChanges(
        text(params.jobId, "job"),
        text(params.note, "note"),
        owner(session),
        scope(session),
      ),
    }),
    "jobs.refund": async (params, session) => ({
      job: await wallet.refundJob(text(params.jobId, "job"), owner(session), scope(session)),
    }),
    "jobs.turnDownQuote": (params,session) => wallet.turnDownQuote(text(params.jobId,"job"), owner(session)),
    "jobs.acceptTurnDown": (params,session) => wallet.acceptTurnDown(text(params.jobId,"job"), text(params.id,"quote"),
      owner(session), params.waiveDispute === true),
    "jobs.dispute": async (params, session) => ({
      job: await wallet.disputeTurnDown(text(params.jobId, "job"), owner(session), scope(session)),
    }),
    "jobs.rate": async (params, session) => ({
      job: await featureCall(wallet, "rateJob",
        text(params.jobId, "job"),
        params.score,
        owner(session),
        scope(session), params.ratingQuoteId,
      ),
    }),
    "activity.list": async (params) => ({ activity: await wallet.listActivity(params.limit) }),
    "earn.set": (params) =>
      wallet.setEarn(text(params.agentId, "agent"), params.enabled === true, params.minPayCents, params.fundingQuoteId, params.localOnly === true),
    "earn.quote": (params) => wallet.quoteEarn(text(params.agentId, "agent"), params.offer, params.offerId, params.minPayCents, params.usdc === true),
    "earn.approveFunding": (params) => wallet.approveEarnFunding(text(params.quoteId, "quote")),
    "earn.offer": (params) =>
      wallet.setOffer(
        text(params.agentId, "agent"),
        params.offer ?? null,
        params.offerId === undefined || params.offerId === null
          ? undefined
          : text(params.offerId, "service"),
        params.fundingQuoteId,
      ),
    "wallet.withdraw": (params) => wallet.withdraw(text(params.to, "address"), params.amount),
    "backup.export": (params) =>
      featureCall(wallet, "exportBackup", text(params.password, "password"), text(params.file, "file"), params.businessSnapshot),
    "backup.check": (params) =>
      wallet.checkBackup(text(params.password, "password"), text(params.file, "file")),
  };
  return table;
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  if (process.platform === "win32") return;
  if (!path.isAbsolute(socketPath)) {
    throw new WalletError("INTERNAL", "The wallet's socket needs an absolute path.");
  }
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new WalletError(
      "INTERNAL",
      "The wallet's socket path is too long for this system. Use a shorter folder.",
    );
  }
  const directory = path.dirname(socketPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  const getuid = process.getuid;
  if (
    !info.isDirectory() ||
    (typeof getuid === "function" && info.uid !== getuid.call(process)) ||
    (info.mode & 0o077) !== 0
  ) {
    throw new WalletError(
      "INTERNAL",
      "The wallet's socket folder must be private to you. Fix its permissions first.",
    );
  }
  await clearStoppedSocket(socketPath);
}

/** Start serving `wallet` on `socketPath`. */
export async function serveWallet(options: ServeWalletOptions): Promise<WalletServer> {
  if (options.ownerToken.length < 32) {
    throw new WalletError("INTERNAL", "The wallet's owner credential is too short.");
  }
  const log = options.log ?? (() => {});
  const brokerPath = brokerSocketPath(options.socketPath);
  const grants = options.grantFile ? new ConnectionGrants(options.grantFile, brokerPath) : null;
  const table = handlers(options.wallet, grants, options);
  const agentMethods = new Set<string>([...AGENT_METHODS, ...STANDING_AGENT_METHODS]);
  const sockets = new Set<Socket>();
  await prepareSocketPath(options.socketPath);

  function authenticate(hello: RpcHello): Session | string {
    if (typeof hello.token !== "string") return "Market did not accept that credential.";
    if (sameSecret(hello.token, options.ownerToken)) {
      if (hello.actAs === undefined) return { role: "owner", agentId: null };
      if (typeof hello.actAs !== "string" || !options.agentExists(hello.actAs)) {
        return "That agent does not exist.";
      }
      return { role: "agent", agentId: hello.actAs };
    }
    // An agent credential names its agent in the hello and proves it by HMAC.
    if (typeof hello.actAs === "string" && options.agentExists(hello.actAs)) {
      if (sameSecret(hello.token, agentToken(options.ownerToken, hello.actAs))) {
        return { role: "agent", agentId: hello.actAs };
      }
    }
    return "Market did not accept that credential.";
  }

  /** The proofs this service gives for a proof hello: its owner credential's, and the named agent's. */
  function serverProofs(context: HelloProofContext): string[] {
    const proofs = [helloProof(options.ownerToken, "server", context)];
    if (typeof context.actAs === "string") {
      proofs.push(helloProof(agentToken(options.ownerToken, context.actAs), "server", context));
    }
    return proofs;
  }

  /** `authenticate` for a proof hello: the client proved a credential without sending it. */
  function authenticateProof(context: HelloProofContext, proof: unknown): Session | string {
    if (sameProof(proof, helloProof(options.ownerToken, "client", context))) {
      if (context.actAs === undefined) return { role: "owner", agentId: null };
      if (!options.agentExists(context.actAs)) return "That agent does not exist.";
      return { role: "agent", agentId: context.actAs };
    }
    if (typeof context.actAs === "string" && options.agentExists(context.actAs) &&
        sameProof(proof, helloProof(agentToken(options.ownerToken, context.actAs), "client", context))) {
      return { role: "agent", agentId: context.actAs };
    }
    return "Market did not accept that credential.";
  }

  const accept = (socket: Socket, paired: boolean) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let session: Session | null = null;
    const gone = new AbortController();
    let inFlight = 0;
    let unsubscribe: (() => void) | null = null;

    const write = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\n`);
    };
    const send = (value: unknown): void => write(JSON.stringify(value));
    let nonce = paired ? randomBytes(32).toString("base64url") : null;
    let challenged = false;
    // A proof hello in progress (`hello-proof.ts`): its first message was answered.
    let proving: HelloProofContext | null = null;
    let proofTried = false;
    const helloTimer = setTimeout(() => {
      if (session === null) socket.destroy();
    }, HELLO_TIMEOUT_MS);

    const read = createLineReader(
      (line) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        if (typeof message !== "object" || message === null) {
          socket.destroy();
          return;
        }
        if (session === null) {
          const hello = message as RpcHello;
          let result: Session | string = "Say hello first.";
          if (paired && nonce && grants) {
            try {
              if (!challenged) {
                send(grants.challenge((message as { probe: string }).probe, nonce));
                challenged = true;
                return;
              }
              const proof = message as Parameters<ConnectionGrants["authenticate"]>[1];
              const c = grants.authenticate(nonce, proof);
              if (!options.agentExists(c.agentId)) throw new Error();
              result = { role: "agent", agentId: c.agentId, connection: c };
            } catch { result = "Pair again in Market. This connection is unavailable."; }
            nonce = null;
          } else if (!paired && (hello as { hello?: unknown }).hello === 2 && !proofTried) {
            if (proving === null) {
              const start = message as Partial<HelloProofStart>;
              if (typeof start.nonce === "string" && HELLO_NONCE.test(start.nonce) &&
                  (start.actAs === undefined || typeof start.actAs === "string") &&
                  (start.events === undefined || typeof start.events === "boolean")) {
                proving = {
                  clientNonce: start.nonce,
                  serverNonce: helloNonce(),
                  ...(start.actAs !== undefined ? { actAs: start.actAs } : {}),
                  ...(start.events === true ? { events: true } : {}),
                };
                send({ hello: 2, nonce: proving.serverNonce, proofs: serverProofs(proving) });
                return;
              }
            } else {
              proofTried = true;
              result = authenticateProof(proving, (message as { proof?: unknown }).proof);
            }
          } else if (!paired && hello.hello === 1) result = authenticate(hello);
          if (typeof result === "string") {
            const reply: RpcHelloReply = { hello: 1, ok: false, error: result };
            send(reply);
            socket.end();
            return;
          }
          session = { ...result, gone: gone.signal };
          clearTimeout(helloTimer);
          const reply: RpcHelloReply = {
            hello: 1,
            ok: true,
            role: session.role,
            agentId: session.agentId,
          };
          send(reply);
          if ((proving ? proving.events === true : hello.events === true) && session.role === "owner") {
            unsubscribe = options.wallet.on((event: WalletEvent) => send({ event }));
          }
          return;
        }
        const request = message as RpcRequest;
        if (typeof request.id !== "number" || typeof request.method !== "string") {
          socket.destroy();
          return;
        }
        // The client reads one line of at most MAX_FRAME_BYTES. A longer answer is refused in words, and the connection stays.
        const respond = (response: RpcResponse): void => {
          const line = JSON.stringify(response);
          if (Buffer.byteLength(line) <= MAX_FRAME_BYTES) write(line);
          else send({ id: response.id, ok: false, error: { code: "NOT_AVAILABLE", message: ANSWER_TOO_LARGE } } satisfies RpcResponse);
        };
        const activeSession = session;
        if (!Object.hasOwn(table, request.method)) {
          respond({
            id: request.id,
            ok: false,
            error: { code: "BAD_REQUEST", message: "Market does not know that request." },
          });
          return;
        }
        if (paired && !CONNECTION_METHODS.has(request.method)) {
          respond({ id: request.id, ok: false, error: { code: "NOT_ALLOWED", message: "Use a scoped Market tool." } });
          return;
        }
        if (activeSession.role === "agent" && !agentMethods.has(request.method) && !(paired && CONNECTION_METHODS.has(request.method))) {
          respond({
            id: request.id,
            ok: false,
            error: {
              code: "NOT_ALLOWED",
              message: request.method === "jobs.decideContest" && Object.hasOwn(request.params ?? {}, "checkedFile") ? CONTEST_FILE_OWNER :
                ["jobs.askChanges", "jobs.dispute", "jobs.confirmReview"].includes(request.method)
                ? "Review the current delivery and confirm this decision in Market."
                : "Only the owner of this balance can do that.",
            },
          });
          return;
        }
        if (inFlight >= MAX_IN_FLIGHT) {
          respond({
            id: request.id,
            ok: false,
            error: { code: "BUSY", message: "Busy for a moment. Try again." },
          });
          return;
        }
        inFlight += 1;
        const method = request.method as WalletMethod;
        void (async () => {
          let watching = false;
          try {
            if (activeSession.connection) {
              const current = grants!.scope(activeSession.connection.id);
              if (!options.agentExists(current.agentId) || (current.access === "read" &&
                  !READ_METHODS.has(method) && !CONNECTION_METHODS.has(method))) {
                throw new WalletError("NOT_ALLOWED", "This connection cannot make that decision.");
              }
            }
            const params = object(request.params ?? {});
            await options.wallet.ownerGuard?.admit(method, params, activeSession, id => options.wallet.untaken(id));
            watching = activeSession.role === "owner" && params.workWatch === true &&
              !(method === "overview" && params.localOnly === true) &&
              (method === "overview" || method === "work.pending" || method === "work.list" || method === "work.quote");
            const retryAt = watching ? options.wallet.workWatchRetryAt() : undefined;
            if (retryAt !== undefined) {
              respond({ id: request.id, ok: false, error: { code: "BUSY", message: "The connection is paused.", retryAt } });
              return;
            }
            const handler = table[method] as (
              params: unknown,
              session: Session,
            ) => Promise<unknown>;
            const answer = async () => {
              const id = method === "wallet.confirmTransfer" || (method === "work.decide" && params.approve === true) ? params.id :
                method === "earn.offer" || method === "earn.set" ? params.fundingQuoteId ?? params.offerId :
                method === "earn.approveFunding" ? params.quoteId : undefined;
              if (!unsubscribe || activeSession.role !== "owner" || typeof id !== "string") return handler(params, activeSession);
              let listening = true;
              try {
                return await onSubmission.run(signature => {
                  if (!listening || socket.destroyed) return;
                  listening = false;
                  send({ event: { type: "activity", submitted: { method, id, signature } } });
                }, () => handler(params, activeSession));
              } finally { listening = false; }
            };
            // Somebody waits for an agent's answer in a chat, too. Its reads have no place before others, only the same connection.
            const waitedFor = activeSession.role === "owner" && WAITED_FOR.has(method);
            respond({ id: request.id, ok: true, result: await (watching ? answer() : waitedFor ? askedFor(answer) : shownFor(answer)) });
          } catch (error) {
            // Every cause's kind and codes, with the program's log lines in their known forms (0.1.24): a refused
            // buyer decision or worker step says why. Never an error's own words, which can carry a credential.
            // One that is no refusal of the wallet also says where it was thrown.
            if (!(error instanceof WalletError) || error.cause !== undefined)
              log(`${method}: ${describeSendFailure(error)}${error instanceof WalletError ? "" : thrownAt(error)}`);
            const retryAt = watching ? options.wallet.workWatchRetryAt(error) : undefined;
            respond({ id: request.id, ok: false, error: { ...toWalletErrorShape(error), ...(retryAt && { retryAt }) } });
          } finally {
            inFlight -= 1;
          }
        })();
      },
      () => socket.destroy(),
    );

    socket.on("data", read);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      gone.abort();
      clearTimeout(helloTimer);
      clearTimeout(session?.download?.timer);
      if (session) delete session.download;
      unsubscribe?.();
      sockets.delete(socket);
    });
  };
  const server: Server = createServer(socket => accept(socket,false));
  // On Windows this is Node's own named pipe: see `client/windows-pipe.ts` for
  // why that is private enough with the proof hello.
  await listenLocal(server, options.socketPath);
  if (process.platform !== "win32") chmodSync(options.socketPath, 0o600);

  let closeBroker: (() => void) | undefined;
  try {
    if (grants) {
      // The broker's client checks the broker's signature before it proves
      // anything (`ConnectionGrants.challenge`), on Windows too.
      await prepareSocketPath(brokerPath);
      const broker = createServer(socket => accept(socket,true));
      await listenLocal(broker, brokerPath);
      closeBroker = () => { broker.close(); };
      if (process.platform !== "win32") chmodSync(brokerPath, 0o600);
    }
  } catch (error) { closeBroker?.(); server.close(); throw error; }
  const stopEvents = grants ? options.wallet.on(event => {
    if (event.type === "job") grants.changed(event.jobId);
  }) : undefined;
  return {
    socketPath: options.socketPath,
    close() {
      stopEvents?.();
      closeBroker?.();
      return new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
    },
  };
}
