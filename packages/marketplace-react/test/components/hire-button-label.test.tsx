/**
 * The label of the connected `<HireButton>`: a blank `label` falls back to the
 * localized default (with or without the price), any other label is kept as it
 * is, and opening the checkout places no order.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AgencProvider } from "../../src/provider/index.js";
import { HireButton, type HireButtonProps } from "../../src/components/index.js";
import type {
  AgencProviderConfig,
  MarketplaceClient,
  ReadTransport,
} from "../../src/types.js";
import {
  FIXTURE_AGENT,
  FIXTURE_LISTING,
  makeListing,
} from "../../src/components/__fixtures__/index.js";

afterEach(cleanup);

const listing = { address: FIXTURE_LISTING, account: makeListing() };

/** Render the real button and return the two calls an order would make. */
function renderButton(props: Pick<HireButtonProps, "label" | "showPriceInLabel">) {
  const hireFromListing = vi.fn();
  const buildHireInput = vi.fn();
  const config: AgencProviderConfig = {
    network: "localnet",
    queryTransport: {
      kind: "indexer",
      listActiveListings: async () => [],
      listingHires: async () => [],
    } as unknown as ReadTransport,
    client: {
      signer: { address: FIXTURE_AGENT },
      transport: {},
      hireFromListing,
    } as unknown as MarketplaceClient,
    signer: { address: FIXTURE_AGENT } as AgencProviderConfig["signer"],
  };
  render(
    <AgencProvider config={config}>
      <HireButton listing={listing} buildHireInput={buildHireInput} {...props} />
    </AgencProvider>,
  );
  return { hireFromListing, buildHireInput };
}

const buttonText = () => screen.getByRole("button").textContent;

describe("HireButton label", () => {
  it.each([
    ["no label", undefined],
    ["an empty label", ""],
    ["spaces", "   "],
    ["a tab and a line break", "\t\n"],
    ["a non-breaking space", "\u00a0"],
  ])("uses the localized default for %s, in both price modes", (_name, label) => {
    renderButton({ label });
    expect(buttonText()).toBe("Hire for 0.25 SOL");
    cleanup();
    renderButton({ label, showPriceInLabel: false });
    expect(buttonText()).toBe("Hire");
  });

  it.each([true, false])(
    "keeps a nonblank label as it is (showPriceInLabel: %s)",
    (showPriceInLabel) => {
      renderButton({ label: " Book now ", showPriceInLabel });
      expect(buttonText()).toBe(" Book now ");
    },
  );

  it("opens the checkout from the default label without placing an order", () => {
    const { hireFromListing, buildHireInput } = renderButton({ label: " " });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hire for 0.25 SOL" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("button", { name: /confirm and fund/i })).toBeTruthy();
    expect(buildHireInput).not.toHaveBeenCalled();
    expect(hireFromListing).not.toHaveBeenCalled();
  });
});
