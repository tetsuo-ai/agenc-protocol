import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import {
  getBufferEncoder,
  getMetadataEncoder,
  Compression,
  DataSource,
  Encoding,
  Format,
} from "@solana-program/program-metadata";
import { address } from "@solana/kit";
import {
  assertDeployedRevision,
  assertSecurityBuffer,
  buildVerifyPdaExportArgs,
  canonicalSecurityAddress,
  decodeCanonicalSecurity,
  defaultSecurityJsonPath,
  normalizedHash,
  OTTER_ID,
  PMP_ID,
  PROGRAM_ID,
  PROGRAM_DATA,
  PVR_CONTACT,
  renderOperatorCard,
  REPO_URL,
  RELEASE_COMMIT,
  RELEASE_SLOT,
  sha256,
  UPGRADE_AUTHORITY_VAULT,
  validateOsecStatus,
  validateSecurityJson,
  parseSecurityJson,
  validateVerifierExport,
  RELEASE_NORMALIZED_SHA256,
} from "./explorer-metadata.mjs";
import { PINS } from "./fetch-explorer-drill-programs.mjs";
const require = createRequire(
  new URL("../tests-integration/package.json", import.meta.url),
);
const {
  PublicKey,
  Transaction,
  TransactionInstruction,
  SystemProgram,
} = require("@solana/web3.js");
const raw = readFileSync(defaultSecurityJsonPath()),
  doc = JSON.parse(raw);
const now = new Date("2026-10-19T00:00:00Z");
const info = (data) => ({
  owner: new PublicKey(PMP_ID),
  executable: false,
  data: Buffer.from(data),
  lamports: 10,
});
const metadata = (change = {}) =>
  info(
    getMetadataEncoder().encode({
      program: address(PROGRAM_ID),
      authority: address(UPGRADE_AUTHORITY_VAULT),
      mutable: true,
      canonical: true,
      seed: "security",
      encoding: Encoding.Utf8,
      compression: Compression.None,
      format: Format.Json,
      dataSource: DataSource.Direct,
      dataLength: raw.length,
      data: raw,
      ...change,
    }),
  );
const buffer = (change = {}) =>
  info(
    getBufferEncoder().encode({
      program: null,
      authority: address(UPGRADE_AUTHORITY_VAULT),
      canonical: false,
      seed: "",
      data: raw,
      ...change,
    }),
  );

test("metadata binds the deployed commit and only the confirmed contact, with a real expiry", () => {
  assert.equal(validateSecurityJson(doc, now).source_revision, RELEASE_COMMIT);
  assert.deepEqual(doc.contacts, [PVR_CONTACT]);
  for (const change of [
    { source_revision: "main" },
    { source_revision: "08a3c87d4729e4a47c3db58cc61f2a8cee8a518d" },
    { source_release: "revision-5" },
    { source_release: "revision-7" },
    { version: "5" },
    { version: 7 },
    { contacts: [PVR_CONTACT, "email:security@agenc.tech"] },
    { contacts: [] },
    { expiry: "2027-02-30" },
    { expiry: "2026-01-01" },
    { expiry: 2027 },
    { logo: "http://example.com/logo" },
    { preferred_languages: "en" },
    { description: "" },
  ])
    assert.throws(() => validateSecurityJson({ ...doc, ...change }, now));
  assert.throws(
    () => validateSecurityJson(doc, new Date("2027-07-18T00:00:00Z")),
    /expired/,
  );
  assert.throws(() => parseSecurityJson("[]"));
  assert.throws(() => parseSecurityJson("null"));
  assert.throws(() => parseSecurityJson(" ".repeat(8193)));
});
test("canonical metadata validates owner, PDA derivation, authority and exact direct bytes", () => {
  assert.equal(
    canonicalSecurityAddress().toBase58(),
    "HBXBGVW5tv59KdM5wLC7ZtTanHts3RP33WZvmj9BW8uw",
  );
  assert.deepEqual(decodeCanonicalSecurity(null), {
    present: false,
    matches: false,
  });
  assert.equal(decodeCanonicalSecurity(metadata(), { raw }).matches, true);
  assert.equal(
    decodeCanonicalSecurity(metadata({ authority: null }), { raw }).matches,
    true,
  );
  assert.equal(
    decodeCanonicalSecurity(metadata(), { raw: Buffer.from("{}") }).matches,
    false,
  );
  for (const change of [
    { canonical: false },
    { program: address(SystemProgram.programId.toBase58()) },
    { seed: "idl" },
    { mutable: false },
    { authority: address(PROGRAM_ID) },
    { dataLength: 1 },
    { dataSource: DataSource.Url },
    { compression: Compression.Zlib },
    { encoding: Encoding.Base64 },
  ])
    assert.throws(() => decodeCanonicalSecurity(metadata(change), { raw }));
  assert.throws(
    () =>
      decodeCanonicalSecurity({
        ...metadata(),
        owner: SystemProgram.programId,
      }),
    /owner/,
  );
  assert.throws(
    () => decodeCanonicalSecurity({ ...metadata(), data: Buffer.alloc(95) }),
    /length/,
  );
});
test("buffer check rejects a different owner, authority, payload, discriminator and PDA shape", () => {
  assert.doesNotThrow(() =>
    assertSecurityBuffer(buffer(), UPGRADE_AUTHORITY_VAULT, raw),
  );
  for (const change of [
    { program: address(PROGRAM_ID) },
    { authority: address(PROGRAM_ID) },
    { canonical: true },
    { seed: "security" },
    { data: Buffer.from("x".repeat(raw.length)) },
  ])
    assert.throws(() =>
      assertSecurityBuffer(buffer(change), UPGRADE_AUTHORITY_VAULT, raw),
    );
  assert.throws(() =>
    assertSecurityBuffer(metadata(), UPGRADE_AUTHORITY_VAULT, raw),
  );
  assert.throws(() => assertSecurityBuffer(null, UPGRADE_AUTHORITY_VAULT, raw));
  assert.throws(() =>
    assertSecurityBuffer(
      { ...buffer(), owner: SystemProgram.programId },
      UPGRADE_AUTHORITY_VAULT,
      raw,
    ),
  );
});
test("live revision guard rejects stale source, authority, slot and binary claims", () => {
  const s = {
    programId: PROGRAM_ID,
    programData: PROGRAM_DATA,
    authority: UPGRADE_AUTHORITY_VAULT,
    programDataSlot: RELEASE_SLOT,
    payload: Buffer.from("changed"),
  };
  for (const change of [
    {},
    { programId: PMP_ID },
    { programData: PMP_ID },
    { authority: PROGRAM_ID },
    { programDataSlot: "434489452" },
    { programDataSlot: "462468900" },
  ])
    assert.throws(() => assertDeployedRevision({ ...s, ...change }));
  assert.equal(
    normalizedHash(Buffer.from([1, 2, 0, 0])),
    sha256(Buffer.from([1, 2])),
  );
});
test("OtterSec acceptance requires matching current commit, repository, both hashes and open program", () => {
  const s = {
    is_verified: true,
    commit: RELEASE_COMMIT,
    repo_url: `${REPO_URL}/tree/${RELEASE_COMMIT}`,
    on_chain_hash: RELEASE_NORMALIZED_SHA256,
    executable_hash: RELEASE_NORMALIZED_SHA256,
    is_closed: false,
  };
  assert.equal(validateOsecStatus(s), true);
  for (const change of [
    { is_verified: false },
    { commit: "097ded1" },
    { repo_url: "https://example.com" },
    { on_chain_hash: "wrong" },
    { executable_hash: "wrong" },
    { is_closed: true },
  ])
    assert.equal(validateOsecStatus({ ...s, ...change }), false);
});
function verifierTransaction(commit = RELEASE_COMMIT) {
  const string = (s) => {
    const bytes = Buffer.from(s),
      size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  const count = Buffer.alloc(4);
  count.writeUInt32LE(4);
  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(BigInt(RELEASE_SLOT));
  const data = Buffer.concat([
    Buffer.from([219, 200, 88, 176, 158, 63, 253, 127]),
    string("0.5.2"),
    string(REPO_URL),
    string(commit),
    count,
    ...[
      "--mount-path",
      "programs/agenc-coordination",
      "--library-name",
      "agenc_coordination",
    ].map(string),
    slot,
  ]);
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("otter_verify"),
      new PublicKey(UPGRADE_AUTHORITY_VAULT).toBuffer(),
      new PublicKey(PROGRAM_ID).toBuffer(),
    ],
    new PublicKey(OTTER_ID),
  );
  return new Transaction({
    feePayer: new PublicKey(UPGRADE_AUTHORITY_VAULT),
    recentBlockhash: SystemProgram.programId.toBase58(),
  }).add(
    new TransactionInstruction({
      programId: new PublicKey(OTTER_ID),
      data,
      keys: [
        { pubkey: pda, isSigner: false, isWritable: true },
        {
          pubkey: new PublicKey(UPGRADE_AUTHORITY_VAULT),
          isSigner: true,
          isWritable: false,
        },
        {
          pubkey: new PublicKey(PROGRAM_ID),
          isSigner: false,
          isWritable: false,
        },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
    }),
  );
}
const encode = (tx) =>
  tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");
test("the drill pins the unpadded SBPF v3 release from Squads proposal 17", () => {
  const pin = PINS.agenc;
  assert.equal(pin.commit, "f06097030e8d178397fdafe1e4a468ae316f2f8f");
  assert.equal(pin.deployedSlot, "482274127");
  assert.equal(pin.artifactBytes, 2_106_408);
  assert.equal(
    pin.artifactSha256,
    "f3b501b44cfebeb246c71b6b82ca2fcc571c5d39e4d28a0a6ba3509ca3d93d50",
  );
  assert.equal(pin.sha256, pin.artifactSha256);
  assert.equal(
    pin.normalizedSha256,
    "befe3b637cb2cfd979b52046e7c6e3d011e957f580796355f7fc17d951e4017b",
  );
});
test("the drill verifies its own source commit and the production ceremony keeps its pin", () => {
  const { commit } = PINS.agenc;
  const args = buildVerifyPdaExportArgs({ commit });
  assert.equal(args[args.indexOf("--commit-hash") + 1], commit);
  const drillPacket = encode(verifierTransaction(commit));
  validateVerifierExport(drillPacket, { commit });
  assert.throws(() => validateVerifierExport(drillPacket), /commit/);
  assert.throws(
    () => validateVerifierExport(encode(verifierTransaction()), { commit }),
    /commit/,
  );
});
test("verifier export is decoded completely; wrong wire arguments, extra instructions and surplus data fail", () => {
  assert.equal(
    validateVerifierExport(encode(verifierTransaction())).verificationPda,
    "CVV2Lu42qvCm8PrkzQYaKeHYSvAUjvRc6jBTawtuPfWQ",
  );
  for (const mutate of [
    (tx) => {
      tx.instructions[0].data[0] = 98;
    },
    (tx) => {
      tx.instructions[0].data = Buffer.concat([
        tx.instructions[0].data,
        Buffer.from([0]),
      ]);
    },
    (tx) => {
      tx.instructions[0].data[20] ^= 1;
    },
    (tx) => {
      tx.instructions[0].keys[0].pubkey = new PublicKey(PROGRAM_ID);
    },
    (tx) => {
      tx.instructions.push(tx.instructions[0]);
    },
  ]) {
    const tx = verifierTransaction();
    mutate(tx);
    assert.throws(() => validateVerifierExport(encode(tx)));
  }
  assert.throws(() =>
    validateVerifierExport(
      encode(verifierTransaction()) + "\n" + encode(verifierTransaction()),
    ),
  );
});
test("read-only entrypoint rejects the old apply/keypair and submit verbs before any RPC or process action", () => {
  for (const args of [
    ["export-security", "--apply"],
    ["export-security", "--keypair", "/tmp/must-not-read"],
    ["submit-osec", "--apply"],
    ["unknown"],
  ])
    assert.throws(() =>
      execFileSync(
        process.execPath,
        ["scripts/explorer-metadata.mjs", ...args],
        { stdio: "pipe", timeout: 5000 },
      ),
    );
  assert.ok(buildVerifyPdaExportArgs().includes(RELEASE_COMMIT));
  assert.ok(!renderOperatorCard().includes("@latest"));
  assert.match(renderOperatorCard(), /Preparation is read-only/);
});
test("the operator card and a failed run name an RPC endpoint by scheme and host", () => {
  const run = (...args) => {
    try {
      return execFileSync(process.execPath, ["scripts/explorer-metadata.mjs", ...args], { encoding: "utf8", stdio: "pipe", timeout: 20000 });
    } catch (error) {
      return `${error.stdout}${error.stderr}`;
    }
  };
  const card = run("print", "--rpc", "https://user:INVENTED@rpc.example.org/v2/INVENTED?api-key=INVENTED");
  assert.match(card, /Set RPC_URL to the address at https:\/\/rpc\.example\.org first/);
  assert.equal(card.split('--rpc "$RPC_URL"').length, 3);
  assert.ok(!card.includes("INVENTED"));
  const plain = run("print", "--rpc", "http://127.0.0.1:8899");
  assert.equal(plain.split("--rpc 'http://127.0.0.1:8899'").length, 3);
  assert.ok(!plain.includes("RPC_URL"));
  // The connection refuses this address and repeats it in its error.
  const failed = run("status", "--rpc", "http://127.0.0.1:1/v2/INVENTED?api-key=INVENTED");
  assert.ok(failed.length > 0);
  assert.ok(!failed.includes("INVENTED"), failed);
});
