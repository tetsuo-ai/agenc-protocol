import { expect, it } from "vitest";
import { dateByChainClock, remainingJobMicrocents, RESTORE_HOLD_MS } from "../src/job-money.js";
import type { AgentRecord, WalletState } from "../src/store.js";
import * as ledger from "../src/child-hire-store.js";

it("subtracts distinct purchases, worker charges, and unsettled holds together", () => {
  const agent = {
    policy: { refill: { perDayCents: 100 } },
    refills: [{ id: "claim", ts: 1, usdCents: 40 }],
    jobSpends: [{ id: "funded", at: 1, microcents: "40000000" }],
    childHolds: { funded: { funded: true, purchase: "4000000", review: "1000000", rate: 100 } },
  } as unknown as AgentRecord;
  expect(remainingJobMicrocents(agent, 2)).toBe(10000000n);
  ledger.childHolds(agent).childHolds!.funded!.futurePurchase = "500000";
  expect(remainingJobMicrocents(agent, 2)).toBe(10000000n);
  expect(remainingJobMicrocents(agent, 86_400_002)).toBe(85000000n);
});

it("deducts unsettled SOL across purchases and keeps a signed worker debit held past midnight", () => {
  const agent = {
    refills: [{ work: {}, lamports: "5" }],
    childHolds: {
      pending: { funded: false, purchase: "20", review: "2" },
      funded: { funded: true, purchase: "10", review: "3" },
    },
  } as unknown as AgentRecord;
  expect(ledger.reservedLamports(agent)).toBe(30n);
  expect(ledger.reservedLamports(agent, "pending")).toBe(8n);
});

const DAY = 86_400_000, HOUR = 3_600_000, CHAIN = 1_800_000_000_000;
/** An agent with a dollar a day that spent 50 cents at `at`. */
const spentAt = (at: number, allowanceClock?: WalletState["allowanceClock"], until?: number) => ({
  ...(allowanceClock && { allowanceClock }),
  agents: { a: { policy: { refill: { perDayCents: 100 } }, jobSpends: [{ id: "job", at, microcents: "40000000" }], refills: [{ id: "review:job", ts: at, usdCents: 10 }],
    ...(until !== undefined && { allowanceUnknownUntil: until }) } },
}) as unknown as WalletState;
const left = (state: WalletState, chain: number) => remainingJobMicrocents(state.agents.a!, chain);

it("puts spending an older version dated by this computer's clock on the chain's clock, with its age", () => {
  // This computer is three days behind. Both were written an hour ago.
  const computer = CHAIN - 3 * DAY, state = spentAt(computer - HOUR);
  expect(dateByChainClock(state, CHAIN, computer, true)).toBe(true);
  expect(state).toEqual(spentAt(computer - HOUR));
  expect(dateByChainClock(state, CHAIN, computer)).toBe(true);
  expect(state).toEqual(spentAt(CHAIN - HOUR, "chain"));
  expect(left(state, CHAIN)).toBe(50000000n);
  // From here on a change of this computer's clock moves nothing.
  expect(dateByChainClock(state, CHAIN + HOUR, computer + 30 * DAY)).toBe(false);
  expect(left(state, CHAIN + DAY - HOUR)).toBe(100000000n);
  // Once its day is over by the chain's clock it goes, except for a step the network has not answered for.
  Object.assign(state.agents.a!.refills[0]!, { work: { lastValidBlockHeight: "1", fee: "1", rate: 100 } });
  expect(dateByChainClock(state, CHAIN + DAY - HOUR, computer)).toBe(true);
  expect(state.agents.a).toMatchObject({ jobSpends: [], refills: [{ id: "review:job", ts: CHAIN - HOUR }] });
});

it.each([undefined, "chain"] as const)("counts spending dated ahead as made now, for a day at most (clock of its dates: %s)", clock => {
  const state = spentAt(CHAIN + 365 * DAY, clock, CHAIN + 400 * DAY);
  dateByChainClock(state, CHAIN, CHAIN);
  expect(state).toEqual(spentAt(CHAIN, "chain", CHAIN + RESTORE_HOLD_MS));
  expect(left(state, CHAIN + DAY - 1)).toBe(50000000n);
  expect(left(state, CHAIN + DAY)).toBe(100000000n);
  // Two answers of the network can differ by some seconds. That writes nothing.
  expect(dateByChainClock(state, CHAIN - 5_000, CHAIN)).toBe(false);
});

it("starts the hold of a restore at the first reading of the chain's clock, whatever this computer's clock says", () => {
  // Restored while this computer was a year behind, and set right before the wallet opened.
  const state = spentAt(CHAIN - 2 * DAY, "restored", CHAIN - 364 * DAY);
  dateByChainClock(state, CHAIN, CHAIN);
  expect(state.agents.a!.allowanceUnknownUntil).toBe(CHAIN + RESTORE_HOLD_MS);
  expect(dateByChainClock(state, CHAIN + HOUR, CHAIN + 9 * DAY)).toBe(false);
  // One that an older version began keeps what is left of it.
  const older = spentAt(CHAIN - 2 * DAY, undefined, CHAIN + HOUR);
  dateByChainClock(older, CHAIN, CHAIN);
  expect(older.agents.a!.allowanceUnknownUntil).toBe(CHAIN + HOUR);
});
