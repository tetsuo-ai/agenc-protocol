import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  readRustBuildInputs,
  validateAnchorVersion,
  validateRustSupplyChainPolicy,
  validateStableRustBuilds,
} from "./check-rust-supply-chain-policy.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POLICY = JSON.parse(
  readFileSync(resolve(ROOT, "supply-chain/rust-policy.json"), "utf8"),
);
const DENY_TEXT = readFileSync(resolve(ROOT, "deny.toml"), "utf8");
const WORKFLOW_TEXT = readFileSync(
  resolve(ROOT, ".github/workflows/rust-supply-chain.yml"),
  "utf8",
);
const LOCK_TEXTS = Object.fromEntries(
  POLICY.locks.map(({ lockfile }) => [
    lockfile,
    readFileSync(resolve(ROOT, lockfile), "utf8"),
  ]),
);

const DAY = 86_400_000;
const EXCEPTIONS = POLICY.advisoryExceptions;
// Noon on the newest review day: every exception on file is in force.
const NEWEST_REVIEW = EXCEPTIONS.map((item) => item.reviewedOn)
  .sort()
  .at(-1);
const EARLIEST_EXPIRY = EXCEPTIONS.map((item) => item.expiresOn).sort()[0];

function clone(value) {
  return structuredClone(value);
}

function isoDay(milliseconds) {
  return new Date(milliseconds).toISOString().slice(0, 10);
}

function fixture(overrides = {}) {
  return {
    root: ROOT,
    now: new Date(`${NEWEST_REVIEW}T12:00:00Z`),
    policy: clone(POLICY),
    denyText: DENY_TEXT,
    workflowText: WORKFLOW_TEXT,
    lockTexts: { ...LOCK_TEXTS },
    ...overrides,
  };
}

// Moves one exception's review window in the policy and in its own deny.toml
// line, which must always agree.
function moveWindow(input, index, reviewedOn, expiresOn) {
  const exception = input.policy.advisoryExceptions[index];
  const denyText = input.denyText.replace(
    new RegExp(
      `(\\{ id = "${exception.id}", reason = "[^"]*)reviewed ${exception.reviewedOn}; expires ${exception.expiresOn}`,
    ),
    `$1reviewed ${reviewedOn}; expires ${expiresOn}`,
  );
  assert.notEqual(
    denyText,
    input.denyText,
    `fixture must move the ${exception.id} deny.toml window`,
  );
  input.denyText = denyText;
  exception.reviewedOn = reviewedOn;
  exception.expiresOn = expiresOn;
  return input;
}

function lockedPackageBlock(lockText, name) {
  const match = lockText.match(
    new RegExp(
      `\\n\\[\\[package\\]\\]\\nname = "${name}"\\n[\\s\\S]*?(?=\\n\\[\\[package\\]\\])`,
    ),
  );
  assert.ok(match, `fixture lock must contain ${name}`);
  return match[0];
}

test("current policy covers all Cargo locks with active narrow exceptions", () => {
  const input = fixture({ now: new Date() });
  assert.doesNotThrow(() => validateRustSupplyChainPolicy(input));
});

test("each exception fails closed on its own expiry date", () => {
  EXCEPTIONS.forEach(({ id, expiresOn }, index) => {
    const expiry = Date.parse(`${expiresOn}T00:00:00Z`);
    const input = fixture({ now: new Date(expiry) });
    // Keep every other exception in force at that instant.
    EXCEPTIONS.forEach((_other, otherIndex) => {
      if (otherIndex !== index) {
        moveWindow(
          input,
          otherIndex,
          isoDay(expiry - DAY),
          isoDay(expiry + DAY),
        );
      }
    });
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      new RegExp(`${id} exception expired on ${expiresOn}`),
    );
  });
});

test("the UTC expiry boundary accepts the preceding instant and rejects every later day", () => {
  const expiry = new Date(`${EARLIEST_EXPIRY}T00:00:00Z`);
  assert.doesNotThrow(() =>
    validateRustSupplyChainPolicy(fixture({ now: new Date(+expiry - 1) })),
  );
  for (const offset of [0, 1, 86_400_000, 365 * 86_400_000]) {
    assert.throws(
      () =>
        validateRustSupplyChainPolicy(
          fixture({ now: new Date(+expiry + offset) }),
        ),
      /exception expired on/,
    );
  }
});

// Exercise the actual CI entry point, file reads, wall clock, and process exit
// status. This does not replace the live --run-tools audit in the same workflow.
function cliFixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), "agenc-rust-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = "scripts/check-rust-supply-chain-policy.mjs";
  for (const file of [
    script,
    ".github/CODEOWNERS",
    POLICY.workflow,
    "deny.toml",
    "package.json",
    "rust-toolchain.toml",
    "supply-chain/rust-policy.json",
    ...POLICY.locks.flatMap(({ manifest, lockfile }) => [manifest, lockfile]),
  ]) {
    const destination = resolve(root, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolve(ROOT, file), destination);
  }
  const run = (args = []) =>
    spawnSync(process.execPath, [resolve(root, script), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        CARGO_AUDIT_BIN: resolve(root, "must-not-run-audit"),
        CARGO_DENY_BIN: resolve(root, "must-not-run-deny"),
      },
    });
  return { root, run };
}

test("CI CLI rejects an expired on-disk exception before executing external tools", (t) => {
  const { root, run } = cliFixture(t);
  const valid = run();
  assert.equal(valid.error, undefined);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /policy metadata.*valid/);

  const today = new Date().toISOString().slice(0, 10);
  const expired = moveWindow(
    fixture(),
    0,
    isoDay(Date.parse(`${today}T00:00:00Z`) - DAY),
    today,
  );
  writeFileSync(
    resolve(root, "supply-chain/rust-policy.json"),
    JSON.stringify(expired.policy),
  );
  writeFileSync(resolve(root, "deny.toml"), expired.denyText);
  for (const args of [[], ["--run-tools"]]) {
    const rejected = run(args);
    assert.equal(rejected.error, undefined);
    assert.equal(rejected.status, 1);
    assert.match(
      rejected.stderr,
      new RegExp(`${EXCEPTIONS[0].id} exception expired on ${today}`),
    );
    assert.doesNotMatch(rejected.stderr, /cannot execute/);
    assert.doesNotMatch(rejected.stdout, /passed|are valid/);
  }
});

test("Anchor migration floor covers prereleases, release boundaries, and build metadata", () => {
  for (const name of ["anchor-lang", "anchor-spl"]) {
    for (const version of [
      "0.32.1",
      "0.32.2",
      "1.0.2",
      "1.0.2+reviewed",
      "1.0.3",
      "1.1.0",
      "2.0.0",
    ]) {
      assert.doesNotThrow(() =>
        validateAnchorVersion(name, version, "fixture"),
      );
    }
    for (const version of [
      "0.32.1-rc.1",
      "0.33.0",
      "1.0.0-alpha",
      "1.0.0-beta.1",
      "1.0.0-rc.1",
      "1.0.0-rc.2",
      "1.0.0",
      "1.0.1",
      "1.0.1+build.7",
      "1.0.2-rc.1",
    ]) {
      assert.throws(
        () => validateAnchorVersion(name, version, "fixture"),
        /forbidden/,
      );
    }
  }
});

test("real CI command rejects vulnerable Anchor locks and accepts the patched boundary", (t) => {
  const { root, run } = cliFixture(t);
  const lockfile = "programs/agenc-coordination/Cargo.lock";
  const original = LOCK_TEXTS[lockfile];
  for (const name of ["anchor-lang", "anchor-spl"]) {
    for (const version of ["1.0.0-rc.1", "1.0.0", "1.0.1", "1.0.2"]) {
      const mutated = original.replace(
        new RegExp(`(\\nname = "${name}"\\nversion = ")[^"]+`),
        `$1${version}`,
      );
      assert.notEqual(
        mutated,
        original,
        "fixture must change a real locked package",
      );
      writeFileSync(resolve(root, lockfile), mutated);
      const result = run();
      assert.equal(result.error, undefined);
      assert.equal(result.status, version === "1.0.2" ? 0 : 1, result.stderr);
      if (version !== "1.0.2")
        assert.ok(
          result.stderr.includes(`forbidden ${name}@${version}`),
          result.stderr,
        );
    }
  }
});

test("a vulnerable transitive Anchor in another covered lock cannot bypass the floor", () => {
  const input = fixture();
  const lockfile = "programs/agenc-coordination/fuzz/Cargo.lock";
  input.lockTexts[lockfile] +=
    '\n[[package]]\nname = "anchor-lang"\nversion = "1.0.1"\n';
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    /fuzz\/Cargo.lock: forbidden anchor-lang@1.0.1/,
  );
});

test("no exception can broaden its exact version selector", () => {
  EXCEPTIONS.forEach(({ id, package: { version } }, index) => {
    const input = fixture();
    input.policy.advisoryExceptions[index].package.version = `>=${version}`;
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      new RegExp(`${id} exception package version must remain exact`),
    );
  });
});

test("the reviewed exception list cannot grow, shrink or be reordered in JSON alone", () => {
  const added = fixture();
  const extra = clone(added.policy.advisoryExceptions[0]);
  extra.id = "RUSTSEC-2099-0001";
  added.policy.advisoryExceptions.push(extra);
  const dropped = fixture();
  dropped.policy.advisoryExceptions.pop();
  for (const input of [added, dropped]) {
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      /must list exactly the \d+ reviewed advisory exceptions/,
    );
  }
  const reordered = fixture();
  reordered.policy.advisoryExceptions.reverse();
  assert.throws(
    () => validateRustSupplyChainPolicy(reordered),
    /advisoryExceptions\[0\]\.id cannot be broadened or redirected/,
  );
});

test("each exception must be removed when its package disappears", () => {
  for (const {
    id,
    lockfile,
    package: { name },
  } of EXCEPTIONS) {
    const input = fixture();
    const block = lockedPackageBlock(input.lockTexts[lockfile], name);
    input.lockTexts[lockfile] = input.lockTexts[lockfile].replace(block, "");
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      new RegExp(`${name} no longer appears.*remove ${id}`),
    );
  }
});

test("no exception can silently cover its package in another lock", () => {
  const otherLock = "programs/agenc-coordination/fuzz/Cargo.lock";
  for (const {
    lockfile,
    package: { name },
  } of EXCEPTIONS) {
    const input = fixture();
    input.lockTexts[otherLock] += lockedPackageBlock(
      input.lockTexts[lockfile],
      name,
    );
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      new RegExp(
        `${name} exception scope broadened to more than one locked package`,
      ),
    );
  }
});

test("cargo-audit ignores must remain lock-specific", () => {
  for (const { id } of EXCEPTIONS) {
    const input = fixture();
    input.policy.locks[1].auditIgnores.push(id);
    assert.throws(
      () => validateRustSupplyChainPolicy(input),
      /fuzz\/Cargo\.lock audit ignores must be exactly \[\]/,
    );
  }
});

test("the vulnerability exception cannot exceed a 30-day review window", () => {
  const index = EXCEPTIONS.findIndex((item) => item.kind === "vulnerability");
  assert.notEqual(
    index,
    -1,
    "fixture must contain the vulnerability exception",
  );
  const { id, reviewedOn } = EXCEPTIONS[index];
  const start = Date.parse(`${reviewedOn}T00:00:00Z`);
  const input = moveWindow(
    fixture(),
    index,
    reviewedOn,
    isoDay(start + 31 * DAY),
  );
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    new RegExp(`${id} exception review window cannot exceed 30 days`),
  );
  const atLimit = moveWindow(
    fixture(),
    index,
    reviewedOn,
    isoDay(start + 30 * DAY),
  );
  assert.doesNotThrow(() => validateRustSupplyChainPolicy(atLimit));
});

test("deny.toml cannot add an unrelated advisory ignore or drop a reviewed one", () => {
  const added = DENY_TEXT.replace(
    "ignore = [",
    'ignore = [\n  { id = "RUSTSEC-2099-0001", reason = "unreviewed" },',
  );
  const dropped = DENY_TEXT.replace(
    new RegExp(`\\n  \\{ id = "${EXCEPTIONS.at(-1).id}"[^\\n]*`),
    "",
  );
  assert.notEqual(dropped, DENY_TEXT, "fixture must drop a deny.toml ignore");
  for (const denyText of [added, dropped]) {
    assert.throws(
      () => validateRustSupplyChainPolicy(fixture({ denyText })),
      /deny\.toml must contain exactly \d+ structured advisory ignores/,
    );
  }
});

test("a deny.toml reason cannot borrow another exception's review scope", () => {
  const reasons = [...DENY_TEXT.matchAll(/reason = "([^"]*)"/g)].map(
    (match) => match[1],
  );
  assert.equal(reasons.length, EXCEPTIONS.length);
  // Swap the first two reasons: every token is still present in the section,
  // but each entry now names the other exception's package, owners and dates.
  const swapped = DENY_TEXT.replace(
    `reason = "${reasons[0]}"`,
    'reason = "__FIRST__"',
  )
    .replace(`reason = "${reasons[1]}"`, `reason = "${reasons[0]}"`)
    .replace('reason = "__FIRST__"', `reason = "${reasons[1]}"`);
  assert.notEqual(swapped, DENY_TEXT);
  assert.throws(
    () => validateRustSupplyChainPolicy(fixture({ denyText: swapped })),
    new RegExp(
      `deny\\.toml ${EXCEPTIONS[0].id} exception reason must include ${EXCEPTIONS[0].tracking}`,
    ),
  );
});

test("the curve25519-dalek exception holds only for pinned stable Rust builds", () => {
  const inputs = readRustBuildInputs(ROOT);
  assert.doesNotThrow(() => validateStableRustBuilds(inputs));
  assert.ok(
    Object.keys(inputs.buildTexts).includes(".github/workflows/idl-drift.yml"),
    "every workflow must be scanned",
  );
  assert.ok(Object.keys(inputs.buildTexts).includes("package.json"));

  for (const channel of [
    "nightly",
    "nightly-2026-11-01",
    "stable",
    "beta",
    "1.85",
  ]) {
    assert.throws(
      () =>
        validateStableRustBuilds({
          ...inputs,
          toolchainTexts: {
            ...inputs.toolchainTexts,
            "rust-toolchain.toml": `[toolchain]\nchannel = "${channel}"\n`,
          },
        }),
      /rust-toolchain\.toml must pin an exact stable Rust release/,
    );
  }
  assert.throws(
    () =>
      validateStableRustBuilds({
        ...inputs,
        toolchainTexts: {
          ...inputs.toolchainTexts,
          "programs/agenc-coordination/rust-toolchain": "nightly\n",
        },
      }),
    /programs\/agenc-coordination\/rust-toolchain must pin an exact stable Rust release/,
  );
  assert.throws(
    () => validateStableRustBuilds({ ...inputs, toolchainTexts: {} }),
    /rust-toolchain\.toml must pin the repository Rust toolchain/,
  );

  for (const setting of [
    "run: cargo +nightly test",
    "toolchain: nightly",
    "run: rustup default nightly",
    "RUSTUP_TOOLCHAIN: nightly",
    'RUSTFLAGS: --cfg curve25519_dalek_backend="simd"',
    "RUSTFLAGS: -C target-feature=+avx512ifma,+avx512vl",
    "RUSTFLAGS: -C target-cpu=native",
  ]) {
    for (const path of [
      ".github/workflows/ci.yml",
      "package.json",
      ".cargo/config.toml",
    ]) {
      assert.throws(
        () =>
          validateStableRustBuilds({
            ...inputs,
            buildTexts: {
              ...inputs.buildTexts,
              [path]: `${inputs.buildTexts[path] ?? ""}\n${setting}\n`,
            },
          }),
        new RegExp(
          `${path.replaceAll(".", "\\.")} selects .*RUSTSEC-2026-0620`,
        ),
        `${path}: ${setting}`,
      );
    }
  }
});

test("the policy validator applies the stable Rust guard", () => {
  const inputs = readRustBuildInputs(ROOT);
  const input = fixture({
    rustBuildInputs: {
      ...inputs,
      buildTexts: {
        ...inputs.buildTexts,
        ".github/workflows/sdk.yml": `${inputs.buildTexts[".github/workflows/sdk.yml"]}\n      - run: cargo +nightly build\n`,
      },
    },
  });
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    /sdk\.yml selects a \+nightly toolchain override/,
  );
});

test("GPL approval cannot broaden from the project crate to dependencies", () => {
  const input = fixture({
    denyText: DENY_TEXT.replace('  "MIT",', '  "GPL-3.0-only",\n  "MIT",'),
  });
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    /deny\.toml allowed licenses must be exactly/,
  );
});

test("cargo-deny graph pruning cannot bypass license or source checks", () => {
  const input = fixture({
    denyText: DENY_TEXT.replace(
      "all-features = true",
      'all-features = true\nexclude = ["bincode"]',
    ),
  });
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    /deny\.toml graph options must be exactly \["all-features"\]/,
  );
});

test("deny.toml rejects unreviewed tables including license clarifications", () => {
  for (const injected of [
    '\n[[licenses.clarify]]\nname = "unreviewed"\nexpression = "MIT"\n',
    '\n[bans]\nmultiple-versions = "allow"\n',
  ]) {
    assert.throws(
      () =>
        validateRustSupplyChainPolicy(
          fixture({ denyText: DENY_TEXT + injected }),
        ),
      /deny\.toml section inventory/,
    );
  }
});

test("Rust advisory monitoring cannot lose its recurring schedule", () => {
  const withoutSchedule = WORKFLOW_TEXT.replace(
    /\n  schedule:\n    - cron: "[^"]+"/,
    "",
  );
  assert.notEqual(
    withoutSchedule,
    WORKFLOW_TEXT,
    "fixture must remove the schedule",
  );
  assert.throws(
    () =>
      validateRustSupplyChainPolicy(fixture({ workflowText: withoutSchedule })),
    /recurring schedule/,
  );
});

test("expiry monitoring cannot silently drop back to weekly scans", () => {
  assert.throws(
    () =>
      validateRustSupplyChainPolicy(
        fixture({
          workflowText: WORKFLOW_TEXT.replace("41 9 * * *", "41 9 * * 3"),
        }),
      ),
    /daily recurring schedule/,
  );
});

test("audit tool versions cannot float", () => {
  const input = fixture();
  input.policy.tools.cargoAudit.version = "latest";
  assert.throws(
    () => validateRustSupplyChainPolicy(input),
    /cargoAudit\.version must be "0\.22\.2"/,
  );
});
