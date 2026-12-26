import { BUYER_FILES_MISSING, ROOM_NOT_READY, MISSING_PULL_REQUEST, ORDER_INPUT_MISSING, SELLER_SETUP_FAILURE, WORK_DECLINED } from "@tetsuo-ai/agenc-worker";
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

it("says that the model declined the work", () => {
  for (const end of ["; the claim was given back and the deposit came back", "; it is past the claim's first hour, so it was not given back", ""])
    expect(failureWords(WORK_DECLINED + end)).toBe("the AI model declined the work");
});

it("says what a claim was given back for: the buyer's private files, or the job room", () => {
  const back = ", so the claim was given back within its first hour and the deposit came back";
  expect(failureWords(BUYER_FILES_MISSING + back)).toBe("the buyer did not send the private files it needs");
  expect(failureWords(ROOM_NOT_READY + back)).toBe("its job room was not ready");
  expect(failureWords(ORDER_INPUT_MISSING + "; the claim was given back and the deposit came back")).toBe("something that the order names could not be read");
});
