import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../tests-integration/package.json", import.meta.url));
const { BorshCoder } = require("@coral-xyz/anchor");
const { PublicKey } = require("@solana/web3.js");
const bs58 = require("bs58");

const idl = JSON.parse(
  readFileSync(new URL("../../artifacts/anchor/idl/agenc_coordination.json", import.meta.url)),
);
const coder = new BorshCoder(idl);
export const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const program = idl.address;
const commitment = "finalized";
const hex = (bytes) => Buffer.from(bytes).toString("hex");
export const variant = (value) => Object.keys(value)[0];
export const key = (value) => new PublicKey(value).toBase58();
const keyBytes = (value) => new PublicKey(value).toBuffer();
function pda(prefix, ...seeds) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(prefix), ...seeds.map((s) => (typeof s === "string" ? keyBytes(s) : Buffer.from(s)))],
    new PublicKey(program),
  )[0].toBase58();
}

export async function boundedRead(url, init, limit) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Response exceeds the byte limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const reads = new Set([
  "getGenesisHash",
  "getAccountInfo",
  "getProgramAccounts",
  "getSignaturesForAddress",
  "getTransaction",
]);
export function rpcReader(url) {
  return async (method, params = []) => {
    if (!reads.has(method)) throw new Error("Unsupported RPC read");
    let bytes;
    try {
      bytes = await boundedRead(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        },
        16 * 1024 * 1024,
      );
    } catch (error) {
      // An endpoint can contain a private credential. Keep it out of diagnostics.
      const status = /^HTTP [0-9]{3}$/.test(error.message) ? " (" + error.message + ")" : "";
      throw new Error(`${method} could not read the RPC response${status}`);
    }
    let reply;
    try {
      reply = JSON.parse(bytes);
    } catch {
      throw new Error(`${method} returned invalid JSON`);
    }
    if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || reply.error || !Object.hasOwn(reply, "result"))
      throw new Error(
        `${method} failed (RPC ${Number.isInteger(reply?.error?.code) ? reply.error.code : "invalid response"})`,
      );
    return reply.result;
  };
}

function discriminator(name) {
  return idl.accounts.find((a) => a.name === name).discriminator;
}

function accountBytes(account) {
  if (
    account?.owner !== program ||
    account.executable !== false ||
    !Array.isArray(account.data) ||
    account.data.length !== 2 ||
    account.data[1] !== "base64" ||
    typeof account.data[0] !== "string"
  )
    throw new Error("Invalid owner or account encoding");
  const bytes = Buffer.from(account.data[0], "base64");
  if (bytes.toString("base64") !== account.data[0]) throw new Error("Invalid base64 account data");
  return bytes;
}

function decode(account, name) {
  return coder.accounts.decode(name, accountBytes(account));
}

async function accountInfo(rpc, address) {
  const result = await rpc("getAccountInfo", [address, { encoding: "base64", commitment }]);
  if (!result || !Object.hasOwn(result, "value") || result.value === undefined)
    throw new Error("Invalid account response");
  return result.value;
}

async function read(rpc, address, name, bindings = {}) {
  const info = await accountInfo(rpc, address);
  if (info === null) return null;
  const account = decode(info, name);
  for (const [field, expected] of Object.entries(bindings)) {
    if (String(account[field]) !== expected) throw new Error(`${name} has a different ${field}`);
  }
  return account;
}

async function scan(rpc, name, more = []) {
  const filters = [{ memcmp: { offset: 0, bytes: bs58.encode(Buffer.from(discriminator(name))) } }, ...more];
  return rpc("getProgramAccounts", [program, { encoding: "base64", commitment, filters }]);
}

async function signatures(rpc, address) {
  const entries = await rpc("getSignaturesForAddress", [address, { commitment, limit: 32 }]);
  if (
    !Array.isArray(entries) ||
    entries.length > 32 ||
    entries.some(
      (entry) =>
        typeof entry?.signature !== "string" ||
        !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(entry.signature) ||
        bs58.decode(entry.signature).length !== 64 ||
        !Object.hasOwn(entry, "err"),
    )
  )
    throw new Error("Invalid signature history");
  return entries;
}

async function transaction(rpc, signature) {
  const tx = await rpc("getTransaction", [
    signature,
    { encoding: "json", commitment, maxSupportedTransactionVersion: 0 },
  ]);
  if (tx !== null && tx?.transaction?.signatures?.[0] !== signature)
    throw new Error("Transaction signature mismatch");
  return tx;
}

function caseAccount(address, info) {
  const bytes = accountBytes(info);
  for (const name of ["Dispute", "DisputeBond"]) {
    if (!bytes.subarray(0, 8).equals(Buffer.from(discriminator(name)))) continue;
    const data = coder.accounts.decode(name, bytes);
    const task = String(data.task);
    const derived =
      name === "Dispute" ? pda("dispute", data.dispute_id) : pda("dispute_bond", String(data.subject));
    if (derived !== address) throw new Error("Invalid dispute PDA binding");
    if (name === "DisputeBond" && ![0, 1].includes(data.kind)) throw new Error("Unknown bond kind");
    if (name === "DisputeBond" && data.kind === 0 && String(data.subject) !== task)
      throw new Error("Rejection bond names a different subject");
    return { name, address, data, task };
  }
  throw new Error("Expected a Dispute or DisputeBond account");
}

export async function openCases(rpc) {
  const cases = [];
  for (const name of ["Dispute", "DisputeBond"]) {
    for (const { pubkey, account } of await scan(rpc, name)) {
      const row = caseAccount(pubkey, account);
      if (row.name !== name) throw new Error("Unexpected account type in dispute scan");
      if (
        name === "Dispute"
          ? ["Active", "SettlementPending"].includes(variant(row.data.status))
          : row.data.kind === 0
      )
        cases.push(row);
    }
  }
  return cases.sort((a, b) => a.address.localeCompare(b.address));
}

export async function oneCase(rpc, address) {
  const info = await accountInfo(rpc, address);
  if (info === null) return archivedRejection(rpc, address);
  const row = caseAccount(address, info);
  if (row.name === "DisputeBond" && row.data.kind === 1) {
    const parent = await accountInfo(rpc, String(row.data.subject));
    if (!parent) throw new Error("Task dispute named by the bond was not found");
    const dispute = caseAccount(String(row.data.subject), parent);
    if (
      dispute.name !== "Dispute" ||
      dispute.task !== row.task ||
      String(dispute.data.initiator_authority) !== String(row.data.filer) ||
      !dispute.data.created_at.eq(row.data.filed_at)
    )
      throw new Error("Task dispute bond binding mismatch");
    return dispute;
  }
  return row;
}

// Static message keys precede lookup-table writable and readonly addresses.
async function filingInstruction(rpc, row, creator, notes) {
  const name = row.name === "Dispute" ? "initiate_dispute" : "dispute_rejection";
  const layout = idl.instructions.find((i) => i.name === name);
  const target = row.name === "Dispute" ? "dispute" : "dispute_bond";
  const history = await signatures(rpc, row.address);
  for (const entry of history) {
    if (entry.err !== null) continue;
    const tx = await transaction(rpc, entry.signature);
    if (tx?.meta?.err !== null) continue;
    const msg = tx.transaction.message;
    const loaded = tx.meta.loadedAddresses;
    const keys = [...msg.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    const inner = (tx.meta.innerInstructions ?? []).flatMap((group) => group.instructions);
    const matches = [];
    for (const ix of [...msg.instructions, ...inner]) {
      if (keys[ix.programIdIndex] !== program) continue;
      const accounts = Object.fromEntries(layout.accounts.map((a, i) => [a.name, keys[ix.accounts[i]]]));
      if (accounts[target] !== row.address || accounts.task !== row.task) continue;
      const decoded = coder.instruction.decode(ix.data, "base58");
      if (decoded?.name !== name) continue;
      if (
        name === "initiate_dispute" &&
        (hex(decoded.data.evidence_hash) !== hex(row.data.evidence_hash) ||
          hex(decoded.data.dispute_id) !== hex(row.data.dispute_id) ||
          pda("task", creator, decoded.data.task_id) !== row.task ||
          accounts.agent !== String(row.data.initiator) ||
          accounts.authority !== String(row.data.initiator_authority) ||
          (row.data.initiated_by_creator && accounts.worker_agent !== String(row.data.defendant)))
      )
        continue;
      if (
        name === "dispute_rejection" &&
        (accounts.authority !== String(row.data.filer) ||
          (row.worker &&
            (accounts.worker !== row.worker ||
              hex(decoded.data.evidence_hash) !== hex(row.data.evidence_hash))))
      )
        continue;
      const filing = {
        accounts,
        hash: hex(decoded.data.evidence_hash),
        reason: decoded.data.evidence ?? decoded.data.evidence_uri,
        signature: entry.signature,
      };
      if (name === "initiate_dispute" && msg.instructions.includes(ix)) return filing;
      matches.push(filing);
    }
    // A caller can catch a failed inner invocation. Also, a live rejection
    // bond has no evidence hash. Bind its instruction to the committed event.
    if (matches.length === 1) {
      const [m] = matches;
      const confirmed = committedEvents(tx.meta.logMessages).some(({ name: event, data }) => {
        if (event === "RejectionDisputed" && name === "dispute_rejection") {
          return (
            String(data.task) === row.task &&
            String(data.claim) === m.accounts.claim &&
            String(data.worker_agent) === m.accounts.worker &&
            String(data.filer) === String(row.data.filer) &&
            data.timestamp.eq(row.data.filed_at) &&
            data.ruling_deadline.eq(row.data.ruling_deadline) &&
            data.bond_amount.eq(row.data.amount) &&
            hex(data.evidence_hash) === m.hash
          );
        }
        return (
          event === "DisputeInitiated" &&
          name === "initiate_dispute" &&
          hex(data.dispute_id) === hex(row.data.dispute_id) &&
          String(data.initiator) === String(row.data.initiator)
        );
      });
      if (confirmed) return m;
    }
  }
  notes.push("Filing instruction unavailable in the latest 32 signatures. Check archival history.");
  return null;
}

// A failed CPI can emit logs even when its caller handles the error. Keep
// events only after the invocation and all its ancestors return successfully.
function committedEvents(logs) {
  const stack = [];
  const events = [];
  for (const line of logs ?? []) {
    const start = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (start) {
      if (Number(start[2]) !== stack.length + 1) throw new Error("Incomplete invocation logs");
      stack.push({ program: start[1], events: [] });
      continue;
    }
    const end = /^Program (\w+) (success|failed:.*)$/.exec(line);
    if (end) {
      const frame = stack.pop();
      if (frame?.program !== end[1]) throw new Error("Incomplete invocation logs");
      if (end[2] === "success") (stack.at(-1)?.events ?? events).push(...frame.events);
      continue;
    }
    if (stack.at(-1)?.program === program && line.startsWith("Program data: ")) {
      const event = coder.events.decode(line.slice(14));
      if (event) stack.at(-1).events.push(event);
    }
  }
  if (stack.length || logs?.includes("Log truncated")) throw new Error("Incomplete invocation logs");
  return events;
}

// A settled rejection bond is closed. Recover its case only from an emitted
// filing whose task derives the supplied PDA. A missing account alone proves nothing.
async function archivedRejection(rpc, address) {
  const entries = await signatures(rpc, address);
  const settlements = [];
  for (const entry of entries) {
    if (entry.err !== null) continue;
    const tx = await transaction(rpc, entry.signature);
    if (tx?.meta?.err !== null) continue;
    for (const { name, data: ev } of committedEvents(tx.meta.logMessages).toReversed()) {
      if (!["RejectionDisputed", "RejectionDisputeSettled"].includes(name)) continue;
      const task = String(ev.task);
      if (pda("dispute_bond", task) !== address) continue;
      if (name === "RejectionDisputeSettled") {
        settlements.push({ data: ev, signature: entry.signature });
        continue;
      }
      if (String(ev.claim) !== pda("claim", task, String(ev.worker_agent))) continue;
      return {
        name: "DisputeBond",
        address,
        task,
        archived: true,
        worker: String(ev.worker_agent),
        settlement: settlements.find(
          (s) =>
            String(s.data.task) === task &&
            s.data.bond_amount.eq(ev.bond_amount) &&
            s.data.timestamp.gte(ev.timestamp),
        ),
        data: {
          filer: ev.filer,
          evidence_hash: ev.evidence_hash,
          amount: ev.bond_amount,
          filed_at: ev.timestamp,
          ruling_deadline: ev.ruling_deadline,
        },
      };
    }
  }
  throw new Error("Dispute account absent. No bound rejection filing in the latest 32 finalized signatures.");
}

async function claimHistory(rpc, claim, task, worker, opened, job, notes) {
  const events = [];
  let complete = true;
  try {
    const entries = await signatures(rpc, claim);
    if (entries.length === 32) notes.push("Claim history is limited to the latest 32 signatures.");
    for (const entry of entries.toReversed()) {
      if (entry.err !== null || entry.blockTime > opened) continue;
      const tx = await transaction(rpc, entry.signature);
      if (!tx?.meta?.logMessages?.length || tx.meta.logMessages.includes("Log truncated")) {
        complete = false;
        continue;
      }
      if (tx.meta.err !== null) continue;
      for (const event of committedEvents(tx.meta.logMessages)) {
        const d = event.data;
        if (String(d.worker) !== worker) continue;
        if (event.name === "TaskClaimed") {
          if (!job || hex(d.task_id) !== hex(job.task_id)) continue;
        } else if (
          !["TaskResultSubmitted", "TaskResultRejected", "TaskRejectFrozen", "TaskChangesRequested"].includes(
            event.name,
          ) ||
          String(d.task) !== task ||
          String(d.claim) !== claim
        )
          continue;
        if (Number(d.submitted_at ?? d.rejected_at ?? d.timestamp) <= opened)
          events.push({ ...event, signature: entry.signature });
      }
    }
    if (!complete) notes.push("Some claim transaction logs were unavailable.");
  } catch {
    complete = false;
    notes.push("Claim history unavailable or incomplete.");
  }
  return { events, complete };
}

export async function chainEvidence(rpc, row) {
  const { address, task, data } = row;
  const rejection = row.name === "DisputeBond";
  const notes = [];
  const taskInfo = await accountInfo(rpc, task);
  if (taskInfo === null) throw new Error("Task account missing");
  const bytes = accountBytes(taskInfo);
  const marker = bytes.subarray(0, 8).equals(Buffer.from(discriminator("TaskMarker")))
    ? coder.accounts.decode("TaskMarker", bytes)
    : null;
  if (marker) {
    if (
      bytes.length !== coder.accounts.size("TaskMarker") ||
      ![3, 4].includes(marker.status) ||
      (marker.flags & ~3) !== 0 ||
      marker._reserved.some((n) => n !== 0)
    )
      throw new Error("Invalid compacted task marker");
    notes.push("Task compacted. The marker contains only terminal state.");
  }
  const job = marker ? null : coder.accounts.decode("Task", bytes);
  if (job && task !== pda("task", String(job.creator), job.task_id))
    throw new Error("Task PDA binding mismatch");
  const creator = String((job ?? marker).creator);
  if (!rejection && variant(data.status) === "Active" && (!job || variant(job.status) !== "Disputed"))
    throw new Error("Active dispute and task disagree");
  if (
    !rejection &&
    (data.initiated_by_creator !== (creator === String(data.initiator_authority)) ||
      (!data.initiated_by_creator && String(data.initiator) !== String(data.defendant)))
  )
    throw new Error("Task dispute party binding mismatch");
  if (
    rejection &&
    !row.archived &&
    (!job || variant(job.status) !== "RejectFrozen" || String(data.respondent) !== creator)
  )
    throw new Error("Rejection bond and task disagree");
  const filing = await filingInstruction(rpc, row, creator, notes).catch(() => {
    notes.push("Filing transaction history could not be read.");
    return null;
  });
  const pointer = await read(rpc, pda("task_job_spec", task), "TaskJobSpec", {
    task,
    creator,
  });
  const config = await read(rpc, pda("task_validation", task), "TaskValidationConfig", {
    task,
    creator,
  });
  let worker = rejection ? (row.worker ?? filing?.accounts.worker) : String(data.defendant);
  if (rejection && !worker) {
    // When archival history is missing, match the rejected submission to the
    // bond filer's agent authority. Multiple matching agents are ambiguous.
    const candidates = [];
    for (const { pubkey, account } of await scan(rpc, "TaskSubmission", [
      { memcmp: { offset: 8, bytes: task } },
    ])) {
      const s = decode(account, "TaskSubmission");
      const agent = String(s.worker);
      const claim = pda("claim", task, agent);
      if (
        String(s.task) !== task ||
        String(s.claim) !== claim ||
        pubkey !== pda("task_submission", claim) ||
        variant(s.status) !== "Rejected" ||
        s._reserved[2] !== 1 ||
        Number(s.rejected_at) > Number(data.filed_at)
      )
        continue;
      const registration = await read(rpc, agent, "AgentRegistration");
      if (
        registration &&
        agent === pda("agent", registration.agent_id) &&
        String(registration.authority) === String(data.filer)
      )
        candidates.push(agent);
    }
    if (candidates.length === 1) worker = candidates[0];
    else notes.push("No unique rejected submission could be bound to the filer.");
  }
  const claimPda = worker ? pda("claim", task, worker) : null;
  const submissionPda = claimPda ? pda("task_submission", claimPda) : null;
  if (
    rejection &&
    filing &&
    (filing.accounts.claim !== claimPda || filing.accounts.task_submission !== submissionPda)
  )
    throw new Error("Filing names another claim or submission");
  let claim = worker && (await read(rpc, claimPda, "TaskClaim", { task, worker }));
  let submission =
    worker && (await read(rpc, submissionPda, "TaskSubmission", { task, worker, claim: claimPda }));
  const opened = Number(data.created_at ?? data.filed_at);
  if (claim && Number(claim.claimed_at) > opened) {
    notes.push("Claim reused after filing. Its current delivery was excluded.");
    claim = null;
  }
  if (
    submission &&
    (Number(submission.submitted_at) > opened ||
      Number(submission.submitted_at) < Number(claim?.claimed_at ?? 0))
  ) {
    notes.push("Submission belongs to a different claim round. Its current delivery was excluded.");
    submission = null;
  }
  if (
    rejection &&
    !row.archived &&
    submission &&
    (variant(submission.status) !== "Rejected" ||
      submission._reserved[2] !== 1 ||
      Number(submission.rejected_at) < Number(submission.submitted_at) ||
      Number(submission.rejected_at) > opened)
  )
    throw new Error("Submission does not match the disputed rejection");
  const { events: history, complete } = claimPda
    ? await claimHistory(rpc, claimPda, task, worker, opened, job, notes)
    : { events: [], complete: false };
  const roundStart = history.findLastIndex((e) => ["TaskClaimed", "TaskResultSubmitted"].includes(e.name));
  const start = history[roundStart];
  if (
    !submission &&
    complete &&
    start?.name === "TaskResultSubmitted" &&
    Number(start.data.submitted_at) >= Number(claim?.claimed_at ?? 0)
  )
    submission = start.data;
  // A claim mirrors mutable delivery bytes and has no separate submission timestamp.
  // Use it alone only for a completion dated on or before this filing.
  const completedClaim =
    claim?.is_completed &&
    Number(claim.completed_at) >= Number(claim.claimed_at) &&
    Number(claim.completed_at) > 0 &&
    Number(claim.completed_at) <= opened
      ? claim
      : null;
  const rejectionEvent =
    complete &&
    start?.name === "TaskResultSubmitted" &&
    submission &&
    start.data.submitted_at.eq(submission.submitted_at) &&
    start.data.submission_count === submission.submission_count &&
    hex(start.data.proof_hash) === hex(submission.proof_hash)
      ? history
          .slice(roundStart + 1)
          .findLast((e) => ["TaskResultRejected", "TaskRejectFrozen"].includes(e.name))
      : null;
  return {
    address,
    task,
    data,
    rejection,
    archived: row.archived,
    settlement: row.settlement,
    notes,
    job,
    marker,
    creator,
    worker,
    pointer,
    config,
    filing,
    claim,
    submission,
    completedClaim,
    rejectionEvent,
    claimPda,
    submissionPda,
    history,
  };
}
