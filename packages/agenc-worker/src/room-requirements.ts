// Only the execution host can attest to these, never a job or model response.
export type RoomAccess = {
  internet: boolean;
  readRepositories: readonly string[];
  publishPullRequests: readonly string[];
};
type Brief = { request: string; acceptance: readonly string[] };
// "PR" is public relations too, and a text can be about a pull request that is there already. Only these known cases are
// taken out. Any other word next to it still means a request: a job left alone costs less than one that cannot be delivered.
const otherThing = new RegExp("\\b(?:pr|pull[ -]request)[ -](?:plan|strateg(?:y|ie)|pitch(?:e)?|campaign|agenc(?:y|ie)|firm|kit|text|headline|idea|contact|" +
  "title|description|template|comment|review|checklist|summar(?:y|ie)|guideline|angle|blurb|release|stor(?:y|ie)|stunt|outreach|coverage)s?\\b(?!-)" +
  "|\\bpr as (?:plain )?text\\b" +
  "|\\b(?:reviews?|summar(?:y|ies)|lists?) of (?:(?:a|the|this|that|our) )?(?:pr|pull[ -]request)\\b(?! (?:you|at|in|on|from|#|\\d))|\\bsan juan, pr\\b", "gi");
// A refusal is clear where its clause ends: "Do not send a PR, send the diff", not "Do not send a PR without tests".
const refusal = new RegExp("(?:\\b(?:(?:do not|don't|never|no need to)(?: (?:need|have) to)?|(?<!\\b(?:no|not|don't|never|nothing)\\b[^\\n.]{0,80})without) " +
  "(?:open|publish|submitt?|creat|mak|send|brows|search|access)(?:e|ing)?(?: or \\w+)?|\\bno need for|\\bnot) (?:a |the )?(?:pr|pull[ -]request|web|internet)" +
  "(?=\\s*(?:[.,;:!?)]|$))", "gim");
export function roomRequirements(brief: Brief) {
  const text = [brief.request, ...brief.acceptance].join("\n").replace(/’/g, "'");
  // Remove just the negated requirement. A second clause may still need the network.
  // A text that also names a link or a repository stays as it is: an offline room could not read that either.
  const plain = /https?:\/\/|\b(?:github|gitlab|repos?|repositor(?:y|ies))\b/i.test(text) ? text : text.replace(otherThing, " ").replace(refusal, " ");
  const required = plain
    .replace(/\bno (?:github )?(?:pr|pull[ -]request|internet|network|repository)(?: access)? (?:is )?(?:needed|required)\b/gi, " ")
    .replace(/\b(?:do not|don't|never) (?:open|publish|submit|create) (?:a )?(?:github )?(?:pr|pull[ -]request)\b/gi, " ");
  const publish = /\b(?:open|raise|file|publish|submit|create|make|send|provide|deliver|return|link to|include)\b[^\n.]{0,75}\b(?:pr|pull[ -]request)\b/i.test(required)
    || /\b(?:pr|pull[ -]request)\s+(?:url|link|against|(?:is |will be )?(?:required|needed)|must be (?:opened|published|submitted|created|filed))\b/i.test(required)
    || /\b(?:public|focused) pull request\b/i.test(required)
    || /^(?:(?:output|deliverable)\s*:\s*)?(?:a )?(?:github )?(?:pr|pull[ -]request)\s*[.!]?$/im.test(required);
  const repository = /\bgithub\.com[/:]([a-z0-9_.-]+\/[a-z0-9_.-]+)/i.exec(required)?.[1]?.replace(/(?:\.git)?\.$|\.git$/i, "").toLowerCase()
    ?? /\b(?:repo(?:sitory)?|github)\s+([a-z0-9_.-]+\/[a-z0-9_.-]+)/i.exec(required)?.[1]?.toLowerCase();
  const read = publish || /\b(?:clone|fork|check out|fetch|inspect|access|review|read|visit|browse|download)\b[^\n]{0,60}\b(?:repository|repo|github\.com)\b|\b(?:repository|repo|github) access\b/i.test(required);
  const internet = read || /\b(?:browse|search) (?:the )?(?:web|internet)|\b(?:live|current|latest) (?:web|price|weather|news|exchange rate)|\b(?:internet|network|web) access (?:is )?required|\b(?:fetch|download|visit|browse|read|scrape)\b[^\n]{0,60}https?:\/\//i.test(required);
  return { internet, read, publish, repository };
}

/** A room of the host that is shut off from every network. */
export const OFFLINE_ROOM: RoomAccess = Object.freeze({ internet: false, readRepositories: [], publishPullRequests: [] });

export function roomBlocker(brief: Brief, room?: RoomAccess): string | null {
  const needs = roomRequirements(brief);
  if (needs.internet && !room?.internet) return needs.publish
    ? "The room is offline and cannot publish a GitHub pull request."
    : "This job requires internet access. The room is offline.";
  const permitted = (repos?: readonly string[]) => !!needs.repository && repos?.some(r => r.toLowerCase() === needs.repository);
  if (needs.read && !permitted(room?.readRepositories)) return "The room has no verified access to the requested repository.";
  if (needs.publish && !permitted(room?.publishPullRequests)) return "The room is not authorized to publish a pull request for this repository.";
  return null;
}

// A link is necessary, never proof of acceptance or ownership. The buyer still reviews the actual diff.
export function missingPullRequest(brief: Brief, result: string): boolean {
  const { publish, repository } = roomRequirements(brief);
  if (!publish) return false;
  // An example link or someone else's PR cannot override an explicit failure.
  const report = result.replace(/’/g, "'");
  if (/\b(?:cannot|can't|could not|couldn't|unable to|failed to|did not|didn't)\s+(?:open|create|submit|publish|push|file|access|reach|connect to)\b[^\n.]{0,65}\b(?:pull[ -]request|pr|github)\b/i.test(report)
      || /\bgithub (?:access )?(?:is |was )?(?:unavailable|blocked|disabled|denied)\b/i.test(report)
      || /\bno (?:github )?(?:pr|pull[ -]request) (?:(?:was|could be|has been) )?(?:opened|created|submitted|published|filed)\b/i.test(report)
      || /\b(?:pr|pull[ -]request) (?:was not|wasn't|could not be|couldn't be) (?:opened|created|submitted|published|filed)\b/i.test(report)) return true;
  for (const match of result.matchAll(/(?:^|[\s(<"'\x60\[])https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/[1-9]\d*(?=$|[\s)>\],;'"#?\x60]|[.](?:\s|$))/gi)) {
    if (!repository || match[1]!.toLowerCase() === repository) return false;
  }
  return true;
}
