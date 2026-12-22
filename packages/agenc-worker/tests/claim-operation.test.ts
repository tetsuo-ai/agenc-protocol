import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { address, getSignatureFromTransaction } from "@solana/kit";
import { AgencError } from "@tetsuo-ai/marketplace-sdk";
import { describe, expect, it, vi } from "vitest";
import { sendClaimOperation } from "../src/claim-operation.js";
import type { WorkerContext } from "../src/runtime.js";

const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc");
const WORKER = address("HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK");

function fakeTx(seed: number) {
  return {
    messageBytes: new Uint8Array(12).fill(seed),
    signatures: { [WORKER]: new Uint8Array(64).fill(seed) },
    lifetimeConstraint: { blockhash: "blockhash-" + seed, lastValidBlockHeight: 100n },
  };
}

/** "stopped": the process ended between the reservation and the signature. */
type Behavior = "stopped" | "withheld" | "rejected" | "landed";

function setup(options: { valid?: boolean; neverLanded?: boolean; status?: unknown } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "claim-operation-"));
  const resent: Uint8Array[] = [];
  const sendAndConfirm = vi.fn(async (tx: { messageBytes: Uint8Array }) => { resent.push(tx.messageBytes); return { signature: "resent" }; });
  const ctx = {
    stateDir: dir, modelSpendDir: dir, signer: { address: WORKER },
    client: { transport: { getSignatureStatus: vi.fn(async () => options.status ?? null), sendAndConfirm, confirmationCommitment: "confirmed" } },
    operationLifetime: {
      blockhashValid: vi.fn(async () => options.valid ?? false),
      neverLanded: vi.fn(async () => options.neverLanded ?? false),
    },
  } as unknown as WorkerContext;
  let seed = 0;
  // Stands in for the client: sign, then pass the send guard (or be withheld), then the transport.
  const send = vi.fn(async (opts: Parameters<Parameters<typeof sendClaimOperation>[5]>[0], behavior: Behavior = "landed") => {
    const tx = fakeTx(++seed);
    opts.assertAuthorized?.("sign");
    if (behavior === "stopped") throw new Error("The process ended.");
    opts.onSigned?.(tx as never);
    if (behavior === "withheld") throw new AgencError("The signed transaction was withheld.", { signature: "withheld" });
    opts.assertAuthorized?.("send", "sig");
    if (behavior === "rejected") throw new AgencError("Preflight rejected the transaction.", { signature: "rejected" });
    return { signature: "landed-" + seed };
  });
  const run = (behavior: Behavior, extra: { check?: () => void; previous?: string; intent?: string } = {}) =>
    sendClaimOperation(ctx, WORKER, TASK, "submit-1", extra.intent ?? "intent", options2 => send(options2, behavior), extra.check, extra.previous);
  const file = (name: string) => path.join(dir, readdirSync(dir)[0]!, name);
  return { ctx, send, run, sendAndConfirm, resent, file };
}

describe("signed claim operations do not stick", () => {
  it("signs again once after the transaction was withheld before dispatch", async () => {
    const t = setup();
    await expect(t.run("withheld")).rejects.toThrow("withheld");
    expect(await t.run("landed")).toBe("landed-2");
    expect(t.send).toHaveBeenCalledTimes(2);
    expect(t.sendAndConfirm).not.toHaveBeenCalled();
  });

  it("resends the saved bytes while their blockhash is valid, under the same check", async () => {
    const t = setup({ valid: true });
    await expect(t.run("rejected")).rejects.toThrow("Preflight");
    const check = vi.fn();
    expect(await t.run("landed", { check })).toBe("resent");
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.resent).toHaveLength(1);
    expect([...t.resent[0]!]).toEqual([...new Uint8Array(12).fill(1)]);
    expect(check).toHaveBeenCalled();
    // A refusing check blocks the resend.
    await expect(t.run("landed", { check: () => { throw new Error("The admission changed."); } })).rejects.toThrow("admission changed");
    expect(t.sendAndConfirm).toHaveBeenCalledTimes(1);
  });

  it("signs again after the blockhash expired only when it is proven never to have landed", async () => {
    const proven = setup({ valid: false, neverLanded: true });
    await expect(proven.run("rejected")).rejects.toThrow("Preflight");
    expect(await proven.run("landed")).toBe("landed-2");
    expect(proven.send).toHaveBeenCalledTimes(2);

    const unproven = setup({ valid: false, neverLanded: false });
    await expect(unproven.run("rejected")).rejects.toThrow("Preflight");
    await expect(unproven.run("landed")).rejects.toThrow("requires chain confirmation");
    expect(unproven.send).toHaveBeenCalledTimes(1);
  });

  it("returns a confirmed saved signature without sending anything", async () => {
    const t = setup({ status: { err: null, confirmationStatus: "finalized" } });
    await expect(t.run("rejected")).rejects.toThrow("Preflight");
    expect(await t.run("landed")).toBe(getSignatureFromTransaction(fakeTx(1) as never));
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("re-signs a 0.1.16 submission whose signature is absent from the chain, once", async () => {
    const t = setup({ status: null });
    expect(await t.run("landed", { previous: "old-signature" })).toBe("landed-1");
    const confirmed = setup({ status: { err: null, confirmationStatus: "confirmed" } });
    expect(await confirmed.run("landed", { previous: "old-signature" })).toBe("old-signature");
    expect(confirmed.send).not.toHaveBeenCalled();
  });

  it("signs again after a stop between the reservation and the signature, also for another result", async () => {
    for (const extra of [{}, { intent: "another result" }, { previous: "old-signature" }]) {
      const t = setup();
      await expect(t.run("stopped")).rejects.toThrow("The process ended.");
      expect(existsSync(t.file("submit-1"))).toBe(true);
      expect(await t.run("landed", extra)).toBe("landed-2");
      expect(readFileSync(t.file("submit-1"), "utf8")).toBe(extra.intent ?? "intent");
    }
  });

  it.each(["", '{"signature":"cut o'])("signs again when a stop cut off the record while it was written (%j)", async rest => {
    const t = setup();
    await expect(t.run("withheld")).rejects.toThrow("withheld");
    writeFileSync(t.file("submit-1.signed"), rest);
    expect(await t.run("landed")).toBe("landed-2");
    expect(JSON.parse(readFileSync(t.file("submit-1.signed"), "utf8"))).toMatchObject({ dispatched: true });
    expect(existsSync(t.file("submit-1.signed.next"))).toBe(false);
  });

  it("goes on when a stop left the record of an attempt without its reservation", async () => {
    const t = setup();
    await expect(t.run("withheld")).rejects.toThrow("withheld");
    rmSync(t.file("submit-1"));
    expect(await t.run("landed")).toBe("landed-2");
  });

  it("signs again after the saved transaction landed and failed for good, not while that can still change", async () => {
    const err = { InstructionError: [2, { Custom: 1 }] };
    const final = setup({ status: { err, confirmationStatus: "finalized" } });
    await expect(final.run("rejected")).rejects.toThrow("Preflight");
    expect(await final.run("landed")).toBe("landed-2");
    expect(final.sendAndConfirm).not.toHaveBeenCalled();
    const open = setup({ status: { err, confirmationStatus: "confirmed" } });
    await expect(open.run("rejected")).rejects.toThrow("Preflight");
    await expect(open.run("landed")).rejects.toThrow("requires chain confirmation");
    expect(open.send).toHaveBeenCalledTimes(1);
  });

  it("still refuses another result while a signed one may land", async () => {
    const t = setup();
    await expect(t.run("rejected")).rejects.toThrow("Preflight");
    await expect(t.run("landed", { intent: "another result" })).rejects.toThrow("different signed operation");
    expect(t.send).toHaveBeenCalledTimes(1);
  });
});
