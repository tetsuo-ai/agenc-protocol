import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as sdk from "../src/index.js";
import * as generated from "../src/generated/index.js";
import { slots } from "../src/facade/reward-slots.js";

it("keeps the generated account decoders available at the SDK root", () => {
  expect(sdk.decodeRewardMint).toBe(generated.decodeRewardMint);
  expect(sdk.decodeTokenLedger).toBe(generated.decodeTokenLedger);
});

const idl = JSON.parse(
  readFileSync(new URL("../../../artifacts/anchor/idl/agenc_coordination.json", import.meta.url), "utf8"),
) as { instructions: { name: string; accounts: { name: string }[] }[] };

it.each(Object.entries(slots))("inserts %s token accounts after the IDL slots", (kind, names) => {
  const instruction = idl.instructions.find((ix) => ix.name === kind);
  expect(names.split(" ")).toEqual(
    instruction?.accounts.map(({ name }) => name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())),
  );
});
