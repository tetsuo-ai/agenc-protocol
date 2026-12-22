import { expect, it } from "vitest";
import { thrownAt } from "../src/send-refusal.js";

function ask(words: string): never {
  throw new Error(words);
}
const caught = (words: string): Error => {
  try { return ask(words); } catch (error) { return error as Error; }
};

it("names the functions and lines a fault came through, and nothing of what it says", () => {
  const line = thrownAt(caught("https://rpc.example/?api-key=INVENTED\n    at X-API-Key (invented.ts:1:1)"));
  expect(line).toMatch(/^ at ask thrown-at\.test\.ts:\d+:\d+ < caught thrown-at\.test\.ts:\d+:\d+/);
  expect(line).not.toMatch(/INVENTED|X-API-Key|invented\.ts|https?:|\//);
  expect(line.split(" < ").length).toBeLessThanOrEqual(8);
});

it("says nothing where it cannot tell the words from the lines", () => {
  const changed = caught("the first words");
  expect(changed.stack).toContain("the first words");
  changed.message = "other words";
  expect(thrownAt(changed)).toBe("");
  for (const thrown of [null, undefined, "words", 7, { stack: "    at words (words.ts:1:1)" }]) expect(thrownAt(thrown)).toBe("");
});
