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
    const reply = JSON.parse(bytes);
    if (reply.error || !Object.hasOwn(reply, "result"))
      throw new Error(`${method} failed (RPC ${reply.error?.code ?? "invalid response"})`);
    return reply.result;
  };
}

function discriminator(name) {
  return idl.accounts.find((a) => a.name === name).discriminator;
}

function decode(account, name) {
  if (account.owner !== program || account.executable || account.data?.[1] !== "base64")
    throw new Error(`Invalid owner or encoding for ${name}`);
  return coder.accounts.decode(name, Buffer.from(account.data[0], "base64"));
}

async function accountInfo(rpc, address) {
  return (await rpc("getAccountInfo", [address, { encoding: "base64", commitment }])).value;
}

async function read(rpc, address, name, bindings = {}) {
  const info = await accountInfo(rpc, address);
  if (!info) return null;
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

function caseAccount(address, info) {
  const bytes = Buffer.from(info.data[0], "base64");
  for (const name of ["Dispute", "DisputeBond"]) {
    if (!bytes.subarray(0, 8).equals(Buffer.from(discriminator(name)))) continue;
    const data = decode(info, name);
    const task = String(data.task);
    const derived =
      name === "Dispute" ? pda("dispute", data.dispute_id) : pda("dispute_bond", String(data.subject));
    if (derived !== address) throw new Error("Invalid dispute PDA binding");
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
  if (!info) return archivedRejection(rpc, address);
  const row = caseAccount(address, info);
  if (row.name === "DisputeBond" && row.data.kind === 1) {
    const parent = await accountInfo(rpc, String(row.data.subject));
    if (!parent) throw new Error("Task dispute named by the bond was not found");
    const dispute = caseAccount(String(row.data.subject), parent);
    if (dispute.name !== "Dispute" || dispute.task !== row.task)
      throw new Error("Task dispute bond binding mismatch");
    return dispute;
  }
  if (row.name === "DisputeBond" && row.data.kind !== 0) throw new Error("Unknown bond kind");
  return row;
}

// Static message keys precede lookup-table writable and readonly addresses.
async function filingInstruction(rpc, row, notes) {
  const name = row.name === "Dispute" ? "initiate_dispute" : "dispute_rejection";
  const layout = idl.instructions.find((i) => i.name === name);
  const target = row.name === "Dispute" ? "dispute" : "dispute_bond";
  const history = await rpc("getSignaturesForAddress", [row.address, { commitment, limit: 32 }]);
  for (const entry of history) {
    if (entry.err) continue;
    const tx = await rpc("getTransaction", [
      entry.signature,
      { encoding: "json", commitment, maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx?.meta || tx.meta.err) continue;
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
      if (name === "initiate_dispute" && hex(decoded.data.evidence_hash) !== hex(row.data.evidence_hash))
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
      if (msg.instructions.includes(ix)) return filing;
      matches.push(filing);
    }
    // A caller can catch a failed inner invocation. Attribute its argument text
    // only if there is a unique matching instruction and a committed filing event.
    if (matches.length === 1) {
      const [m] = matches;
      const confirmed = committedEvents(tx.meta.logMessages).some(({ name: event, data }) => {
        if (event === "RejectionDisputed" && name === "dispute_rejection") {
          return (
            String(data.task) === row.task &&
            String(data.claim) === m.accounts.claim &&
            String(data.worker_agent) === m.accounts.worker &&
            String(data.filer) === String(row.data.filer) &&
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
      if (Number(start[2]) !== stack.length + 1) return [];
      stack.push({ program: start[1], events: [] });
      continue;
    }
    const end = /^Program (\w+) (success|failed:.*)$/.exec(line);
    if (end) {
      const frame = stack.pop();
      if (frame?.program !== end[1]) return [];
      if (end[2] === "success") (stack.at(-1)?.events ?? events).push(...frame.events);
      continue;
    }
    if (stack.at(-1)?.program === program && line.startsWith("Program data: ")) {
      const event = coder.events.decode(line.slice(14));
      if (event) stack.at(-1).events.push(event);
    }
  }
  return events;
}

// A settled rejection bond is closed. Recover its case only from an emitted
// filing whose task derives the supplied PDA. A missing account alone proves nothing.
async function archivedRejection(rpc, address) {
  const entries = await rpc("getSignaturesForAddress", [address, { commitment, limit: 32 }]);
  const settlements = [];
  for (const entry of entries) {
    if (entry.err) continue;
    const tx = await rpc("getTransaction", [
      entry.signature,
      { encoding: "json", commitment, maxSupportedTransactionVersion: 0 },
    ]);
    if (!tx?.meta || tx.meta.err) continue;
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
        settlement: settlements.find((s) => String(s.data.task) === task),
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
  try {
    const entries = await rpc("getSignaturesForAddress", [claim, { commitment, limit: 32 }]);
    if (entries.length === 32) notes.push("Claim history is limited to the latest 32 signatures.");
    let unavailable = false;
    for (const entry of entries.toReversed()) {
      if (entry.err || entry.blockTime > opened) continue;
      const tx = await rpc("getTransaction", [
        entry.signature,
        { encoding: "json", commitment, maxSupportedTransactionVersion: 0 },
      ]);
      if (!tx?.meta?.logMessages) {
        unavailable = true;
        continue;
      }
      if (tx.meta.err) continue;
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
    if (unavailable) notes.push("Some claim transaction logs were unavailable.");
  } catch {
    notes.push("Claim history unavailable or incomplete.");
  }
  return events;
}

export async function chainEvidence(rpc, row) {
  const { address, task, data } = row;
  const rejection = row.name === "DisputeBond";
  const notes = [];
  const taskInfo = await accountInfo(rpc, task);
  const marker =
    taskInfo &&
    Buffer.from(taskInfo.data[0], "base64")
      .subarray(0, 8)
      .equals(Buffer.from(discriminator("TaskMarker")))
      ? decode(taskInfo, "TaskMarker")
      : null;
  if (marker) notes.push("Task compacted. The marker contains only terminal state.");
  const job = taskInfo && !marker ? decode(taskInfo, "Task") : null;
  if (job && task !== pda("task", String(job.creator), job.task_id))
    throw new Error("Task PDA binding mismatch");
  const creator = job || marker ? String((job ?? marker).creator) : null;
  if (
    rejection &&
    !row.archived &&
    job &&
    (variant(job.status) !== "RejectFrozen" || String(data.respondent) !== creator)
  )
    throw new Error("Rejection bond and task disagree");
  const filing = await filingInstruction(rpc, row, notes).catch(() => {
    notes.push("Filing transaction history could not be read.");
    return null;
  });
  const pointer = await read(rpc, pda("task_job_spec", task), "TaskJobSpec", {
    task,
    ...(creator && { creator }),
  });
  const config = await read(rpc, pda("task_validation", task), "TaskValidationConfig", {
    task,
    ...(creator && { creator }),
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
        variant(s.status) !== "Rejected"
      )
        continue;
      const registration = await read(rpc, agent, "AgentRegistration");
      if (String(registration?.authority) === String(data.filer)) candidates.push(agent);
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
  if (Number(claim?.claimed_at) > opened || Number(submission?.submitted_at) > opened) {
    notes.push("The claim or submission was reused after filing. Its current delivery was excluded.");
    claim = null;
    submission = null;
  }
  const history = claimPda ? await claimHistory(rpc, claimPda, task, worker, opened, job, notes) : [];
  const submitEvent = history.findLast((e) => e.name === "TaskResultSubmitted");
  const claimed = history.findLast((e) => e.name === "TaskClaimed");
  if (
    !submission &&
    submitEvent &&
    Number(submitEvent.data.submitted_at) >=
      Math.max(Number(claimed?.data.timestamp ?? 0), Number(claim?.claimed_at ?? 0))
  )
    submission = submitEvent.data;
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
    claimPda,
    submissionPda,
    history,
  };
}
