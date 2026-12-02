// P6.5 surface-versioning contract — SDK unit tests.
//
// The load-bearing requirement (PLAN.md P6.5 "done-when"): getDeployedSurface against
// an OLD-layout (349-byte, pre-surface_revision) ProtocolConfig — today's mainnet
// account — MUST return `listings: false` via the fallback path WITHOUT throwing; a
// full-surface (new-layout, surface_revision stamped) account returns `listings: true`.
//
// These tests hand-build raw ProtocolConfig buffers (old size vs new size) and feed
// them through a minimal fake kit RPC, so they prove the tolerance without an on-chain
// program.
import { describe, it, expect } from "vitest";
import { Buffer } from "node:buffer";
import { getU16Encoder, type Address } from "@solana/kit";
import {
  getDeployedSurface,
  capabilitiesForRevision,
  readSurfaceRevision,
  assertCapability,
  SurfaceNotDeployedError,
  SURFACE_REVISION_FULL,
  SURFACE_REVISION_AUDIT_HARDENING,
  SURFACE_REVISION_AUTHORITY_FEED,
  SURFACE_REVISION_TASK_QUOTAS,
  SURFACE_REVISION_FEE_QUALIFIED_RATINGS,
  SURFACE_REVISION_ACCOUNTABLE_REVIEW,
  SURFACE_REVISION_REQUIRED_FILES,
  SURFACE_REVISION_CURRENT,
  SURFACE_REVISION_OFFSET,
  OLD_PROTOCOL_CONFIG_SIZE,
  NEW_PROTOCOL_CONFIG_SIZE,
  type CapabilitySet,
} from "../src/facade/surface.js";

// ---------------------------------------------------------------------------
// Hand-built ProtocolConfig buffers.
// readSurfaceRevision only inspects the buffer LENGTH and the 2 bytes at offset
// 349, so a zero-filled prefix is a faithful stand-in for the real account here.
// ---------------------------------------------------------------------------

/** Today's mainnet account: 349 bytes, no surface_revision tail. */
function oldLayoutBuffer(): Uint8Array {
  return new Uint8Array(OLD_PROTOCOL_CONFIG_SIZE);
}

/** A migrated account: 351 bytes with surface_revision = `revision` at offset 349. */
function newLayoutBuffer(revision: number): Uint8Array {
  const buf = new Uint8Array(NEW_PROTOCOL_CONFIG_SIZE);
  getU16Encoder().write(revision, buf, SURFACE_REVISION_OFFSET);
  return buf;
}

/**
 * Minimal fake kit RPC exposing just `getAccountInfo` in the base64 shape
 * `fetchEncodedAccount` consumes (`{ value: null }` or
 * `{ value: { data: [b64, "base64"], ... } }`).
 */
function makeAccountRpc(data: Uint8Array | null) {
  return {
    getAccountInfo() {
      return {
        send: async () =>
          data === null
            ? { value: null }
            : {
                value: {
                  data: [Buffer.from(data).toString("base64"), "base64"],
                  executable: false,
                  lamports: 1n,
                  owner:
                    "HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK" as Address,
                  rentEpoch: 0n,
                  space: BigInt(data.length),
                },
              },
      };
    },
  } as never;
}

describe("readSurfaceRevision (pure decode, old-layout tolerant)", () => {
  it("returns 0 for the OLD 349-byte layout (no surface_revision tail) without throwing", () => {
    expect(readSurfaceRevision(oldLayoutBuffer())).toBe(0);
  });

  it("returns 0 for an unstamped new-layout account", () => {
    expect(readSurfaceRevision(newLayoutBuffer(0))).toBe(0);
  });

  it("reads the stamped revision from a new-layout account", () => {
    expect(readSurfaceRevision(newLayoutBuffer(SURFACE_REVISION_FULL))).toBe(
      SURFACE_REVISION_FULL,
    );
    expect(readSurfaceRevision(newLayoutBuffer(258))).toBe(258); // multi-byte LE check
  });

  it("returns 0 for a truncated/garbage buffer instead of throwing", () => {
    expect(readSurfaceRevision(new Uint8Array(0))).toBe(0);
    expect(readSurfaceRevision(new Uint8Array(8))).toBe(0);
    expect(readSurfaceRevision(new Uint8Array(350))).toBe(0); // 1 byte short of the u16
  });
});

describe("capabilitiesForRevision (typed mapping)", () => {
  it("revision 0 -> conservative canary surface (every capability false)", () => {
    const caps = capabilitiesForRevision(0);
    expect(caps.fullSurface).toBe(false);
    expect(caps.listings).toBe(false);
    expect(caps.disputes).toBe(false);
    expect(caps.bonds).toBe(false);
    expect(caps.referrals).toBe(false);
    expect(caps.surfaceRevision).toBe(0);
  });

  it("revision FULL -> full surface (every capability true)", () => {
    const caps = capabilitiesForRevision(SURFACE_REVISION_FULL);
    expect(caps.fullSurface).toBe(true);
    expect(caps.listings).toBe(true);
    expect(caps.disputes).toBe(true);
    expect(caps.bonds).toBe(true);
    expect(caps.referrals).toBe(true);
    expect(caps.governance).toBe(true);
    expect(caps.skills).toBe(true);
    expect(caps.reputation).toBe(true);
    expect(caps.bids).toBe(true);
    // goods is revision-GATED (batch 4): NOT implied by the full surface at
    // revision 1 — it needs surface_revision >= 4.
    expect(caps.goods).toBe(false);
    expect(caps.surfaceRevision).toBe(SURFACE_REVISION_FULL);
  });

  it("goods capability is gated on surface_revision >= 4 (batch 4)", () => {
    // Every revision below 4 leaves goods off, even though the rest of the full
    // surface is on from revision 1.
    for (const rev of [0, 1, 2, 3]) {
      const caps = capabilitiesForRevision(rev);
      expect(caps.goods).toBe(false);
    }
    // Revision 4 turns goods on; higher revisions keep it on (monotonic).
    expect(capabilitiesForRevision(4).goods).toBe(true);
    expect(capabilitiesForRevision(4).fullSurface).toBe(true);
    expect(capabilitiesForRevision(SURFACE_REVISION_CURRENT).goods).toBe(true);
    // assertCapability throws below 4 and passes at/above.
    expect(() =>
      assertCapability(capabilitiesForRevision(3), "goods"),
    ).toThrow();
    expect(() =>
      assertCapability(capabilitiesForRevision(4), "goods"),
    ).not.toThrow();
  });

  it("maps the audit-hardening/current revision as a monotonic full surface", () => {
    expect(SURFACE_REVISION_AUDIT_HARDENING).toBe(5);
    expect(SURFACE_REVISION_CURRENT).toBe(SURFACE_REVISION_REQUIRED_FILES);
    const caps = capabilitiesForRevision(SURFACE_REVISION_CURRENT);
    expect(caps.fullSurface).toBe(true);
    expect(caps.goods).toBe(true);
    expect(caps.feeQualifiedRatings).toBe(true);
    expect(caps.accountableReview).toBe(true);
    expect(caps.requiredFiles).toBe(true);
    expect(caps.surfaceRevision).toBe(10);
  });

  it("requires revision 9 for accountable review, and keeps revision 8 a full surface", () => {
    expect(SURFACE_REVISION_ACCOUNTABLE_REVIEW).toBe(9);
    for (const revision of [0, 1, 4, 5, 6, 7, 8, SURFACE_REVISION_CURRENT + 1, 65535]) {
      const caps = capabilitiesForRevision(revision);
      expect(caps.accountableReview).toBe(false);
      expect(() => assertCapability(caps, "accountableReview")).toThrow(
        SurfaceNotDeployedError,
      );
    }
    // Revision 8 still reads as the full surface it is (reads keep working);
    // only the revision 9 wires are withheld.
    const revision8 = capabilitiesForRevision(8);
    expect(revision8.fullSurface).toBe(true);
    expect(revision8.listings).toBe(true);
    expect(revision8.feeQualifiedRatings).toBe(true);
    // Revision 9 is no longer an unknown revision mapped to the canary set.
    const revision9 = capabilitiesForRevision(9);
    expect(revision9.fullSurface).toBe(true);
    expect(revision9.listings).toBe(true);
    expect(revision9.disputes).toBe(true);
    expect(revision9.goods).toBe(true);
    expect(revision9.feedAuthorityVotes).toBe(true);
    expect(revision9.taskCreationQuotas).toBe(true);
    expect(revision9.feeQualifiedRatings).toBe(true);
    expect(() => assertCapability(revision9, "accountableReview")).not.toThrow();
    expect(revision9.requiredFiles).toBe(false);
  });

  it("requires the distinct revision-6 wallet-vote capability", () => {
    for (const revision of [0, 1, 2, 3, 4, 5, SURFACE_REVISION_CURRENT + 1, 65535]) {
      const caps = capabilitiesForRevision(revision);
      expect(caps.feedAuthorityVotes).toBe(false);
      expect(() => assertCapability(caps, "feedAuthorityVotes")).toThrow(
        SurfaceNotDeployedError,
      );
    }
    expect(capabilitiesForRevision(6).feedAuthorityVotes).toBe(true);
    expect(capabilitiesForRevision(7).feedAuthorityVotes).toBe(true);
  });

  it("requires revision 7 for optional task creation quotas", () => {
    for (const revision of [0, 5, 6, SURFACE_REVISION_CURRENT + 1, 65535]) {
      expect(capabilitiesForRevision(revision).taskCreationQuotas).toBe(false);
    }
    expect(capabilitiesForRevision(7).taskCreationQuotas).toBe(true);
  });

  it("fails closed for a future revision this SDK does not understand", () => {
    const caps = capabilitiesForRevision(SURFACE_REVISION_CURRENT + 1);
    expect(caps.surfaceRevision).toBe(SURFACE_REVISION_CURRENT + 1);
    expect(caps.fullSurface).toBe(false);
    expect(caps.listings).toBe(false);
    expect(caps.goods).toBe(false);
    expect(() => assertCapability(caps, "listings")).toThrow(
      SurfaceNotDeployedError,
    );
  });
});

describe("getDeployedSurface (the acceptance test)", () => {
  it("OLD-layout mainnet account -> returns listings:false via fallback WITHOUT erroring", async () => {
    const rpc = makeAccountRpc(oldLayoutBuffer());
    const surface = await getDeployedSurface(rpc);
    expect(surface.listings).toBe(false);
    expect(surface.fullSurface).toBe(false);
    expect(surface.surfaceRevision).toBe(0);
  });

  it("full-surface (new-layout, surface_revision stamped) account -> returns listings:true", async () => {
    const rpc = makeAccountRpc(newLayoutBuffer(SURFACE_REVISION_FULL));
    const surface = await getDeployedSurface(rpc);
    expect(surface.listings).toBe(true);
    expect(surface.fullSurface).toBe(true);
    expect(surface.surfaceRevision).toBe(SURFACE_REVISION_FULL);
  });

  it("migrated-but-unstamped (new-layout, surface_revision=0) account -> conservative surface", async () => {
    const rpc = makeAccountRpc(newLayoutBuffer(0));
    const surface = await getDeployedSurface(rpc);
    expect(surface.listings).toBe(false);
    expect(surface.surfaceRevision).toBe(0);
  });

  it("missing account -> conservative surface (no throw)", async () => {
    const rpc = makeAccountRpc(null);
    const surface = await getDeployedSurface(rpc);
    expect(surface.listings).toBe(false);
    expect(surface.surfaceRevision).toBe(0);
  });
});

describe("revision 8 (live on mainnet since 2026-10-28)", () => {
  it("is exported from the package root, below the current revision 10", async () => {
    const root = await import("../src/index.js");
    expect(root.SURFACE_REVISION_FEE_QUALIFIED_RATINGS).toBe(8);
    expect(root.SURFACE_REVISION_ACCOUNTABLE_REVIEW).toBe(9);
    expect(root.SURFACE_REVISION_CURRENT).toBe(10);
    expect(root.SURFACE_REVISION_CURRENT).toBe(
      root.SURFACE_REVISION_REQUIRED_FILES,
    );
    expect(root.SURFACE_REVISION_AUTHORITY_FEED).toBe(6);
    expect(root.SURFACE_REVISION_TASK_QUOTAS).toBe(7);
  });

  it("reads a stamped revision-8 ProtocolConfig as the full surface", async () => {
    const surface = await getDeployedSurface(
      makeAccountRpc(newLayoutBuffer(SURFACE_REVISION_FEE_QUALIFIED_RATINGS)),
    );
    expect(surface).toMatchObject({
      surfaceRevision: 8,
      fullSurface: true,
      listings: true,
      goods: true,
      feedAuthorityVotes: true,
      taskCreationQuotas: true,
      feeQualifiedRatings: true,
      accountableReview: false,
    });
    for (const capability of [
      "feedAuthorityVotes",
      "taskCreationQuotas",
      "feeQualifiedRatings",
    ] as const) {
      expect(() => assertCapability(surface, capability)).not.toThrow();
    }
  });

  it("reads a stamped revision-9 ProtocolConfig as the full surface with accountable review", async () => {
    const surface = await getDeployedSurface(
      makeAccountRpc(newLayoutBuffer(SURFACE_REVISION_ACCOUNTABLE_REVIEW)),
    );
    expect(surface).toMatchObject({
      surfaceRevision: 9,
      fullSurface: true,
      listings: true,
      disputes: true,
      feeQualifiedRatings: true,
      accountableReview: true,
    });
  });
});

describe("assertCapability + SurfaceNotDeployedError", () => {
  it("throws a typed SurfaceNotDeployedError when the capability is not live", () => {
    const surface: CapabilitySet = capabilitiesForRevision(0);
    let thrown: unknown;
    try {
      assertCapability(surface, "listings");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SurfaceNotDeployedError);
    const e = thrown as SurfaceNotDeployedError;
    expect(e.capability).toBe("listings");
    expect(e.surface.surfaceRevision).toBe(0);
    expect(e.name).toBe("SurfaceNotDeployedError");
    expect(e.message).toContain("not deployed");
  });

  it("does not throw when the capability is live (full surface)", () => {
    const surface = capabilitiesForRevision(SURFACE_REVISION_FULL);
    expect(() => assertCapability(surface, "listings")).not.toThrow();
    expect(() => assertCapability(surface, "disputes")).not.toThrow();
  });
});
