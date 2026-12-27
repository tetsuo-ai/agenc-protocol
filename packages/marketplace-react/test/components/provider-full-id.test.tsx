/**
 * The "Full ID" disclosure in the `ProviderCard` header.
 *
 * The header shows the agent id shortened to `head…tail`, and two different ids
 * can shorten to the SAME text. So the revealed value must be the id of the
 * provider on the card right now: `SAME_ENDS` below looks identical to
 * `FIXTURE_AGENT` when shortened, and the card must still close for it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { useLayoutEffect, type ReactElement } from "react";
import { ProviderCard, truncateAddress } from "../../src/components/index.js";
import {
  FIXTURE_AGENT,
  FIXTURE_LISTING,
  makeTrackRecord,
} from "../../src/components/__fixtures__/index.js";

afterEach(cleanup);

/** Another provider whose shortened id reads the same as FIXTURE_AGENT's. */
const SAME_ENDS = `So11${"A".repeat(35)}1112`;

function card(agent?: string | null): ReactElement {
  return <ProviderCard agent={agent} trackRecord={makeTrackRecord()} />;
}

function toggle(): HTMLElement {
  return screen.getByRole("button", { name: /^Full ID of / });
}

describe("ProviderCard full agent id", () => {
  it("opens and closes from a native button that keeps focus", () => {
    render(card(FIXTURE_AGENT));
    const button = toggle();
    // A native, enabled button in the tab order: Enter and Space work as clicks.
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.tabIndex).toBe(0);
    expect(button.getAttribute("aria-label")).toBe("Full ID of So11…1112");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.hasAttribute("aria-controls")).toBe(false);
    expect(screen.queryByText(FIXTURE_AGENT)).toBeNull();

    button.focus();
    fireEvent.click(button);
    const full = screen.getByText(FIXTURE_AGENT);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe(full.id);
    // Plain text outside the button, so it can be selected and copied exactly.
    expect(full.textContent).toBe(FIXTURE_AGENT);
    expect(full.closest("button")).toBeNull();
    expect(screen.getByText("So11…1112")).toBeTruthy();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(FIXTURE_AGENT)).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it.each([
    ["a different id", String(FIXTURE_LISTING)],
    ["an id that shortens to the same text", SAME_ENDS],
  ])("closes in the first commit when the provider changes to %s", (_name, next) => {
    const commits: string[] = [];
    function Recorder({ agent }: { agent: string }) {
      // Runs after the DOM is updated and before the browser paints.
      useLayoutEffect(() => {
        commits.push(document.body.textContent ?? "");
      });
      return card(agent);
    }
    const { rerender } = render(<Recorder agent={FIXTURE_AGENT} />);
    const button = toggle();
    button.focus();
    fireEvent.click(button);
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();

    commits.length = 0;
    rerender(<Recorder agent={next} />);
    expect(commits.length).toBeGreaterThan(0);
    for (const text of commits) {
      expect(text).toContain(truncateAddress(next));
      expect(text).not.toContain(FIXTURE_AGENT);
      expect(text).not.toContain(next);
    }
    // The same button, still focused, now opens the new provider's id.
    expect(toggle()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(screen.getByText(next)).toBeTruthy();
    expect(screen.queryByText(FIXTURE_AGENT)).toBeNull();

    // Going back to the first provider starts closed as well.
    rerender(<Recorder agent={FIXTURE_AGENT} />);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(FIXTURE_AGENT)).toBeNull();
    expect(screen.queryByText(next)).toBeNull();
  });

  it.each([
    ["undefined", undefined, null],
    ["null", null, null],
    ["an empty string", "", null],
    ["an id of nine characters", "agent-007", "agent-007"],
  ])("has no button for %s", (_name, agent, shown) => {
    // Ten characters is the shortest id that gets shortened.
    const { container, rerender } = render(card("agent-0007"));
    fireEvent.click(toggle());
    expect(screen.getByText("agent-0007")).toBeTruthy();

    rerender(card(agent));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("agent-0007")).toBeNull();
    expect(container.querySelector("header")?.textContent).toBe(
      `Provider${shown ?? ""}Unverified`,
    );
  });

  it("works in the loading, error and empty states and stays open between them", () => {
    const { rerender } = render(
      <ProviderCard agent={FIXTURE_AGENT} trackRecord={null} isLoading />,
    );
    fireEvent.click(toggle());
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();
    rerender(
      <ProviderCard agent={FIXTURE_AGENT} trackRecord={null} error={new Error("rpc")} />,
    );
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();
    rerender(<ProviderCard agent={FIXTURE_AGENT} trackRecord={null} />);
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();
    rerender(card(FIXTURE_AGENT));
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();
    fireEvent.click(toggle());
    expect(screen.queryByText(FIXTURE_AGENT)).toBeNull();
  });

  it("keeps two open cards apart and passes axe", async () => {
    const { container } = render(
      <>
        {card(FIXTURE_AGENT)}
        {card(FIXTURE_AGENT)}
      </>,
    );
    const [first, second] = screen.getAllByRole("region", { name: "Provider" });
    fireEvent.click(within(first!).getByRole("button"));
    expect(within(first!).getByText(FIXTURE_AGENT)).toBeTruthy();
    expect(within(second!).queryByText(FIXTURE_AGENT)).toBeNull();

    fireEvent.click(within(second!).getByRole("button"));
    expect(within(second!).getByText(FIXTURE_AGENT).id).not.toBe(
      within(first!).getByText(FIXTURE_AGENT).id,
    );
    const { violations } = await axe.run(container, {
      // jsdom has no layout; see a11y.test.tsx.
      rules: { "color-contrast": { enabled: false } },
    });
    expect(
      violations.filter((v) => v.impact === "serious" || v.impact === "critical"),
    ).toHaveLength(0);
  });

  it("emits no agenc-* classes when unstyled and open", () => {
    const { container } = render(
      <ProviderCard agent={FIXTURE_AGENT} trackRecord={makeTrackRecord()} unstyled />,
    );
    fireEvent.click(toggle());
    expect(screen.getByText(FIXTURE_AGENT)).toBeTruthy();
    expect(container.querySelector('[class*="agenc-"]')).toBeNull();
  });
});
