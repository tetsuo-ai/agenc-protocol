// Optional second SVM for the SOL cases. Use an offline build of c811edd5.
// From the repo root, set AGENC_SOL_BASELINE_SO to that binary and
// AGENC_SOL_BASELINE_IDL to its IDL, then run with the normal suite wrapper:
// node --test --test-concurrency=2 tests-integration/{rev9-*,usdc,usdc-review}.test.mjs
// Leave the variables unset for the general suite. The paired fixtures opt
// token worlds out of comparison with the older binary.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { readFileSync } from "node:fs";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";

export function compareWire(idl, previousPath) {
  const wire = (json) => JSON.parse(json, (key, value) =>
    key === "docs" || key === "msg" ? undefined : value);
  const previous = wire(readFileSync(previousPath, "utf8"));
  const current = wire(JSON.stringify(idl));
  assert.equal(current.address, previous.address);
  for (const section of ["instructions", "accounts", "events", "types", "errors"]) {
    const entries = new Map(current[section].map(item => [item.name, item]));
    for (const item of previous[section]) {
      assert.deepEqual(entries.get(item.name), item, section + "/" + item.name);
    }
  }
}

// Each side keeps its own state from the first instruction onward. Mirror
// only setup operations performed directly by the fixture. The wire bytes
// must work on both programs, even when the signer appears in several roles.
const comparisons = { worlds: 0, transactions: 0, failures: 0, events: 0, writable: 0 };

export class SolMirror extends LiteSVM {
  #base = new LiteSVM();
  #path;

  constructor(path) {
    super();
    this.#path = path;
  }

  addProgramFromFile(id, path) {
    this.#base.addProgramFromFile(id, this.#path);
    super.addProgramFromFile(id, path);
    if (++comparisons.worlds === 1 && process.env.AGENC_SOL_TRACE) {
      const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
      const inputs = { file: basename(process.argv[1]), baseline: digest(this.#path), current: digest(path) };
      assert.notEqual(inputs.baseline, inputs.current);
      process.once("exit", () => console.log("SOL_MIRROR", JSON.stringify({ ...inputs, ...comparisons })));
    }
  }

  setAccount(id, account) {
    this.#base.setAccount(id, account);
    super.setAccount(id, account);
  }

  airdrop(id, lamports) {
    this.#base.airdrop(id, lamports);
    return super.airdrop(id, lamports);
  }

  setClock(clock) {
    this.#base.setClock(clock);
    super.setClock(clock);
  }

  setRent(rent) {
    this.#base.setRent(rent);
    super.setRent(rent);
  }

  expireBlockhash() {
    this.#base.expireBlockhash();
    super.expireBlockhash();
  }

  sendTransaction(tx) {
    const before = this.#base.sendTransaction(tx);
    const after = super.sendTransaction(tx);
    const result = meta => meta instanceof FailedTransactionMetadata ? String(meta.err()) : "ok";
    const events = meta => (meta instanceof FailedTransactionMetadata ? meta.meta() : meta)
      .logs().filter(line => line.startsWith("Program data: "));
    assert.equal(result(after), result(before), "SOL transaction outcome");
    assert.deepEqual(events(after), events(before), "SOL event bytes and order");
    comparisons.transactions++;
    if (after instanceof FailedTransactionMetadata) comparisons.failures++;
    comparisons.events += events(after).length;
    const message = tx.compileMessage();
    message.accountKeys.forEach((key, index) => {
      if (message.isAccountWritable(index)) {
        comparisons.writable++;
        assert.deepEqual(this.getAccount(key), this.#base.getAccount(key), "SOL account " + key);
      }
    });
    return after;
  }
}
