import type { Address } from "@solana/kit";
import { expect, it, vi } from "vitest";
import type { AccountSnapshot } from "../src/account-reader.js";
import { oneLook } from "../src/one-look.js";
import type { WorkerContext } from "../src/runtime.js";

const TASK = "Task1111111111111111111111111111111111111111" as Address, CLAIM = "C1aim111111111111111111111111111111111111111" as Address, CLOCK = "SysvarC1ock11111111111111111111111111111111" as Address;
const row = (lamports: bigint): AccountSnapshot => ({ data: new Uint8Array([1]), owner: TASK, executable: false, lamports });

function context(byHand: boolean, read: (account: Address) => Promise<AccountSnapshot | null>) {
  const readAccountInfo = vi.fn(read), getBalance = vi.fn(async () => 5n);
  return { readAccountInfo, getBalance, ctx: { byHand, signer: { address: "payer" }, readAccountInfo, getBalance, readAccount: async (account: Address) => (await readAccountInfo(account))?.data ?? null } as unknown as WorkerContext };
}

it("asks for everything it will need at once, and for nothing twice", async () => {
  const answers: (() => void)[] = [];
  const { ctx, readAccountInfo, getBalance } = context(true, () => new Promise(resolve => { answers.push(() => resolve(row(7n))); }));
  const look = oneLook(ctx);
  look.ahead([TASK, CLAIM]);
  // Both are on their way before either has an answer.
  expect(readAccountInfo.mock.calls).toEqual([[TASK], [CLAIM]]);
  for (const answer of answers) answer();
  expect(await look.ctx.readAccount(TASK)).toEqual(new Uint8Array([1]));
  expect(await look.ctx.getBalance!(CLAIM)).toBe(7n);
  expect(readAccountInfo).toHaveBeenCalledTimes(2);
  expect(getBalance).not.toHaveBeenCalled();
  look.end();
  void look.ctx.readAccountInfo!(TASK);
  expect(readAccountInfo).toHaveBeenCalledTimes(3);
});

it("asks once more for what could not be read ahead", async () => {
  let there = false;
  const { ctx, readAccountInfo } = context(true, async () => { if (!there) throw new Error("busy"); return row(7n); });
  const look = oneLook(ctx);
  look.ahead([TASK]);
  await expect(look.ctx.readAccountInfo!(TASK)).rejects.toThrow("busy");
  there = true;
  await expect(look.ctx.readAccountInfo!(TASK)).resolves.toMatchObject({ lamports: 7n });
  expect(readAccountInfo).toHaveBeenCalledTimes(2);
});

it("never keeps the clock, takes what the quote read before, and leaves the worker of a program as it is", async () => {
  const { ctx, readAccountInfo } = context(true, async () => row(7n));
  const quote = oneLook(ctx);
  quote.ahead([TASK]);
  const step = oneLook(ctx, quote.seen, [TASK]);
  step.ahead([TASK, CLAIM]);
  expect(readAccountInfo.mock.calls).toEqual([[TASK], [CLAIM]]);
  await step.ctx.readAccountInfo!(CLOCK);
  await step.ctx.readAccountInfo!(CLOCK);
  expect(readAccountInfo).toHaveBeenCalledTimes(4);
  const program = context(false, async () => row(7n));
  oneLook(program.ctx).ahead([TASK, CLAIM]);
  expect(program.readAccountInfo).not.toHaveBeenCalled();
});
