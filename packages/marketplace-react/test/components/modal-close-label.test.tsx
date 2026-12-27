/**
 * The Modal close button always has a readable accessible name: a blank
 * `closeLabel` counts as missing and falls back to the catalog default.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Modal } from "../../src/components/index.js";
import { COMPONENT_CATALOG } from "../../src/components/strings.js";

afterEach(cleanup);

const CLOSE_ID = "components.common.close";

function renderModal(closeLabel?: string, onClose: () => void = () => {}) {
  render(
    <Modal open onClose={onClose} title="Title" closeLabel={closeLabel}>
      body
    </Modal>,
  );
  return screen.getByRole("button");
}

const BLANK: Array<[string, string]> = [
  ["empty", ""],
  ["spaces only", "   "],
  ["tabs and newlines only", "\t\n "],
];

describe("Modal close label", () => {
  it("uses the default label when closeLabel is omitted", () => {
    expect(renderModal().getAttribute("aria-label")).toBe("Close");
  });

  it("keeps a nonblank custom label exactly as given", () => {
    expect(renderModal(" Dismiss dialog ").getAttribute("aria-label")).toBe(
      " Dismiss dialog ",
    );
  });

  it.each(BLANK)("uses the default label when closeLabel is %s", (_, label) => {
    expect(renderModal(label).getAttribute("aria-label")).toBe("Close");
  });

  it.each(BLANK)(
    "falls back to a translated default when closeLabel is %s",
    (_, label) => {
      const catalog = COMPONENT_CATALOG as Record<string, string>;
      const english = catalog[CLOSE_ID]!;
      catalog[CLOSE_ID] = "Fermer";
      try {
        expect(renderModal(label).getAttribute("aria-label")).toBe("Fermer");
      } finally {
        catalog[CLOSE_ID] = english;
      }
    },
  );

  it("calls onClose once per close button click, keeping the same glyph", () => {
    const onClose = vi.fn();
    const button = renderModal("  ", onClose);
    expect(button.textContent).toBe("×");
    fireEvent.click(button);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
