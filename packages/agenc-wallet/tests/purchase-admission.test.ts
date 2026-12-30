import { expect, it, vi } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { purchaseAdmission, purchaseCriteria, refuseReservedPurchase, reservedPurchaseText } from "../src/purchase-admission.js";
import { listingDetails, tidyDetails } from "../src/listing-details.js";

it("reads the normalized seller-funded policy from the verified listing and preserves it in the cache", async () => {
  const { address } = await generateKeyPairSigner();
  const supplier = { version: 1, payingSeller: address, policy: { maxDebitLamports: "5000", allowedListings: [address],
    returnBeforeSecs: 600, reviewWindowSecs: 90, sharing: "public-brief" } };
  const details = listingDetails({ custom: { listingMetadata: { childHire: supplier,
    fulfilment: { minimumMarginCents: 4, privateInputs: true, childPolicyDigest: "0".repeat(64) } } } });
  const checked = details.fulfilment!.supplier!;
  expect(checked).toMatchObject(supplier);
  expect(checked.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(tidyDetails(details)).toEqual(details);
  expect(await purchaseAdmission({}, {}, true, checked.digest)).toEqual({});
  const admission = await purchaseAdmission({ childPolicyDigest: checked.digest }, {}, true, checked.digest);
  expect(purchaseCriteria(["One file"], admission)).toEqual(["One file", "Allow one seller-funded supplier under policy " + checked.digest]);
  await expect(purchaseAdmission({ childPolicyDigest: "0".repeat(64) }, {}, true, checked.digest)).rejects.toMatchObject({ code: "PRICE_CHANGED" });
  const invalid = listingDetails({ custom: { listingMetadata: { childHire: { ...supplier, payingSeller: "unknown" } } } });
  expect(invalid.fulfilment).toBeUndefined();
  await expect(purchaseAdmission({ childPolicyDigest: checked.digest }, {}, true, invalid.fulfilment?.supplier?.digest))
    .rejects.toMatchObject({ code: "PRICE_CHANGED" });
});

it("requires approved local staging for a commitment and rejects a fabricated public criterion", async () => {
  const commitment = "a".repeat(64);
  const requirement = { required: true, version: 1, commitment } as const;
  const stage = { approvedJobInputs: vi.fn(async () => requirement) };
  const admission = await purchaseAdmission({ privateCommitment: commitment }, stage, true, undefined);
  expect(stage.approvedJobInputs).toHaveBeenCalledWith(commitment);
  expect(purchaseCriteria([], admission)).toEqual(["Private input handoff v1: " + commitment]);
  expect(() => purchaseCriteria(purchaseCriteria([], admission), {})).toThrow();
  await expect(purchaseAdmission({ privateCommitment: commitment }, {}, true, undefined)).rejects.toThrow();
  await expect(purchaseAdmission({ privateCommitment: commitment }, stage, false, undefined)).rejects.toThrow();
  await expect(purchaseAdmission({ privateCommitment: "b".repeat(64) }, stage, true, undefined)).rejects.toThrow();
});

it("refuses staged files approved for a different provider before funding", async () => {
  const commitment = "c".repeat(64);
  const requirement = { required: true, version: 1, commitment } as const;
  const provider = (await generateKeyPairSigner()).address;
  const other = (await generateKeyPairSigner()).address;
  const stage = (recipient: string | null) => ({
    approvedJobInputs: vi.fn(async () => requirement),
    approvedJobInputRecipient: vi.fn(async () => recipient),
  });
  const forProvider = stage(provider);
  expect(await purchaseAdmission({ privateCommitment: commitment }, forProvider, true, undefined, provider))
    .toEqual({ privateInputs: requirement });
  expect(forProvider.approvedJobInputRecipient).toHaveBeenCalledWith(commitment);
  // Staged for any provider: the handoff binds the live authority later.
  expect(await purchaseAdmission({ privateCommitment: commitment }, stage(null), true, undefined, provider))
    .toEqual({ privateInputs: requirement });
  await expect(purchaseAdmission({ privateCommitment: commitment }, stage(other), true, undefined, provider))
    .rejects.toMatchObject({ code: "NOT_ALLOWED" });
  // No live authority, or a stage that cannot say who receives the files: refuse.
  await expect(purchaseAdmission({ privateCommitment: commitment }, stage(provider), true, undefined, null))
    .rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  await expect(purchaseAdmission({ privateCommitment: commitment }, { approvedJobInputs: async () => requirement }, true, undefined, provider))
    .rejects.toMatchObject({ code: "NOT_AVAILABLE" });
});

it("refuses checks that read as the wallet's own lines once the marketplace folds them, in any width or case (0.1.22 review)", () => {
  for (const [line, reserved] of [
    ["Agreed outputs v1： at least one file; required files: report.pdf", "Agreed outputs v1:"],
    ["Ａgreed outputs v1: text-only delivery allowed; no required files", "Agreed outputs v1:"],
    ["AGREED  OUTPUTS V1: at least one file; no required files", "Agreed outputs v1:"],
    [`Private input handoff v1：${"a".repeat(64)}`, "Private input handoff v1:"],
    [`Allow one seller－funded supplier under policy ${"0".repeat(64)}`, "Allow one seller-funded supplier under policy"],
    ["Share the approved input with supplier under grant ＡＢＣ", "Share the approved input with supplier under grant"],
  ]) {
    // 0.1.23: the refusal names the line it looks like and what to do, in plain words.
    expect(() => purchaseCriteria(["One file", line!], {}), line).toThrow(`One of the checks looks like a line AgenC reserves (${reserved}). Reword that check.`);
    expect(() => purchaseCriteria([line!], {}), line).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  }
  // A request or a message carrying one is refused too.
  expect(reservedPurchaseText(`Write it.\nＰrivate input handoff v1: ${"a".repeat(64)}`)).toBe(true);
  // Words that only mention them are the buyer's own check.
  expect(purchaseCriteria(["List the agreed outputs v1 files in the report."], {})).toEqual(["List the agreed outputs v1 files in the report."]);
});

it("says where a reserved line was found in an order, and refuses exactly what it refused before (0.1.23)", () => {
  const line = `Ｐrivate input handoff v1: ${"a".repeat(64)}`;
  expect(() => refuseReservedPurchase({ request: `Write it.\n${line}` }))
    .toThrow("The request looks like it has a line AgenC reserves (Private input handoff v1:). Reword that part.");
  expect(() => refuseReservedPurchase({ request: "Write it.", brief: "agenc.child-share.v1 please" }))
    .toThrow("The brief looks like it has a line AgenC reserves (agenc.child-share.v1). Reword that part.");
  expect(() => refuseReservedPurchase({ request: "Write it.", acceptance: ["One file", line] }))
    .toThrow("One of the checks looks like a line AgenC reserves (Private input handoff v1:). Reword that check.");
  // A check that only starts like the agreed outputs is the wallet's to add: refused when written, kept elsewhere.
  expect(() => refuseReservedPurchase({ request: "Write it.", acceptance: ["Agreed outputs v1： one file"] })).not.toThrow();
  expect(() => refuseReservedPurchase({ request: "Write it.", acceptance: ["A poem", 7] })).not.toThrow();
  for (const words of ["", "No reserved words here.", "Agreed outputs are listed below."]) {
    expect(() => refuseReservedPurchase({ request: words, brief: words, acceptance: [words] })).not.toThrow();
  }
});
