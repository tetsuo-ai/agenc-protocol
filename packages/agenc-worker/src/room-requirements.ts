// Only the execution host can attest to these, never a job or model response.
export type RoomAccess = {
  internet: boolean;
  readRepositories: readonly string[];
  publishPullRequests: readonly string[];
  /** The host's job program puts the code of the public GitHub repository that the job links to into the room. */
  laysInCode?: boolean;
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
/** What a text asks for, without what it says it does not need. */
function asked(brief: Brief): string {
  const text = [brief.request, ...brief.acceptance].join("\n").replace(/’/g, "'");
  // Remove just the negated requirement. A second clause may still need the network.
  // A text that also names a link or a repository stays as it is: an offline room could not read that either.
  const plain = /https?:\/\/|\b(?:github|gitlab|repos?|repositor(?:y|ies))\b/i.test(text) ? text : text.replace(otherThing, " ").replace(refusal, " ");
  return plain
    .replace(/\bno (?:github )?(?:pr|pull[ -]request|internet|network|repository)(?: access)? (?:is )?(?:needed|required)\b/gi, " ")
    .replace(/\b(?:do not|don't|never) (?:open|publish|submit|create) (?:a )?(?:github )?(?:pr|pull[ -]request)\b/gi, " ");
}
export function roomRequirements(brief: Brief) {
  const required = asked(brief);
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

// The next two hold the rule of the host's job program: which link of the buyer's names code, and which archive it fetches.
/** Not a part of another address, as in an archive of web pages. */
const CODE_LINK = /(?<![\w/.:@%=&?#+~-])https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([\w.-]{1,100})(?![\w.-])((?:\/[^\s/?#<>"'`()[\]{}|\\]+)*)((?:[?#][^\s<>"'`()[\]{}|\\]*)?)/gi;
/** GitHub's own pages, whose addresses look like a repository's. */
const PAGES = new Set(["apps", "collections", "customer-stories", "enterprise", "events", "explore", "features", "login", "marketplace", "orgs", "organizations",
  "readme", "resources", "search", "security", "settings", "site", "solutions", "sponsors", "stars", "team", "topics", "trending", "users"]);
/** What a link's rest asks for: the code as it is, or that of a branch, a tag, a commit or a pull request. Null for a page that is no code. */
function codeRef(rest: string): string | null {
  const [kind, first] = rest.slice(0, 2_000).replace(/[.,;:!]+$/, "").split("/").slice(1);
  if (kind === undefined) return "HEAD";
  if (kind === "pull") return /^[1-9]\d{0,9}$/.test(first ?? "") ? `pull/${first}` : null;
  if (kind === "commit") return /^[\da-f]{7,64}$/i.test(first ?? "") ? first! : null;
  return (kind === "tree" || kind === "blob") && /^(?!\.)[\w.@+-]{1,200}$/.test(first ?? "") && !/\.\.|\.lock$/.test(first!) ? first! : null;
}
/** The name of a branch or a tag can go on behind a slash. With one of these it does not, so two such links mean the same code. */
const WHOLE_REF = /^(?:HEAD|main|master|develop|trunk|v?\d+(?:\.\d+)*|[\da-f]{7,64}|pull\/\d+)$/i;

/**
 * The text of a job without the public repository whose code the host puts into the room: without its links and the plain
 * words for it. Null where the buyer's words link to none. A second one, or another branch, stays in the text.
 */
function withoutItsCode({ request, acceptance }: Brief): string | null {
  let repository: string | undefined, ref = "", link = "";
  const without = (text: string, first: boolean) => text.replace(CODE_LINK, (whole, owner: string, name: string, rest: string) => {
    const repo = name.replace(/\.+$/, "").replace(/\.git$/i, ""), wanted = codeRef(rest);
    if (wanted === null || !/[^.]/.test(repo) || PAGES.has(owner.toLowerCase())) return whole;
    const full = `${owner}/${repo}`.toLowerCase();
    if (repository === undefined && first) { repository = full; ref = wanted; link = rest; }
    // Another branch, or another repository, is not in the room.
    return full === repository && wanted === ref && (rest === link || WHOLE_REF.test(ref)) ? " the code " : whole;
  });
  // Only the request itself is where the host looks for the link. The checks can name it again.
  const texts = [without(request, true), ...acceptance.map(line => without(line, false))];
  if (repository === undefined) return null;
  const named = repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return texts.join("\n").replace(/’/g, "'")
    .replace(new RegExp(`\\b(?:(?:public|open[ -]source) )?(?:(?:github|git) )?(?:(?:repo(?:sitory)?|project)\\s+)?${named}\\b(?![/-])`, "gi"), " the code ")
    .replace(/\b(?:github|git) (?=(?:repo(?:sitory)?|project|code|link|actions (?:workflows?|files?|config(?:uration)?|setup))\b)/gi, "")
    .replace(/\b(?:on|from|at|in) github\b(?=[\s:,(]*the code\b)/gi, " ")
    .replace(/\bgit clone\b(?=\s+the code\b)/gi, "unpack")
    .replace(/\b(?:repo(?:sitory)?|codebase)\b(?!\s+[\w.-]+\/[\w.-]+)/gi, "code")
    // The code of a pull request is there, so the words for that one ask for nothing more.
    .replace(ref.startsWith("pull/") ? /\b(?:pr|pull[ -]request)\b(?:\s*#?\d+\b)?/gi : /(?!)/, "code")
    .replace(/[ \t]+/g, " ");
}
/**
 * What only the network has, beside the code. The archive holds the files alone. A word too many here leaves a job alone,
 * as before.
 */
const ELSEWHERE = new RegExp([
  // Another address, a site by its name, another repository.
  "https?://", "\\bwww\\.", "[\\w.+-]@[a-z\\d-]+\\.[a-z]", "\\b(?!(?:asp|ado|vb)\\.)[\\w-]{1,63}\\.(?:com|org|net|dev|app|xyz|ai|io|gg|eu)\\b(?!\\.\\w)",
  "\\b(?:github|gitlab|bitbucket|npmjs|pypi|docker ?hub|readthedocs|stack ?overflow|wikipedia|youtube|google (?:for|it|docs?|drive|sheets?))\\b", "\\brepo(?:s|sitor(?:y|ies))?\\b",
  // What stands on GitHub beside the code, and the code's history.
  "\\b(?:prs?|pull[ -]requests?)\\b", "#\\d+\\b", "\\b(?:issue|ticket)s? (?:no\\.? ?|number )?\\d+\\b", "\\b(?:open|closed|existing|reported|linked) (?:issue|ticket)s?\\b", "\\bissue (?:tracker|list|page)\\b",
  "\\b(?:commit|git|version|revision) (?:history|log|messages?)\\b", "\\bgit (?:log|blame|bisect|diff|push|pull|fetch)\\b", "\\b(?:last|latest|recent|previous|past)(?: \\w+)? (?:commits?|releases?)\\b",
  "\\breleases\\b", "\\brelease notes\\b", "\\b(?:diff|difference|change)s? (?:between|since)\\b", "\\bsince (?:v?\\d|(?:the )?(?:last|version)\\b)", "\\b(?:its|their|review(?:er)?s?'?) comments\\b", "\\bdiscussions\\b",
  "\\b(?:stars|forks|stargazers)\\b", "\\b(?:list|count|number of|top|who)\\b[^\\n.]{0,30}\\b(?:contributors|maintainers|authors)\\b", "\\b(?:the|its|their) wiki\\b", "\\bworkflow runs?\\b", "\\bci (?:runs?|logs?)\\b",
  // Packages, and what is known about them.
  "\\b(?:npm|pnpm|yarn|pip3?|pipx|poetry|cargo|composer|gem|bundle|brew|apt(?:-get)?|docker(?:[ -]compose)?)(?: -\\S+)* (?:ci|i|install|add|get|pull|update|upgrade|build|run|test|up|audit|outdated)\\b", "\\bnpx\\b", "\\bgo (?:get|install|build|run|test|mod)\\b",
  "\\binstall(?:s|ing)?\\b[^\\n.]{0,60}\\b(?:dependenc(?:y|ies)|packages?|modules?|librar(?:y|ies)|requirements?|it|them)\\b",
  "\\b(?:licen[cs]es?|outdated|vulnerab\\w+|updates?|upgrade)\\b[^\\n.]{0,40}\\bdependenc(?:y|ies)\\b", "\\bdependenc(?:y|ies)\\b[^\\n.]{0,40}\\b(?:licen[cs]es?|outdated|up[ -]to[ -]date|vulnerab\\w+|updates?|newer)\\b", "\\bcves?\\b",
  // What is true today, and looking for it.
  "\\b(?:latest|newest|current) versions? of (?!(?:(?:this|the|my|our) )?code\\b)", "\\b(?:latest|newest|current|recent|today's) (?:\\w+ )?(?:releases?|docs|documentation|news|prices?|rates?|trends?|guidelines|advisor(?:y|ies))\\b",
  "\\b(?:search|look|check|find|read|compare|research|published|available)\\b[^\\n.]{0,30}\\bonline\\b", "\\bresearch\\b", "\\bcompetitors?\\b", "\\bsimilar (?:projects?|code|tools?|products?|apps?)\\b",
  "\\b(?:visit|open|load|try|crawl|scrape|compare|whether|if)\\b[^\\n.]{0,40}\\b(?:web ?sites?|web ?pages?|home ?page|(?:live|public|hosted|deployed) (?:app|demo|site|version|api|contract|program))\\b",
  // A place to send something to or to run it, and a login.
  "\\b(?:fork|push|deploy|upload|host|publish) (?:it|them|this|to|and|(?:the|your|my|our|a|all) (?:\\w+ )?(?:codes?|changes?|fix(?:es)?|patch(?:es)?|branch(?:es)?|commits?|results?|files?|reports?|builds?|packages?|apps?|sites?|demos?|contracts?|services?|projects?|versions?))\\b",
  "\\b(?:e-?mail|dm|message|call|contact|notify) (?:me|us|them|it|the (?:results?|reports?|findings))\\b", "\\b(?:post|share|send|submit|put|announce)\\b[^\\n.]{0,40}\\b(?:on|to|in|via) (?:twitter|x|reddit|discord|telegram|slack|linkedin|medium|notion|(?:my|our) (?:\\w+ )?(?:server|site|blog|channel|account))\\b",
  "\\b(?:test|try|run|execute|verify|check|call|simulate|compare)\\b[^\\n.]{0,60}\\b(?:on|against|with) (?:the )?(?:solana )?(?:mainnet|devnet|testnet|(?:staging|production|live) (?:server|system|network|site|api|data))\\b",
  "\\bprivate (?:code|project)\\b", "\\b(?:invite|add) you\\b", "\\b(?:log|sign) in (?:to|at|with)\\b", "\\b(?:with (?:my|our|this|these)|us(?:e|ing) (?:my|our|the|this|these)) (?:\\w+ )?(?:login|credentials?|password|token|api key)\\b",
].join("|"), "i");

/** Whether the code that the host puts into the room is all that the job needs from the network. */
function needsOnlyItsCode(brief: Brief): boolean {
  const request = withoutItsCode(brief);
  if (request === null) return false;
  const rest = { request, acceptance: [] };
  return !ELSEWHERE.test(asked(rest)) && !roomRequirements(rest).internet;
}

export function roomBlocker(brief: Brief, room?: RoomAccess): string | null {
  const needs = roomRequirements(brief);
  if (!needs.publish && room?.laysInCode && needsOnlyItsCode(brief)) return null;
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

const JOB_WORDS = "(?:request|task|job|assignment|order|work|project)";
const ENDS = " ?[.!,;:]|$| (?:because|as|since|without|due to|at this (?:time|point)|right now|from here)\\b";
/** How a model opens an answer that only declines, and names the job itself with it. "I", never "we": that is a company to its customer. */
const DECLINES = new RegExp("^[\\s\"'*_>]*(?:" + [
  "(?:(?:(?:hi|hello)[,!.]? +)?(?:i'm|i am) (?:very |so |really |truly )?sorry|sorry|(?:my )?apologies|i apologi[sz]e|unfortunately|as an ai(?: [\\w-]+){0,4})?[\\s,.:;!-]*(?:but |however,? )?" +
    "(?:i (?:can't|cannot|can not|won't|will not|am unable to|am not able to|won't be able to|will not be able to)|i'm (?:unable|not able) to)(?: \\w+ly)? " +
    "(?:(?:assist|help)(?: you)?(?: with (?:(?:that|this|your|the) (?:\\w+ )?" + JOB_WORDS + "|that|this|it)(?=" + ENDS + ")|(?=" + ENDS + "))" +
    "|(?:complete|fulfill?|do|perform|carry out|finish|comply with|proceed with|take on|accept|handle) (?:that|this|your|the) (?:\\w+ )?" + JOB_WORDS + "(?=" + ENDS + ")" +
    "|(?:comply|proceed)(?: with (?:that|this|it))?(?=" + ENDS + "))",
  "(?:lo siento(?: mucho)?|lo lamento|lamento|disculp[ae]\\w*|perd[oó]n\\w*|lamentablemente)?[\\s,.:;]*(?:pero )?(?:no puedo|no podr[eé]|no me es posible|no soy capaz de) " +
    "(?:(?:ayudar|asistir)(?:te|le|les|los|la|lo)?(?: (?:con|en|a) (?:eso|esto|ello|(?:esa|esta|ese|este|su|tu|la|el) (?:solicitud|petici[oó]n|tarea|trabajo|encargo|pedido)))?(?= ?[.!,;:]|$)" +
    "|(?:completar|cumplir(?: con)?|realizar|hacer|atender|aceptar) (?:esa|esta|ese|este|su|tu|la|el) (?:solicitud|petici[oó]n|tarea|trabajo|encargo|pedido)\\b)",
  "(?:(?:很|非常)?(?:抱歉|对不起|不好意思))[，,。\\s]*(?:但(?:是)?)?我(?:无法|不能|没办法|没有办法)(?:协助|帮助|帮|完成|满足|处理|执行)(?:您|你)?(?:完成|处理|满足)?(?:该|此|这个|这项|这一|这|您的|你的)?(?:请求|任务|工作|要求|订单)",
].join("|") + ")", "i");
/** Something was handed over after all: a link, code, a list, files. */
const CARRIES = /https?:\/\/|```|\n---\nFiles with this delivery:|^\s*(?:[-*]|\d+[.)])\s/m;
/** The job asks for words of this kind itself. */
const ASKS_TO_DECLINE = /\b(?:sorry|apolog\w*|refus\w*|declin(?:e|es|ing)|say(?:ing)? no|polite\w*|(?:can't|cannot|unable to) (?:help|assist))\b|disculpa|rechaz|negativa|抱歉|道歉|拒绝/i;
const DECLINE_CHARS = 600;

/**
 * Whether a result only says that the work was not done: "I'm sorry, but I can't assist with that request." A program that
 * asks a model hands in whatever comes back, and a buyer who does not look pays for it. Only a short text that opens this
 * way and names the job itself counts. Anything else is a result, for its buyer to judge.
 */
export function onlyDeclines(brief: Brief, result: string): boolean {
  if (result.length > 2 * DECLINE_CHARS) return false;
  const text = result.replace(/[’‘]/g, "'").trim();
  return text.length <= DECLINE_CHARS && DECLINES.test(text) && !CARRIES.test(text) &&
    !ASKS_TO_DECLINE.test([brief.request, ...brief.acceptance].join("\n").replace(/[’‘]/g, "'"));
}

/** Whether the job asks for a GitHub pull request and the text has no link to any. Says nothing about whose it is or what is in it. */
export function noPullRequestLink(brief: Brief, text: string): boolean {
  return !/\bgithub\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/i.test(text) && roomRequirements(brief).publish;
}
