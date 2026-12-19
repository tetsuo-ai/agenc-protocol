// A worker that records an https pointer to its own host, which only ever answers 503, with nothing
// in the store. No look is ever "unreadable", so there is no warning and no automatic turn-down, and the delivery is
// paid when its review time ends.
import { expect, it } from "vitest";
import { autoTurnDownGate, newWatch, probeCandidates, recordCheck } from "../src/delivery-readability.js";

const HOUR = 3_600_000;
const STORE = "https://store.test/artifacts/";

it("a 503 from the worker leaves the automatic gate closed even after repeated store misses", async () => {
  const fetchBytes = async (uri: string): Promise<Uint8Array> => {
    throw Object.assign(new Error("no"), { status: uri.startsWith(STORE) ? 404 : 503 });
  };
  let watch = newWatch("hash:1");
  const end = 24 * HOUR;
  for (let at = 0; at <= 22 * HOUR; at += HOUR) {
    const answer = await probeCandidates(["https://worker.test/never", `${STORE}${"a".repeat(64)}`], "a".repeat(64), fetchBytes,
      { state: "unreadable", reason: "none" }, uri => uri.startsWith(STORE));
    watch = recordCheck(watch, { at, chainAt: at, ...answer });
  }
  expect(watch.checks.at(-1)!.state).toBe("unknown");
  expect(autoTurnDownGate({ watch, enabled: true, windowEndsAt: end, now: 22 * HOUR, marginMs: 120_000 }).ok).toBe(false);
});
