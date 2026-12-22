// Value in equals value out in every ending. See task-walks.mjs.
//
// Run more:  AGENC_WALKS=40 node --test tests-integration/task-walks.test.mjs
// Repeat one: AGENC_WALK_SEED=17 AGENC_WALKS=1 node --test tests-integration/task-walks.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { KINDS, answers, start, walk, finish } from "./task-walks.mjs";

const walks = Number(process.env.AGENC_WALKS ?? 2);
const first = Number(process.env.AGENC_WALK_SEED ?? 1);
const seen = answers();

for (const token of [false, true]) {
  for (const [index, kind] of KINDS.entries()) {
    if (token && (kind === "contest" || kind === "race, direct")) continue; // paid in SOL only
    test(`${token ? "USDC" : "SOL"} ${kind}: custody holds what is owed after every step, and everybody is paid out at the end`, async () => {
      for (let seed = first; seed < first + walks; seed++) {
        const s = await start(kind, token, seed);
        const who = ["all", "creator", "workers"][(seed + index) % 3];
        try {
          await walk(s, 26, seen);
          await finish(s, who, seen);
        } catch (error) {
          error.message = `seed ${seed}, ${who} at the end: ${error.message}\n${s.log.join(" ")}`;
          throw error;
        }
      }
    });
  }
}

test("no walk met an overflow, a corrupt account or an unbalanced instruction", () => {
  assert.deepEqual([...seen.odd], []);
  assert.ok(seen.landed.get("claim") > 0 && seen.landed.get("close_task") > 0);
});
