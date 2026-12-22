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

// "PR" is public relations too, and many texts are only about pull requests.
it.each([
  "Create a PR plan for our product launch.", "Write a press release. We will send it to PR contacts.", "Deliver the PR text in English and German.",
  "Provide three PR headlines for a charity run.", "Create release notes from the pull request titles below.", "Create a pull request template for our team.",
  "Make a summary of the pull request below.", "Provide a review of the pull request below.", "Make a checklist for pull request reviews.",
  "Create a list of ten beaches near San Juan, PR.",
  "Provide three PR angles for the launch of our bakery.", "Send a PR blurb of 50 words.", "Deliver the PR as text in two languages.",
  "Write a PR story about our shop and send it.",
  "Write the patch as text. You don't need to open a pull request.", "No need to open a PR. Send the diff as text.",
  "Return the diff. A pull request is not needed.", "Send the patch without opening a pull request.", "Please do not open or submit a PR.",
  "There is no need for a pull request, send the diff.", "Provide the changed file, not a pull request.",
])("takes and delivers a job that needs no pull request: %s", request => {
  expect(roomBlocker({ request, acceptance: [] })).toBeNull();
  expect(missingPullRequest({ request, acceptance: [] }, "The finished text.")).toBe(false);
});

it.each([
  "Open a PR.", "Submit your changes as a pull request.", "Create a pull request with the fix and link it here.", "Deliver the fix as a PR to https://github.com/a/b",
  "Fix issue #12 and send a PR.", "Raise a PR against develop.", "Provide a link to the PR.", "Return the pull request URL.", "Provide the URL of your merged pull request.",
  "Publish the patch as a public pull request.", "Open a small, well tested and documented PR for the parser.", "Make a PR that adds dark mode.",
  "Please open PR for issue 14.", "Output: PR", "Submit PR link", "Create a PR (draft is fine) with the change.", "Submit one PR per issue.",
  "Send us a PR when the tests pass.", "Provide the PR number and a short summary.", "Submit your solution by opening a PR on the repo.",
  "Make the changes requested on the pull request at https://github.com/a/b/pull/5.", "Do not change the API. Open a pull request against main.",
  // Any other word after it still means the pull request itself.
  "Raise a pull request correcting the typo.", "Create a pull request showing the balance.", "Open a PR showing exact times for recent Market activity.",
  "Submit a PR resolving issue 5.", "Open a pull request making the header sticky.", "Open one PR covering both bugs.",
  "Deliver a pull request rewriting the README.", "Create a pull request through GitHub.", "Open a pull request under tetsuo-ai/agenc-desktop.",
  "Open a pull request without changing the lock file.", "Submit a pull request of the finished translation.", "Raise a PR where the tests pass.",
  "Open a PR within 24 hours.", "Create a PR linking to the issue.", "Open a PR called 'Fix parser'.", "Open a PR because we need review.", "Open a PR I can merge.",
  "Open pr", "Send PR", "Fix the parser in this repository, then open pr", "Fix the bug on the branch and send PR",
  // Close to a known other thing or a refusal, and still a request.
  "Open a PR titled 'Fix parser'.", "Open a PR summarizing the changes.", "Do not send a PR without tests.", "Do not publish changes without opening a pull request.",
  "Provide a summary of the pull request you open.", "Provide a review of the pull request in example/project.",
  "Make a summary of the pull request at https://github.com/a/b/pull/7.", "Create a pull request template in our repository.",
])("still asks for the pull request itself: %s", request => {
  expect(roomBlocker({ request, acceptance: [] })).toMatch(/publish/);
  expect(missingPullRequest({ request, acceptance: [] }, "The finished text.")).toBe(true);
});

it("reads an offline job that says so as offline", () => {
  for (const request of ["Do not browse the web. Use only the text below.", "Don't search the internet, use the notes."])
    expect(roomBlocker({ request, acceptance: [] })).toBeNull();
  for (const request of ["Search the web for three bakeries.", "Do not open a PR, but fetch https://example.org/data.", "Clone the repository and list its files."])
    expect(roomBlocker({ request, acceptance: [] })).toMatch(/internet/);
});
