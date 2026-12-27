/**
 * ListingCard service tags (`showTags`).
 *
 * The list is opt-in: without the prop the card's markup is what it was before
 * the prop existed. With it, each on-chain tag shows once in its original
 * order, and a listing whose tags are empty or malformed gets the default card.
 *
 * REVERT-SENSITIVE: every case first finds the "Tags" list, so a card that
 * ignores `showTags` goes red in all of them, the "renders nothing" ones too.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { values } from "@tetsuo-ai/marketplace-sdk";
import type { ReactElement } from "react";
import { ListingCard } from "../../src/components/index.js";
import {
  makeIndexerListing,
  makeListingRow,
} from "../../src/components/__fixtures__/index.js";

afterEach(cleanup);

/** The 64-byte tags field holding `text` as is, whether or not it is valid. */
function tagsField(text: string): Uint8Array {
  const field = new Uint8Array(values.LISTING_TAGS_BYTES);
  field.set(new TextEncoder().encode(text));
  return field;
}

/** A listing row whose on-chain tags field is `tags`. */
function rowWithTags(tags: Uint8Array) {
  return makeListingRow(undefined, { tags });
}

/** The markup a card renders on its own. */
function markupOf(ui: ReactElement): string {
  const { container, unmount } = render(ui);
  const html = container.innerHTML;
  unmount();
  return html;
}

function tagList(): HTMLElement {
  return screen.getByRole("list", { name: "Tags" });
}

function shownTags(): Array<string | null> {
  return within(tagList())
    .getAllByRole("listitem")
    .map((item) => item.textContent);
}

describe("ListingCard showTags", () => {
  it("shows each tag once, in its original order", () => {
    const row = rowWithTags(
      values.encodeListingTags([
        "docs",
        "english-to-french",
        "docs",
        "api",
        "english-to-french",
      ]),
    );
    render(<ListingCard listing={row} showTags />);
    expect(shownTags()).toEqual(["docs", "english-to-french", "api"]);
  });

  it("shows a single tag that fills the whole field", () => {
    const tag = "a".repeat(values.LISTING_TAGS_BYTES);
    render(<ListingCard listing={rowWithTags(tagsField(tag))} showTags />);
    expect(shownTags()).toEqual([tag]);
  });

  it.each([
    ["no tags", tagsField("")],
    ["a blank tag", tagsField("docs,,api")],
    ["a tag that is not lowercase-kebab", tagsField("docs,Not Kebab")],
    ["bytes after the first NUL", tagsField("docs\u0000api")],
    ["invalid UTF-8", new Uint8Array(values.LISTING_TAGS_BYTES).fill(0xff)],
    ["a field of the wrong length", new Uint8Array(3)],
  ])("renders the default card for %s", (_name, tags) => {
    const { container, rerender } = render(
      <ListingCard listing={rowWithTags(tagsField("docs"))} showTags />,
    );
    expect(shownTags()).toEqual(["docs"]);

    const row = rowWithTags(tags);
    rerender(<ListingCard listing={row} showTags />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(container.innerHTML).toBe(markupOf(<ListingCard listing={row} />));
  });

  it.each([
    ["styled", false],
    ["unstyled", true],
  ])("the list is the only difference from the default %s card", (_name, unstyled) => {
    const props = {
      listing: makeListingRow(),
      moderation: makeIndexerListing(),
      onHire: () => {},
      onSelect: () => {},
      unstyled,
    };
    const byDefault = markupOf(<ListingCard {...props} />);
    expect(markupOf(<ListingCard {...props} showTags={false} />)).toBe(byDefault);

    const { container } = render(<ListingCard {...props} showTags />);
    expect(container.innerHTML).not.toBe(byDefault);
    tagList().remove();
    expect(container.innerHTML).toBe(byDefault);
  });

  it("keeps the list, its name and its items when unstyled, without agenc-* classes", () => {
    const { container } = render(
      <ListingCard listing={makeListingRow()} showTags unstyled />,
    );
    expect(tagList().tagName).toBe("UL");
    expect(shownTags()).toEqual(["english-to-french", "docs"]);
    expect(container.querySelector('[class*="agenc-"]')).toBeNull();
  });
});
