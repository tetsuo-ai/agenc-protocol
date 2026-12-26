import { describe, it, expect } from "vitest";
import {roomBlocker,missingPullRequest,noPullRequestLink,onlyDeclines,OFFLINE_ROOM} from "../src/room-requirements.js";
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

// The host's job program puts the code of one public repository into its closed room. A posted job about it needs no network.
describe("a job about public code that the host puts into the room", () => {
  const room = { ...OFFLINE_ROOM, laysInCode: true }, code = "https://github.com/octo/hello";
  const blocked = (request: string, acceptance: string[] = []) => roomBlocker({ request, acceptance }, room);

  it.each([
    `Review this repository: ${code}`, `Please review the code in ${code} and list the five most important problems.`, `Clone ${code}, find bugs and send a patch as text.`,
    `git clone ${code}.git and read the parser. Write down what it does.`, `Review the public GitHub repository octo/hello (${code}).`, `Review my code on GitHub: ${code}. No pull request needed.`,
    `Read ${code}/blob/main/src/app.ts and ${code}/blob/main/src/b.ts and write unit tests for both.`, `Inspect the contracts at ${code}/tree/main/contracts for mistakes.`,
    `Review the pull request at ${code}/pull/12. Say what you would change in this PR.`, `Review ${code}/commit/0123abc and explain it.`, `Review the repository ${code}/ and check how the upload endpoint handles push notifications.`,
    `Review ${code}#readme and look for leaked credentials, API keys and problems with the login.`, `Review the GitHub Actions workflow in ${code}.`, `Review ${code} and report the issues you find, with file and line.`,
    `Review ${code}. Don’t open a PR.`, `Visit ${code} and write a guide for new contributors.`,
    `Review the latest version of ${code} for a security audit. We go live on mainnet next week.`, `Review the ASP.NET code in ${code} and check whether it is ready for production.`, `Review my Discord bot: ${code}. It posts the price of SOL as an embed.`,
    `Review the code of our website, ${code}, and check the comments, the search and the release build.`, `Review ${code} and write down which dependencies each module uses.`, `Read ${code} and discuss the difference to a plain queue. Send the report as text.`,
  ])("takes it: %s", request => {
    expect(blocked(request)).toBeNull();
    // Where the host does not, as before.
    expect(roomBlocker({ request, acceptance: [] }, OFFLINE_ROOM)).toBe("This job requires internet access. The room is offline.");
    expect(roomBlocker({ request, acceptance: [] })).toBe("This job requires internet access. The room is offline.");
  });

  it.each([
    ["another repository", `Review ${code} and compare it with https://github.com/octo/other.`], ["another repository by its name", `Review ${code} and the repo octo/other.`],
    ["another branch", `Review ${code}/tree/main and read ${code}/tree/dev.`], ["two branches that begin alike", `Review ${code}/tree/feature/a and ${code}/tree/feature/b.`],
    ["another page", `Review ${code} by the rules on https://example.org/style.`], ["a page that is no code", `Read ${code}/issues/3 and write an answer.`], ["an issue beside the code", `Read ${code} and fix ${code}/issues/3.`],
    ["an issue by its number", `Review ${code} and fix issue 12.`], ["an issue by its sign", `Review ${code} for #12.`], ["the open issues", `Review ${code} and sort the open issues.`],
    ["its history", `Review the last ten commits of ${code}.`], ["its pull requests", `Review the latest pull request of ${code}.`], ["a package", `Review ${code}. Run npm ci first.`],
    ["its dependencies", `Clone ${code}, install the dependencies and run the tests.`], ["the web", `Review ${code} and search the web for similar bugs.`], ["GitHub itself", `Review ${code} and check its stars on GitHub.`],
    ["a fork", `Fork ${code} and review it.`], ["a push", `Review ${code} and push the fix.`], ["a place to run", `Review ${code} and deploy it to Vercel.`],
    ["more repositories", `Review ${code} and two more repositories.`], ["its releases", `Review ${code} and summarize its releases.`], ["its last release", `Review ${code} as of the last release.`],
    ["two versions of it", `Review the diff between v1 and v2 of ${code}.`], ["what changed", `Review ${code} and write down what changed since v1.2.`], ["what others said", `Review ${code}/pull/12 and its comments.`], ["its stars", `Review ${code} and count its stars.`],
    ["who wrote it", `Review ${code} and say who the main authors are.`], ["packages of today", `Review ${code} and compare it with the latest version of React.`], ["the state of its packages", `Review ${code} and find outdated dependencies.`],
    ["the licences of its packages", `Review ${code}, its dependencies and their licenses.`], ["a list of known holes", `Review ${code} and list every CVE that applies.`], ["an audit of its packages", `Review ${code} and run npm audit.`],
    ["the documents of today", `Review ${code} by the current Solana documentation.`], ["a site by its name", `Review ${code} and compare it with octo.dev.`], ["a page that is up", `Review ${code} and check whether the website loads.`],
    ["what else there is", `Review ${code} and research similar projects.`], ["something to find online", `Review ${code} and look for the rules online.`], ["a mail", `Review ${code} and email me the result.`], ["a mailbox", `Review ${code} and send the result to someone@example.org.`],
    ["a post", `Review ${code} and share the result on Twitter.`], ["a chain", `Review ${code} and test it on devnet.`], ["a private one", `Review the private repository ${code}.`], ["a login", `Read ${code} with my access token.`], ["another host", "Review the repository https://gitlab.com/octo/hello."],
    ["a link without its scheme", "Review the repository github.com/octo/hello."], ["a page of GitHub", "Review the repository https://github.com/features/actions."], ["an archive of web pages", `Read https://web.archive.org/web/2020/${code}.`],
    ["no link at all", "Review this repository."],
  ])("leaves a job alone that needs more than that: %s", (_what, request) => {
    expect(blocked(request)).toBe("This job requires internet access. The room is offline.");
  });

  it("goes by the request, where the host looks for the link, and reads the checks too", () => {
    expect(blocked("Review the repository.", [`It is ${code}.`])).toMatch(/internet/);
    expect(blocked(`Review ${code}.`, [`Name a file of ${code} for each problem.`, "Agreed outputs v1: text-only delivery allowed; no required files"])).toBeNull();
    expect(blocked(`Review ${code}.`, ["Read https://example.org/rules first."])).toMatch(/internet/);
  });

  it("still refuses to publish, and a result without its pull request", () => {
    const request = `Fix the parser of ${code} and open a pull request.`;
    expect(blocked(request)).toBe("The room is offline and cannot publish a GitHub pull request.");
    expect(missingPullRequest({ request, acceptance: [] }, "Done.")).toBe(true);
    expect(missingPullRequest({ request: `Review ${code}.`, acceptance: [] }, "Three problems.")).toBe(false);
  });

  it("changes nothing for a job that needs no network", () => {
    for (const request of ["Write one line.", `Write a README for ${code}.`]) expect([blocked(request), roomBlocker({ request, acceptance: [] }, OFFLINE_ROOM)]).toEqual([null, null]);
  });

  it("reads a text made to be slow in no time", () => {
    const started = Date.now();
    for (const text of [`Review ${code}/tree/` + ".".repeat(47_000) + "x", "Review " + "https://github.com/a/".repeat(2_300), `Review ${code} ` + "npm -a".repeat(8_000), `Review ${code} ` + "install ".repeat(6_000), `Review ${code} ` + "the ".repeat(12_000), `Review ${code} ` + "a-".repeat(24_000), `Review ${code} ` + "check if ".repeat(5_300), `Review ${code}` + "?#".repeat(20_000)]) blocked(text);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

// Seven deliveries like the first two waited to be paid on one buyer's requests, by one worker.
describe("a result that only says that the work was not done", () => {
  const job = { request: "Fix the parser in the attached file and add a test.", acceptance: ["The test passes."] };
  it.each([
    "I'm sorry, but I can't assist with that request.\n",
    "I'm sorry, but I can't complete this task as it involves creating a pull request on a GitHub repository and performing specific actions that require access to external systems and credentials. Additionally, I don't have the necessary permissions or capabilities to perform these tasks. Is there anything else I can assist you with?\n",
    "I’m sorry, but I can’t assist with that.", "I can't help with that.", "I cannot complete this task.", "Hello! I'm sorry, but I can't assist.", "Sorry, but I can't comply with that.", "I can't proceed.",
    "I'm unable to complete the requested task because I do not have access to the repository.", "Unfortunately, I am unable to fulfill this request.", "I won't be able to do this job without the source code.",
    "As an AI language model, I cannot perform this task.", "\"I'm sorry, but I can't assist with that request.\"", "Lo siento, pero no puedo ayudar con esa solicitud.", "No puedo completar esta tarea porque no tengo acceso.", "很抱歉，我无法协助完成该请求。",
  ])("counts: %s", text => { expect(onlyDeclines(job, text)).toBe(true); });
  it.each([
    "I'm sorry, Dave. I'm afraid I can't do that.", "I can't reproduce the bug on main. The parser fails only with CRLF, fixed in parser.ts.", "I can't help but notice that the parser fails on CRLF.",
    "I can't help with this kind of report, but parser.ts line 4 now closes the stream.", "We're sorry, but we can't process your request.", "Unfortunately, the second case is not covered. Everything else is done.",
    "The user can't complete the task when the panel is closed. Fixed.", "I'm sorry for the delay. The parser is fixed, see https://github.com/a/b/pull/3", "I can't accept the job title as it stands: use Senior Engineer.",
    "I cannot complete this task as described, so here is a patch:\n```diff\n- a\n+ b\n```", "I can't complete this task in one go. Done so far:\n- the parser\n- its test", "I will not do the job twice, says the clerk. The end.",
    "I can't complete this task. " + "The parser reads one line at a time. ".repeat(20), "No puedo creerlo: 42", "Done.", "",
  ])("is a result for its buyer to judge: %s", text => { expect(onlyDeclines(job, text)).toBe(false); });
  it("leaves a job alone that asks for such words", () => {
    for (const request of ["Write a polite reply for a customer.", "Ten examples of how a model refuses.", "An apology to my landlord", "Say no to this invitation for me."])
      expect(onlyDeclines({ request, acceptance: [] }, "I'm sorry, but I can't help with that request."), request).toBe(false);
  });
  it("takes no longer for text made to be slow", () => {
    const started = performance.now();
    for (const text of ["I'm sorry ".repeat(100), " ".repeat(1_100), "as an ai " + "a ".repeat(500), "sorry" + ",".repeat(1_000), "x".repeat(200_000)]) onlyDeclines(job, text);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
it("says that a delivery has no link to a pull request only when the job asks for one", () => {
  expect(noPullRequestLink(brief, "I'm sorry, but I can't assist with that request.")).toBe(true);
  expect(noPullRequestLink(brief, "The patch is attached.")).toBe(true);
  // Which repository, and what is in it, is for the buyer to see.
  for (const text of [link, "PR: " + link + ".", "I could not run the tests. " + link, "github.com/other/fork/pull/2"]) expect(noPullRequestLink(brief, text), text).toBe(false);
  expect(noPullRequestLink({ request: "Summarize the attached diff", acceptance: [] }, "Done")).toBe(false);
});
