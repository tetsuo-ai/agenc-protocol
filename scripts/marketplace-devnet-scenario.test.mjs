import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPlainRpcAddress, rpcOrigin, withRpcOrigins } from "./rpc-address.mjs";
import {
  SCENARIOS,
  buildRemoteProverConfig,
  buildRemoteProverConfigFromEnv,
  mergeProverHeaders,
  parsePositiveTimeoutMs,
  parseProverHeadersJson,
} from "./marketplace-devnet-scenario-shared.mjs";

test("DV-03E scenario metadata is wired into the runner", () => {
  assert.equal(SCENARIOS["DV-03E"]?.evidenceInstruction, "complete_task_private");
  assert.deepEqual(SCENARIOS["DV-03E"]?.orderedInstructionList, [
    "register_agent",
    "create_task",
    "create_dependent_task",
    "initialize_bid_book",
    "create_bid",
    "accept_bid",
    "complete_task_private",
  ]);
});

test("parsePositiveTimeoutMs accepts positive integers", () => {
  assert.equal(parsePositiveTimeoutMs("1500"), 1500);
  assert.equal(parsePositiveTimeoutMs(undefined), undefined);
});

test("parsePositiveTimeoutMs rejects non-positive values", () => {
  assert.throws(
    () => parsePositiveTimeoutMs("0"),
    /AGENC_PROVER_TIMEOUT_MS must be a positive integer/,
  );
  assert.throws(
    () => parsePositiveTimeoutMs("-10"),
    /AGENC_PROVER_TIMEOUT_MS must be a positive integer/,
  );
  assert.throws(
    () => parsePositiveTimeoutMs("abc"),
    /AGENC_PROVER_TIMEOUT_MS must be a positive integer/,
  );
});

test("parseProverHeadersJson parses a JSON object of string headers", () => {
  assert.deepEqual(
    parseProverHeadersJson('{"x-proof-mode":"remote","x-env":"validation"}'),
    {
      "x-proof-mode": "remote",
      "x-env": "validation",
    },
  );
});

test("parseProverHeadersJson rejects invalid JSON shapes", () => {
  assert.throws(
    () => parseProverHeadersJson("[1,2,3]"),
    /AGENC_PROVER_HEADERS_JSON must be a JSON object/,
  );
  assert.throws(
    () => parseProverHeadersJson('{"x-proof-mode":123}'),
    /must be a non-empty string/,
  );
});

test("mergeProverHeaders lets explicit overrides win", () => {
  assert.deepEqual(
    mergeProverHeaders(
      { Authorization: "Bearer default", "x-proof-mode": "remote" },
      { Authorization: "Bearer override" },
    ),
    {
      Authorization: "Bearer override",
      "x-proof-mode": "remote",
    },
  );
});

test("buildRemoteProverConfigFromEnv converts API key into bearer auth", () => {
  const config = buildRemoteProverConfigFromEnv({
    AGENC_PROVER_ENDPOINT: "https://prover.example.com",
    AGENC_PROVER_API_KEY: "secret-token",
  });

  assert.deepEqual(config, {
    kind: "remote",
    endpoint: "https://prover.example.com",
    headers: {
      Authorization: "Bearer secret-token",
    },
  });
});

test("buildRemoteProverConfigFromEnv merges header overrides and timeout", () => {
  const config = buildRemoteProverConfigFromEnv({
    AGENC_PROVER_ENDPOINT: "https://prover.example.com/",
    AGENC_PROVER_API_KEY: "default-token",
    AGENC_PROVER_TIMEOUT_MS: "450000",
    AGENC_PROVER_HEADERS_JSON:
      '{"Authorization":"Bearer override-token","x-proof-mode":"remote"}',
  });

  assert.deepEqual(config, {
    kind: "remote",
    endpoint: "https://prover.example.com/",
    timeoutMs: 450000,
    headers: {
      Authorization: "Bearer override-token",
      "x-proof-mode": "remote",
    },
  });
});

test("buildRemoteProverConfig uses config defaults and alternate api key env vars", () => {
  const config = buildRemoteProverConfig(
    {
      endpoint: "https://prover.example.com",
      timeoutMs: 300000,
      headers: {
        "x-proof-mode": "remote",
        "x-prover-env": "validation",
      },
      apiKeyEnvVar: "DV03E_PROVER_API_KEY",
    },
    {
      DV03E_PROVER_API_KEY: "config-token",
    },
  );

  assert.deepEqual(config, {
    kind: "remote",
    endpoint: "https://prover.example.com",
    timeoutMs: 300000,
    headers: {
      Authorization: "Bearer config-token",
      "x-proof-mode": "remote",
      "x-prover-env": "validation",
    },
  });
});

test("buildRemoteProverConfig lets env override configured endpoint timeout and headers", () => {
  const config = buildRemoteProverConfig(
    {
      endpoint: "https://config-prover.example.com",
      timeoutMs: 300000,
      headers: {
        Authorization: "Bearer config-token",
        "x-proof-mode": "configured",
      },
      apiKeyEnvVar: "DV03E_PROVER_API_KEY",
    },
    {
      DV03E_PROVER_API_KEY: "config-token",
      AGENC_PROVER_ENDPOINT: "https://env-prover.example.com",
      AGENC_PROVER_TIMEOUT_MS: "450000",
      AGENC_PROVER_HEADERS_JSON:
        '{"Authorization":"Bearer override-token","x-proof-mode":"remote"}',
    },
  );

  assert.deepEqual(config, {
    kind: "remote",
    endpoint: "https://env-prover.example.com",
    timeoutMs: 450000,
    headers: {
      Authorization: "Bearer override-token",
      "x-proof-mode": "remote",
    },
  });
});

test("a prover token is sent over https, or over http to this computer", () => {
  const build = (endpoint, env = {}, source = {}) =>
    buildRemoteProverConfig(source, { AGENC_PROVER_ENDPOINT: endpoint, ...env });
  const token = { AGENC_PROVER_API_KEY: "invented-token" };
  const refused = /^Error: Security: Prover endpoint must use https when a token is sent \(http only for this computer\)$/;
  for (const endpoint of ["http://prover.example.com", "http://127.0.0.1.example.com", "http://localhost.example.com:8080", "http://10.0.0.5:8080", "HTTP://PROVER.example.com"]) {
    assert.throws(() => build(endpoint, token), refused, endpoint);
    assert.throws(() => build(endpoint, { AGENC_PROVER_HEADERS_JSON: '{"X-Api-Key":"invented-token"}' }), refused, endpoint);
    assert.throws(() => build(endpoint, {}, { headers: { cookie: "invented=1" } }), refused, endpoint);
    assert.throws(() => build(`${endpoint}/?t=invented-token`), refused, endpoint);
    // Without a token nothing changes.
    assert.equal(build(endpoint).endpoint, endpoint);
    assert.deepEqual(build(endpoint, {}, { headers: { "x-proof-mode": "remote" } }).headers, { "x-proof-mode": "remote" });
  }
  for (const endpoint of ["https://prover.example.com/?t=invented-token", "http://127.0.0.1:8080", "http://127.1:8080", "http://localhost:8080/prove?t=1"]) {
    assert.equal(build(endpoint, token).headers.Authorization, "Bearer invented-token", endpoint);
  }
});

test("buildRemoteProverConfigFromEnv requires a secure endpoint", () => {
  assert.throws(
    () => buildRemoteProverConfigFromEnv({}),
    /AGENC_PROVER_ENDPOINT is required for DV-03E/,
  );
  assert.throws(
    () =>
      buildRemoteProverConfigFromEnv({
        AGENC_PROVER_ENDPOINT: "https://user:secret@example.com",
      }),
    /must not include credentials/,
  );
});

const here = path.dirname(fileURLToPath(import.meta.url));

test("an RPC address is written as scheme and host", () => {
  assert.equal(rpcOrigin("https://user:INVENTED@rpc.example.org:8443/v2/INVENTED?api-key=INVENTED#INVENTED"), "https://rpc.example.org:8443");
  assert.equal(rpcOrigin(" wss://RPC.example.org/INVENTED "), "wss://rpc.example.org");
  for (const unreadable of ["INVENTED", "", undefined, null, "file:///INVENTED"]) {
    assert.equal(rpcOrigin(unreadable), "<unreadable-rpc-address>");
    assert.ok(!isPlainRpcAddress(unreadable));
  }
  assert.ok(isPlainRpcAddress("https://api.devnet.solana.com/"));
  for (const longer of ["https://h.example/v2", "https://h.example/?k=1", "https://u@h.example", "https://h.example/#k"]) {
    assert.ok(!isPlainRpcAddress(longer));
  }
  assert.equal(
    withRpcOrigins('Failed to parse "https://h.example/INVENTED?k=INVENTED" (wss://u:INVENTED@h.example:1/x). Set http://127.0.0.1:8899.'),
    'Failed to parse "https://h.example" (wss://h.example:1). Set http://127.0.0.1:8899.',
  );
});

const ZERO = "11111111111111111111111111111111";

/** A local RPC that answers only requests with the whole address, like a provider that asks for its key. */
async function keyedRpc() {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.url !== "/v2/INVENTEDPATH?api-key=INVENTEDKEY") {
        response.writeHead(401).end();
        return;
      }
      const { id, method, params } = JSON.parse(body);
      const result = method === "getMultipleAccounts" ? { context: { slot: 1 }, value: params[0].map(() => null) } : null;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}`, suffix: "/v2/INVENTEDPATH?api-key=INVENTEDKEY" };
}

function readiness(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(here, "marketplace-devnet-readiness.mjs"), ...args], {
      env: { ...process.env, SOLANA_RPC_URL: undefined, ...env },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

async function bundleTexts(directory) {
  const names = await readdir(directory);
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(path.join(directory, name), "utf8")])));
}

test("a readiness bundle names its endpoint by scheme and host, and capture still reaches it", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "agenc-readiness-"));
  const { server, origin, suffix } = await keyedRpc();
  try {
    const labels = ["task", "taskBidBook", "taskBid", "bidderMarketState", "bidderAuthority"];
    const config = (rpcUrl) => JSON.stringify({ ...(rpcUrl && { rpcUrl }), defaultArtifactDir: work,
      scenarios: { "DV-01": { accounts: Object.fromEntries(labels.map((label) => [label, ZERO])) } } });
    const configPath = path.join(work, "config.json");
    const signature = "5".repeat(88);
    const prepare = (name, env) => readiness(["prepare", "--scenario", "DV-01", "--config", configPath, "--bundle-name", name, "--program-id", ZERO], env);
    const capture = (name, env) => readiness(["capture", "--bundle", path.join(work, "DV-01", name), "--signature", signature], env);
    const clean = async (name, runs) => {
      const texts = await bundleTexts(path.join(work, "DV-01", name));
      for (const [file, text] of Object.entries({ ...texts, output: runs.map((run) => run.output).join("\n") })) {
        assert.ok(!text.includes("INVENTED"), `${name}/${file}`);
      }
      for (const file of ["manifest.json", "pre-state.json", "post-state.json", "transactions.json"]) {
        assert.equal(JSON.parse(texts[file]).rpcUrl, origin, `${name}/${file}`);
      }
    };

    // The address is in the config.
    await writeFile(configPath, config(origin + suffix));
    const fromConfig = [await prepare("config"), await capture("config")];
    assert.deepEqual(fromConfig.map((run) => run.status), [0, 0], fromConfig.map((run) => run.output).join("\n"));
    await clean("config", fromConfig);

    // The address is in the environment.
    await writeFile(configPath, config());
    const env = { SOLANA_RPC_URL: origin + suffix };
    const fromEnvironment = [await prepare("environment", env), await capture("environment"), await capture("environment", { SOLANA_RPC_URL: "http://127.0.0.1:1/x" }), await capture("environment", env)];
    assert.deepEqual(fromEnvironment.map((run) => run.status), [0, 1, 1, 0], fromEnvironment.map((run) => run.output).join("\n"));
    for (const run of fromEnvironment.slice(1, 3)) {
      assert.ok(run.output.includes(`The bundle was prepared with a longer RPC address at ${origin}. Set SOLANA_RPC_URL to it and run capture again.`));
    }
    await clean("environment", fromEnvironment);

    // A bundle of an older version holds the whole address: it is used once more and shortened.
    const old = path.join(work, "DV-01", "older");
    assert.equal((await prepare("older", env)).status, 0);
    for (const file of ["manifest.json", "pre-state.json"]) {
      const { rpcUrlIsComplete, ...value } = JSON.parse(await readFile(path.join(old, file), "utf8"));
      await writeFile(path.join(old, file), JSON.stringify({ ...value, rpcUrl: origin + suffix }));
    }
    const older = [await capture("older")];
    assert.equal(older[0].status, 0, older[0].output);
    await clean("older", older);

    // An address that cannot be used is not repeated either.
    const broken = await prepare("broken", { SOLANA_RPC_URL: "http://[INVENTED]/v2/INVENTED" });
    assert.equal(broken.status, 1);
    assert.ok(!broken.output.includes("INVENTED"), broken.output);
  } finally {
    server.close();
    await rm(work, { recursive: true, force: true });
  }
});

test("a scenario run names its endpoint by scheme and host in its artifact and on screen", async (t) => {
  // The runner builds on a sibling checkout and web3.js. Only its writer runs here.
  const helpers = ["DEFAULT_AGENT_ENDPOINT", "ensureBalance", "ensureDistinctWallets", "fixedUtf8Bytes", "formatUnix", "loadPrograms",
    "randomBytes32", "resolveIdlPath", "sha256Bytes", "waitUntilUnix"];
  const hooks = registerHooks({
    resolve: (specifier, context, next) => specifier.includes("agenc-sdk-validation-v2")
      ? { shortCircuit: true, url: `data:text/javascript,${["DEVNET_RPC", ...helpers].map((name) => `export const ${name} = undefined;`).join("")}` }
      : specifier === "@solana/web3.js"
        ? { shortCircuit: true, url: "data:text/javascript,export class PublicKey {}" }
        : next(specifier, context),
  });
  const work = await mkdtemp(path.join(tmpdir(), "agenc-scenario-"));
  try {
    const { printConnection, writeScenarioArtifact } = await import("./marketplace-devnet-scenario.mjs");
    const key = { toBase58: () => ZERO };
    const context = { scenarioId: "DV-05", artifactDir: work, rpcUrl: "https://user:INVENTED@rpc.example.org/v2/INVENTED?api-key=INVENTED",
      idlPath: path.join(work, "idl.json"), configPath: null, keypairs: { creator: { publicKey: key }, worker: { publicKey: key }, authority: { publicKey: key } },
      programs: { creator: { programId: key } }, needsArbiters: false };
    const result = { txSignatures: {}, captureSignatures: [], accounts: {}, remainingAccounts: [], finalStates: {}, notes: [] };
    const file = await writeScenarioArtifact(context, result);
    const text = await readFile(file, "utf8");
    assert.equal(JSON.parse(text).rpcUrl, "https://rpc.example.org");
    assert.ok(!text.includes("INVENTED"));
    const lines = [];
    t.mock.method(console, "log", (line) => lines.push(line));
    printConnection(context);
    assert.deepEqual(lines, ["[config] scenario: DV-05", "[config] rpc: https://rpc.example.org"]);
  } finally {
    hooks.deregister();
    await rm(work, { recursive: true, force: true });
  }
});
