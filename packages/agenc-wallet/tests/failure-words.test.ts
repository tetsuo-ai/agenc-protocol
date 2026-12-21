import { MISSING_PULL_REQUEST, SELLER_SETUP_FAILURE } from "@tetsuo-ai/agenc-worker";
import { expect, it } from "vitest";
import { failureWords, SELLER_SETUP_WORDS } from "../src/earn.js";

// The job's program ran and answered. Only the link is missing, so nothing "kept failing".
it("says that a result without its pull request lacks the link, given back or kept for the owner", () => {
  for (const end of ["; the claim was given back and the deposit came back", "; it is past the claim's first hour, so it was not given back", ""]) {
    expect(failureWords(MISSING_PULL_REQUEST + end)).toBe("its result has no link to the GitHub pull request the job asks for");
  }
  expect(failureWords(SELLER_SETUP_FAILURE)).toBe(SELLER_SETUP_WORDS);
  expect(failureWords("executor exited with code 1")).toBe("the program that does the work kept failing");
});
