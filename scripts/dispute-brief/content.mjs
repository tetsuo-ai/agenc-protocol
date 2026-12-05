import { createHash } from "node:crypto";
import { splitDelivery, deliveryFileProblem } from "../../packages/agenc-wallet/src/client/delivery-files.ts";
import { boundedRead } from "./chain.mjs";

const site = "https://agenc.ag";
const api = "https://api.agenc.ag";
const registry = "https://marketplace.agenc.tech";
const blob = "https://hppmdbethfb8gze5.public.blob.vercel-storage.com";
const publicHosts = new Set([site, api, registry, blob]);
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const hash = (bytes) =>
  bytes?.length === 32 && bytes.some((b) => b !== 0) ? Buffer.from(bytes).toString("hex") : null;
export const utf8 = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

function canonical(value) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("Nonfinite JSON number");
    return v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v;
  });
}

export function publicRead(url) {
  const u = new URL(url);
  if (!publicHosts.has(u.origin) || u.username || u.password) throw new Error("Unsupported public source");
  return boundedRead(url, { method: "GET" }, 256 * 1024);
}

function showBytes(bytes) {
  try {
    // Preserve a leading BOM in evidence. It is part of the committed bytes.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return { encoding: "UTF-8", text };
  } catch {
    /* Binary data is reproduced as base64. */
  }
  return { encoding: "base64", text: Buffer.from(bytes).toString("base64") };
}

async function artifact(get, h) {
  const url = `${blob}/artifacts/${h}`;
  const bytes = await get(url);
  if (digest(bytes) !== h) throw new Error("Artifact SHA-256 mismatch");
  return { bytes, url };
}

async function jobSpec(pointer, get) {
  if (!pointer) throw new Error("No TaskJobSpec account");
  const expected = hash(pointer.job_spec_hash);
  if (!expected) throw new Error("Empty job spec commitment");
  const uri = pointer.job_spec_uri;
  const storeUrl = `${registry}/api/job-specs/${expected}`;
  let url = storeUrl;
  if (uri !== `agenc://job-spec/sha256/${expected}` && uri !== storeUrl) {
    const pinned = new URL(uri);
    if (pinned.protocol !== "https:" || pinned.username || pinned.password)
      throw new Error("Unsupported job spec URI or URI hash mismatch");
    if (publicHosts.has(pinned.origin)) {
      if (
        ![`/api/job-specs/${expected}`, `/job-specs/${expected}.json`].includes(pinned.pathname) ||
        pinned.search ||
        pinned.hash
      ) {
        throw new Error("Job spec URI hash mismatch");
      }
      url = pinned.href;
    }
    // For an external host, look for a registry copy by its on-chain digest.
  }
  const doc = JSON.parse(utf8(await get(url)));
  if (!doc?.payload || Array.isArray(doc.payload) || typeof doc.payload !== "object")
    throw new Error("Invalid job spec envelope");
  const actual = digest(canonical(doc.payload));
  if (actual !== expected) throw new Error(`Job spec SHA-256 mismatch. Computed ${actual}`);
  if (
    doc.integrity?.algorithm !== "sha256" ||
    doc.integrity?.canonicalization !== "json-stable-v1" ||
    doc.integrity?.payloadHash !== actual
  ) {
    throw new Error("Invalid job spec integrity declaration");
  }
  return { payload: doc.payload, hash: actual, url };
}

function slotBytes(bytes) {
  const b = Buffer.from(bytes);
  let length = b.length;
  while (length && b[length - 1] === 0) length--;
  return b.subarray(0, length);
}

export function decodeSlot(bytes) {
  return showBytes(slotBytes(bytes));
}

async function delivery(chain, get) {
  const record = chain.submission ?? chain.completedClaim;
  if (!record) throw new Error("No bound submission or claim");
  const proof = hash(record.proof_hash);
  if (!proof) throw new Error("No delivery proof hash");
  const raw = slotBytes(record.result_data);
  const slot = showBytes(raw);
  const compact = /^ag:\/\/a\/([\w-]{43})$/.exec(slot.text);
  if (
    slot.text.startsWith("ag://a/") &&
    (!compact || Buffer.from(compact[1], "base64url").toString("base64url") !== compact[1])
  )
    throw new Error("Malformed compact result pointer");
  const pointer = compact
    ? Buffer.from(compact[1], "base64url").toString("hex")
    : /^[a-f0-9]{64}$/.test(slot.text)
      ? slot.text
      : null;
  if (pointer && pointer !== proof) throw new Error("Result pointer conflicts with proof hash");
  let source = "On-chain result_data";
  const fullSlot = Buffer.from(record.result_data);
  let bytes = raw.length && digest(fullSlot) === proof ? fullSlot : raw;
  if (!bytes.length || digest(bytes) !== proof) {
    const remote = await artifact(get, proof);
    bytes = remote.bytes;
    source = remote.url;
  }
  const body = showBytes(bytes);
  const files = [];
  if (body.encoding === "UTF-8") {
    for (const file of splitDelivery(body.text).files) {
      try {
        const part = await artifact(get, file.sha256);
        const issue = deliveryFileProblem(file.name, part.bytes);
        if (part.bytes.length !== file.bytes || issue) throw new Error("File size or type mismatch");
        const preview =
          file.type.startsWith("text/") || file.type === "application/json" ? { text: utf8(part.bytes) } : {};
        files.push({ ...file, status: "verified", url: part.url, ...preview });
      } catch (e) {
        files.push({ ...file, status: e.message });
      }
    }
  }
  let encrypted = body.text.startsWith("agenc.private-output.");
  try {
    encrypted ||= Boolean(JSON.parse(body.text)?.ciphertextUri);
  } catch {
    /* Plain text. */
  }
  return { proof, source, ...body, files, encrypted };
}

async function optional(action, notes, label) {
  try {
    return await action();
  } catch (e) {
    notes.push(`${label}: ${e.message}`);
    return null;
  }
}

// Validate the v1 envelope before attributing any thread text. Hash the whole
// envelope, including its role, parent, task, and attachment references.
function threadMessage(m, task) {
  const hex32 = /^[0-9a-f]{64}$/;
  if (
    !m ||
    Object.keys(m).length !== 7 ||
    m.v !== 1 ||
    m.taskPda !== task ||
    !["buyer", "worker"].includes(m.role) ||
    typeof m.body !== "string" ||
    m.body.length > 16384 ||
    !Number.isSafeInteger(m.ts) ||
    m.ts < 0 ||
    !(m.parentHash === null || (typeof m.parentHash === "string" && hex32.test(m.parentHash))) ||
    !Array.isArray(m.attachments) ||
    m.attachments.length > 32
  )
    return false;
  return m.attachments.every((a) => {
    if (
      !a ||
      Object.keys(a).length !== 2 ||
      typeof a.hash !== "string" ||
      !hex32.test(a.hash) ||
      typeof a.uri !== "string" ||
      a.uri.length > 2048
    )
      return false;
    const url = URL.parse(a.uri);
    return url && ["https:", "agenc:"].includes(url.protocol) && !url.username && !url.password;
  });
}

export async function collectContent(chain, get = publicRead) {
  const notes = [...chain.notes];
  const spec = await optional(
    async () => {
      const cutoff =
        chain.claim?.claimed_at ??
        chain.submission?.submitted_at ??
        chain.data.created_at ??
        chain.data.filed_at;
      if (Number(chain.pointer?.updated_at) > Number(cutoff))
        throw new Error("Spec pointer changed after the claim, delivery or filing");
      return jobSpec(chain.pointer, get);
    },
    notes,
    "Job spec",
  );
  const delivered = await optional(() => delivery(chain, get), notes, "Delivery");
  const filerRole = chain.rejection || !chain.data.initiated_by_creator ? "worker" : "buyer";
  const evidenceHash = hash(chain.data.evidence_hash) ?? chain.filing?.hash ?? null;
  const sub = chain.submission;
  const opened = Number(chain.data.created_at ?? chain.data.filed_at);
  // An account's zero hash is authoritative for its round. Reconstruct the
  // commitment from events only when reconstructing the submission itself.
  const rejectionHash = sub?.status
    ? Number(sub.rejected_at) >= Number(sub.submitted_at) && Number(sub.rejected_at) <= opened
      ? hash(sub.rejection_hash)
      : null
    : hash(chain.rejectionEvent?.data.rejection_hash);
  const statements = [];
  const sources = [];
  for (const [label, role, h] of [
    ["Rejection", "buyer", rejectionHash],
    ["Filing", filerRole, evidenceHash],
  ]) {
    if (!h) continue;
    const source = await optional(() => artifact(get, h), notes, label + " artifact");
    if (source)
      statements.push({
        role,
        source: source.url,
        basis: label + " hash verified",
        hash: h,
        ...showBytes(source.bytes),
      });
  }
  if (chain.filing?.reason)
    statements.push({
      role: filerRole,
      source: chain.filing.signature,
      basis:
        digest(chain.filing.reason) === evidenceHash
          ? "Filing text hash verified"
          : "Recorded filing text or URI. Referenced content is separate.",
      text: chain.filing.reason,
    });
  const threadUrl = `${registry}/api/task-threads/${chain.task}`;
  await optional(
    async () => {
      const { messages } = JSON.parse(utf8(await get(threadUrl)));
      if (!Array.isArray(messages) || messages.length > 256) throw new Error("Unexpected thread format");
      for (const m of messages) {
        if (!threadMessage(m, chain.task)) {
          notes.push("Ignored a malformed or unrelated thread message.");
          continue;
        }
        const h = digest(canonical(m));
        const anchored =
          (m.role === "buyer" && h === rejectionHash) || (m.role === filerRole && h === evidenceHash);
        statements.push({
          role: m.role,
          basis: anchored ? "Thread hash verified on chain" : "Public thread, claimed role only",
          source: threadUrl,
          text: m.body,
          attachments: m.attachments,
          hash: h,
        });
      }
    },
    notes,
    "Public task thread",
  );
  const taskUrl = `${api}/api/tasks/${chain.task}`;
  const publicTask = await optional(
    async () => JSON.parse(utf8(await get(taskUrl))),
    notes,
    "Public task API",
  );
  if (publicTask?.task?.pda === chain.task) sources.push({ url: taskUrl, data: publicTask.task });
  else if (publicTask) notes.push("Public task response did not identify this task.");
  const resolved = chain.settlement?.data ?? chain.data;
  if (hash(resolved.rationale_hash)) {
    const h = hash(resolved.rationale_hash);
    const ruling = await optional(() => artifact(get, h), notes, "Resolver rationale");
    sources.push({
      role: "resolver",
      resolver: String(resolved.resolved_by),
      hash: h,
      uri: resolved.rationale_uri,
      ...(ruling && { verified: showBytes(ruling.bytes), source: ruling.url }),
    });
  }
  const timeline = {
    claimAt: chain.claim?.claimed_at?.toString(),
    submitAt: chain.submission?.submitted_at?.toString(),
    taskDeadline: chain.job?.deadline?.toString(),
    rejectionAt: chain.submission?.rejected_at?.toString(),
    openedAt: (chain.data.created_at ?? chain.data.filed_at).toString(),
  };
  return { spec, delivered, evidenceHash, rejectionHash, statements, sources, notes, timeline };
}
