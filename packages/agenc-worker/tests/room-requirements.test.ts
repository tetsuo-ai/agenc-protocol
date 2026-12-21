import { it, expect } from "vitest";
import {roomBlocker,missingPullRequest} from "../src/room-requirements.js";
const brief={request:"Open one focused pull request against main at https://github.com/tetsuo-ai/agenc-desktop-source.",acceptance:["Include the PR URL and test results."]};
const repo = "tetsuo-ai/agenc-desktop-source";
const link = "https://github.com/"+repo+"/pull/106";
it("requires all three permissions in the execution room, for this exact repository",()=>{
 const room={internet:true,readRepositories:[repo],publishPullRequests:[repo]};
 expect(roomBlocker(brief)).toMatch(/offline/);
 expect(roomBlocker(brief,{...room,readRepositories:[]})).toMatch(/access/);
 expect(roomBlocker(brief,{...room,publishPullRequests:["tetsuo-ai/other"]})).toMatch(/authorized/);
 expect(roomBlocker(brief,room)).toBeNull();
 expect(roomBlocker({request:"Write a local patch. No PR required.",acceptance:[]})).toBeNull();
 expect(roomBlocker({request:"Fetch https://example.org",acceptance:[]})).toMatch(/internet/);
});
it("requires an actual PR URL for the requested repo, not an inability report",()=>{
 for(const result of ["GitHub was unavailable","I could not open a PR. See "+link,"https://github.com/tetsuo-ai/other/pull/1",link+"abc","https://other.test/?ref="+link,link.replace("pull","issues")])
  expect(missingPullRequest(brief,result)).toBe(true);
 expect(missingPullRequest(brief,"Tests passed. [PR]("+link+")")).toBe(false);
 expect(missingPullRequest({request:"Summarize the attached diff",acceptance:[]},"Done")).toBe(false);
});

it("recognizes passive PR requirements and preserves other clauses after a waiver", () => {
  for (const line of ["A GitHub PR is required.", "A pull request must be submitted.", "PR needed", "Deliverable: a GitHub pull request"]) {
    expect(roomBlocker({ request: "Write a fix.", acceptance: [line] })).toMatch(/publish/);
  }
  expect(roomBlocker({ request: "No PR required, but fetch https://example.org/data.", acceptance: [] })).toMatch(/internet/);
  expect(roomBlocker({ request: "Don’t publish a GitHub PR. Summarize the attached patch.", acceptance: [] })).toBeNull();
});

it("allows a read-only repository review without granting publication", () => {
  const review = { request: "Review the existing pull request at " + link, acceptance: [] };
  expect(roomBlocker(review)).toMatch(/internet/);
  expect(roomBlocker(review, { internet: true, readRepositories: [repo], publishPullRequests: [] })).toBeNull();
  expect(missingPullRequest(review, "Review comments")).toBe(false);
});

it("keeps explicit inability reports from passing with a reference PR", () => {
  for (const report of ["I couldn't access GitHub.", "No pull request could be opened.",
    "I couldn’t publish a PR.", "The PR was not submitted.", "Unable to connect to GitHub.", "GitHub was unavailable."]) {
    expect(missingPullRequest(brief, report + " Example: " + link)).toBe(true);
  }
  expect(missingPullRequest(brief, "I couldn't run all tests. My PR is " + link)).toBe(false);
});
