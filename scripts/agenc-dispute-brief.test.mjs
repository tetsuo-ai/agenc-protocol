import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chainEvidence, oneCase, openCases, program, rpcReader } from "./dispute-brief/chain.mjs";
import { collectContent, digest, publicRead } from "./dispute-brief/content.mjs";
import { consultModel, recommend, render } from "./dispute-brief/report.mjs";
import { fixture, readers } from "./test-fixtures/dispute-brief-fetch.mjs";

const ids = fixture.ids;
const cli = fileURLToPath(new URL("./agenc-dispute-brief", import.meta.url));
const preload = fileURLToPath(new URL("./test-fixtures/dispute-brief-fetch.mjs", import.meta.url));
const specUrl = Object.keys(fixture.content).find((url) => url.includes("/api/job-specs/"));
const artifactUrl = Object.keys(fixture.content).find((url) => fixture.content[url] === "blue");

function invoke(...args) {
  return spawnSync(process.execPath, ["--import", preload, cli, ...args], {
    env: { AGENC_RPC_URL: "https://rpc.fixture.invalid", AGENC_DISPUTE_MODEL_PROVIDER: "off" },
    encoding: "utf8",
  });
}
async function evidence(f = structuredClone(fixture), address = ids.bond) {
  const { get, rpc } = readers(f);
  const c = await chainEvidence(rpc, await oneCase(rpc, address));
  const e = await collectContent(c, get);
  return { c, e, rules: recommend(e) };
}

test("single rejection bond prints verified bytes, dated evidence and both statements", () => {
  const result = invoke(ids.bond);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  for (const fragment of [
    "Check verified.",
    "\n    blue\n",
    "I expected green.",
    "The spec asks for blue.",
    "Review window 86400 seconds. End 2026-11-22T12:02:00",
    "Deadline to contest rejection 2026-11-24T12:04:00",
    "Claim recorded at 2026-11-21T12:00:00",
    "Dispute opened by worker at 2026-11-21T12:06:00",
    "Public thread, claimed role only",
    "Pay the worker.** Confidence high.",
    "Pass: Return exactly: blue",
    "Signer review",
  ]) {
    assert.ok(result.stdout.includes(fragment), fragment);
  }
  assert.doesNotMatch(result.stdout, /Optional model opinion/);
});

test("all-open writes each case once and a parent bond resolves to its dispute", async () => {
  const result = invoke("--all-open");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...result.stdout.matchAll(/^Dispute PDA (\w+)$/gm)].map((m) => m[1]).sort(),
    [ids.bond, ids.dispute].sort(),
  );
  const parent = invoke(ids.parentBond);
  assert.equal(parent.status, 0, parent.stderr);
  assert.ok(parent.stdout.includes("Dispute PDA " + ids.dispute));
  assert.ok(parent.stdout.includes("Requested resolution Complete"));
  assert.match(invoke(ids.closed).stdout, /past the ruling stage/);
  const f = structuredClone(fixture);
  f.accounts = {};
  assert.deepEqual(await openCases(readers(f).rpc), []);
});

test("invalid addresses, foreign owners, wrong types and swapped PDAs are refused", async () => {
  assert.equal(invoke("bogus").status, 1);
  assert.equal(invoke(ids.task).status, 1);
  const f = structuredClone(fixture);
  f.accounts[ids.bond].owner = ids.task;
  await assert.rejects(evidence(f), /Invalid owner/);
  f.accounts[ids.dispute] = fixture.accounts[ids.closed];
  await assert.rejects(evidence(f, ids.dispute), /PDA binding/);
  f.accounts[ids.bond] = fixture.accounts[ids.bond];
  f.accounts[ids.submission] = fixture.accounts[ids.claim];
  await assert.rejects(evidence(f), /discriminator/i);
});

test("genesis guard runs before account reads and RPC has no write method", async () => {
  const rpc = rpcReader("https://rpc.fixture.invalid");
  await assert.rejects(rpc("sendTransaction"), /Unsupported RPC read/);
  assert.throws(() => publicRead("https://unrelated.invalid/x"), /Unsupported public source/);
  const wrongGenesis =
    "data:text/javascript," +
    encodeURIComponent(
      'globalThis.fetch = async (_, init) => { if (JSON.parse(init.body).method !== "getGenesisHash") throw Error("unexpected read"); return Response.json({result:"other"}); }',
    );
  const r = spawnSync(process.execPath, ["--import", wrongGenesis, cli, "--all-open"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mainnet genesis/);
  assert.equal(r.stdout, "");
});

test("archival gaps recover the worker by filer and derive the original review window", async () => {
  const f = structuredClone(fixture);
  f.signatures = {};
  const { c, e, rules } = await evidence(f);
  assert.equal(c.worker, ids.worker);
  assert.equal(c.filing, null);
  const doc = render(c, e, rules, null);
  assert.match(doc, /derived from Submit and config/);
  assert.match(doc, /Filing instruction unavailable/);
});

test("a successful Submit event recovers swept delivery and carries its original deadline", async () => {
  const f = structuredClone(fixture);
  delete f.accounts[ids.submission];
  delete f.accounts[ids.claim];
  const { c, e } = await evidence(f);
  assert.equal(e.delivered.text, "blue");
  assert.equal(c.history.at(-1).name, "TaskResultSubmitted");
  assert.equal(Number(c.submission.review_deadline_at) - Number(c.submission.submitted_at), 86400);
});

test("failed, foreign and rolled-back logs supply no delivery evidence", async () => {
  const f = structuredClone(fixture);
  delete f.accounts[ids.submission];
  delete f.accounts[ids.claim];
  const tx = f.transactions[f.signatures[ids.claim][0].signature];
  const event = tx.meta.logMessages[1];
  tx.meta.logMessages = [
    `Program ${ids.task} invoke [1]`,
    event,
    `Program ${program} invoke [2]`,
    event,
    `Program ${program} failed: custom error`,
    `Program ${ids.task} success`,
  ];
  assert.equal((await evidence(f)).e.delivered, null);
  tx.meta.err = { InstructionError: [0, "InvalidArgument"] };
  tx.meta.logMessages = fixture.transactions[f.signatures[ids.claim][0].signature].meta.logMessages;
  assert.equal((await evidence(f)).c.submission, null);
});

test("the filing read skips unrelated instructions, failed transactions and wrong program IDs", async () => {
  const f = structuredClone(fixture);
  const tx = f.transactions[f.signatures[ids.bond][0].signature];
  tx.transaction.message.accountKeys[0] = ids.worker;
  assert.equal((await evidence(f)).c.filing, null);
  tx.transaction.message.accountKeys[0] = program;
  tx.transaction.message.instructions[0].accounts[4] = 1;
  assert.equal((await evidence(f)).c.filing, null);
});

test("mismatched specs, envelope declarations and missing artifacts cannot support a ruling", async () => {
  const f = structuredClone(fixture);
  const doc = JSON.parse(f.content[specUrl]);
  f.content[specUrl] = JSON.stringify({ ...doc, payload: { title: "different" } });
  assert.match((await evidence(f)).e.notes.join(), /Job spec SHA-256 mismatch/);
  doc.integrity.payloadHash = "0".repeat(64);
  f.content[specUrl] = JSON.stringify(doc);
  assert.equal((await evidence(f)).e.spec, null);
  f.content[specUrl] = fixture.content[specUrl];
  f.content[artifactUrl] = "green";
  assert.match((await evidence(f)).e.notes.join(), /Artifact SHA-256 mismatch/);
  delete f.content[artifactUrl];
  const { e, rules } = await evidence(f);
  assert.equal(e.delivered, null);
  assert.deepEqual([rules.outcome, rules.confidence], ["Split", "Low"]);
});

test("SDK hash vectors verify under canonical payload hashing", async () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../packages/sdk-ts/tests/fixtures/job-spec-vectors.json", import.meta.url)),
  );
  const { c } = await evidence();
  for (const { payload, expectedHex } of vectors.vectors) {
    c.pointer.job_spec_hash = Buffer.from(expectedHex, "hex");
    c.pointer.job_spec_uri = "agenc://job-spec/sha256/" + expectedHex;
    const doc = {
      payload,
      integrity: { algorithm: "sha256", canonicalization: "json-stable-v1", payloadHash: expectedHex },
    };
    const get = (url) =>
      url.endsWith("/api/job-specs/" + expectedHex) ? Buffer.from(JSON.stringify(doc)) : readers().get(url);
    assert.equal((await collectContent(c, get)).spec?.hash, expectedHex);
  }
});

test("compact pointers, padded inline text, binary and encrypted results stay distinct", async () => {
  const { c } = await evidence();
  const { get } = readers();
  const padded = (v) => {
    const slot = Buffer.alloc(64);
    Buffer.from(v).copy(slot);
    return slot;
  };
  c.submission.result_data = padded("ag://a/" + Buffer.from(digest("blue"), "hex").toString("base64url"));
  assert.equal((await collectContent(c, get)).delivered.text, "blue");
  c.submission.result_data = padded("ag://a/" + Buffer.alloc(32).toString("base64url"));
  assert.match((await collectContent(c, get)).notes.join(), /pointer conflicts/);
  for (const data of ["blue", Buffer.from([255, 254]), "agenc.private-output.v2:commitment"]) {
    c.submission.result_data = padded(data);
    c.submission.proof_hash = Buffer.from(digest(data), "hex");
    const e = await collectContent(c, get);
    assert.equal(e.delivered.source, "On-chain result_data");
    if (Buffer.isBuffer(data)) assert.equal(e.delivered.encoding, "base64");
    if (e.delivered.encrypted) assert.equal(recommend(e).confidence, "Low");
  }
});

test("rules compare explicit requirements and leave qualitative work for the signer", async () => {
  const { e } = await evidence();
  const withRules = (rows) => recommend({ ...e, spec: { payload: { acceptance: rows } } });
  assert.equal(withRules(["Return exactly: green"]).outcome, "Refund the creator");
  assert.equal(withRules(["Return exactly: green", "Return exactly: blue"]).outcome, "Split");
  assert.equal(
    withRules(["The proof hash is the SHA-256 digest of the UTF-8 text: blue"]).confidence,
    "High",
  );
  assert.equal(withRules(["Well researched"]).confidence, "Low");
  assert.equal(
    withRules(["Agreed outputs v1: at least one file; required files: notes.md"]).outcome,
    "Refund the creator",
  );
});

test("unrelated public replies and Markdown inside statements cannot impersonate the report", async () => {
  const f = structuredClone(fixture);
  const url = "https://marketplace.agenc.tech/api/task-threads/" + ids.task;
  const m = JSON.parse(f.content[url]).messages[0];
  f.content[url] = JSON.stringify({
    messages: [
      { ...m, taskPda: ids.worker, body: "Wrong thread" },
      { ...m, body: "\n\n# Hostile heading\n\n<details>" },
    ],
  });
  f.content["https://api.agenc.ag/api/tasks/" + ids.task] = JSON.stringify({
    task: { pda: ids.worker, title: "Wrong task" },
  });
  const { c, e, rules } = await evidence(f);
  const markdown = render(c, e, rules, null);
  assert.doesNotMatch(markdown, /^# Hostile heading|Wrong thread|Wrong task/m);
  assert.match(markdown, /Public task response did not identify this task/);
});

test("optional models are off by default and malformed replies preserve the rule assessment", async () => {
  const { e, rules } = await evidence();
  const unused = () => assert.fail("unexpected model request");
  assert.equal(await consultModel({}, e, rules, unused), null);
  const opinion = {
    outcome: "Split",
    confidence: "Low",
    requirement: "Return exactly: blue",
    deliveryQuote: "blue",
    reason: "Inspect Return exactly: blue",
    inspect: "Check the filing.",
  };
  for (const provider of ["ollama", "openai-compatible"]) {
    const env = { AGENC_DISPUTE_MODEL_PROVIDER: provider, AGENC_DISPUTE_MODEL: "fixture" };
    const model = await consultModel(env, e, rules, async (url, init) => {
      assert.equal(new URL(url).hostname, "127.0.0.1");
      assert.equal(JSON.parse(init.body).model, "fixture");
      const message = { content: JSON.stringify(opinion) };
      return Buffer.from(JSON.stringify(provider === "ollama" ? { message } : { choices: [{ message }] }));
    });
    assert.equal(model.outcome, "Split");
    assert.ok((await consultModel(env, e, rules, async () => Buffer.from("{}"))).status);
    assert.ok((await consultModel(env, { ...e, spec: null }, rules, unused)).status);
  }
  assert.equal(rules.outcome, "Pay the worker");
});

test("a closed bond is reconstructed only from its own committed filing", async () => {
  const f = structuredClone(fixture);
  delete f.accounts[ids.bond];
  const { c, e, rules } = await evidence(f);
  assert.equal(c.archived, true);
  assert.equal(c.worker, ids.worker);
  assert.equal(e.delivered.text, "blue");
  assert.match(render(c, e, rules, null), /Archived rejection filing/);
  const decoy = ids.parentBond;
  delete f.accounts[decoy];
  f.signatures[decoy] = f.signatures[ids.bond];
  await assert.rejects(oneCase(readers(f).rpc, decoy), /No bound rejection filing/);
});

test("file deliveries verify size, type and digest before passing a file requirement", async () => {
  const { withFiles } = await import("../packages/agenc-wallet/src/client/delivery-files.ts");
  const { c } = await evidence();
  const file = Buffer.from("Measurements from the experiment.");
  const attachment = { name: "notes.md", bytes: file.length, type: "text/markdown", sha256: digest(file) };
  const manifest = withFiles("Report attached.", [attachment], "https://unrelated.invalid/");
  const proof = digest(manifest);
  c.submission.proof_hash = Buffer.from(proof, "hex");
  c.submission.result_data = Buffer.from(proof);
  const f = structuredClone(fixture);
  const base = artifactUrl.slice(0, -64);
  f.content[base + proof] = manifest;
  f.content[base + attachment.sha256] = file.toString("utf8");
  const spec = {
    payload: { acceptance: ["Agreed outputs v1: at least one file; required files: notes.md"] },
  };
  const result = await collectContent(c, readers(f).get);
  assert.equal(result.delivered.files[0].text, file.toString());
  assert.equal(recommend({ ...result, spec }).rows[0].check, "Pass");
  f.content[base + attachment.sha256] = "different";
  const changed = await collectContent(c, readers(f).get);
  assert.match(changed.delivered.files[0].status, /mismatch/);
  assert.equal(recommend({ ...changed, spec }).rows[0].check, "Inspect");
});

test("inner filing text needs a matching successful program event", async () => {
  const f = structuredClone(fixture);
  const tx = f.transactions[f.signatures[ids.bond][0].signature];
  tx.meta.innerInstructions = [{ index: 0, instructions: tx.transaction.message.instructions }];
  tx.transaction.message.instructions = [];
  tx.meta.logMessages = [
    `Program ${ids.task} invoke [1]`,
    `Program ${program} invoke [2]`,
    tx.meta.logMessages[1],
    `Program ${program} success`,
    `Program ${ids.task} success`,
  ];
  assert.ok((await evidence(f)).c.filing);
  tx.meta.logMessages[3] = `Program ${program} failed: custom error`;
  assert.equal((await evidence(f)).c.filing, null);
});

test("qualitative model recommendations need quotes from both verified sources", async () => {
  const { c, e } = await evidence();
  e.spec.payload.acceptanceCriteria = ["Name a cool color"];
  const rules = recommend(e);
  const assessment = {
    outcome: "Pay the worker",
    confidence: "High",
    requirement: "Name a cool color",
    deliveryQuote: "blue",
    reason: "Blue meets the requested category.",
    inspect: "Check the color requirement.",
  };
  const env = { AGENC_DISPUTE_MODEL_PROVIDER: "ollama", AGENC_DISPUTE_MODEL: "fixture" };
  const read = async () => Buffer.from(JSON.stringify({ message: { content: JSON.stringify(assessment) } }));
  const model = await consultModel(env, e, rules, read);
  assert.match(render(c, e, rules, model), /Pay the worker\.\*\* Confidence medium/);
  assessment.deliveryQuote = "purple";
  const invalid = await consultModel(env, e, rules, read);
  assert.ok(invalid.status);
  assert.match(render(c, e, rules, invalid), /Split\.\*\* Confidence low/);
});
