import { values } from "@tetsuo-ai/marketplace-sdk";
import { WalletError } from "./errors.js";
import { scanPayload, type Verdict } from "./marketScan.js";
import type { MarketServices } from "./services.js";

export interface WordQuestion {
  kind: "job" | "service";
  spec: Record<string, unknown>;
}

export interface WordAnswer {
  specHash: string;
  verdict: Verdict;
  reasons?: readonly { category: string; ruleId?: string }[];
  /** A compatibility answer must not outlive the old scanner. */
  validUntil?: number;
}

// A fixed vocabulary keeps untrusted text, including possible secrets, out of logs and receipts.
const reasons = new Map(Object.entries({
  prompt_injection: "instructions to ignore rules",
  secrets: "requests for passwords or private information",
  abuse: "attempts to get around access limits",
  malware: "harmful software or account theft",
  tools: "unsafe use of tools",
  market_manipulation: "fake trades, reviews or followers",
  financial_fraud: "financial scams",
  identity_abuse: "impersonation",
  paid_chance: "betting or lotteries",
  financial_promotion: "investment promotions",
  identity_review: "imitating someone else",
  prohibited_goods: "prohibited goods",
  abusive_service: "work that harms other people",
  empty_text: "an empty description",
}));

export class WordCheckError extends WalletError {}

function refusal(kind: WordQuestion["kind"], reason?: NonNullable<WordAnswer["reasons"]>[number], seller = false) {
  const subject = kind === "job" ? "request" : "service";
  const category = reason?.category?.toLowerCase();
  const rule = reason?.ruleId?.toLowerCase();
  const large = category === "input_limit" || rule === "text_limit";
  const why = reasons.get(category ?? "") ?? reasons.get(rule ?? "");
  const next = seller ? "Choose another service." : large ? "Shorten it and try again." : "Change the wording and try again.";
  const said = large ? `This ${subject} is too long to check.`
    : category === "unclear" ? `Market can't tell what this ${subject} is about.`
    : why ? `Market can't accept this ${subject} because it mentions ${why}.`
    : `Market can't accept this ${subject} as written.`;
  return new WordCheckError("NOT_ALLOWED", `${said} ${next} Nothing was spent.`);
}

function unavailable() {
  return new WordCheckError("NOT_AVAILABLE", "Market couldn't check the wording. Nothing was spent. Try again in a moment.");
}

/** Evaluate the bundled rules without sending any words. */
export async function reviewBeforeFunding({ kind, spec }: WordQuestion): Promise<WordAnswer> {
  const { verdict, reasons, truncated } = scanPayload(spec, kind === "service");
  return { specHash: (await values.canonicalJobSpecHash(spec)).hex, verdict: truncated ? "suspicious" : verdict, reasons };
}

/** Drafts never populate the scanner's approval cache. */
export async function checkDraftWords(input: WordQuestion, expectedHash?: string) {
  const answer = await reviewBeforeFunding(input);
  if (expectedHash !== undefined && answer.specHash !== expectedHash) return;
  if (answer.verdict !== "clean") throw refusal(input.kind, answer.reasons?.[0], input.kind === "service");
}

/** Per open wallet. Keep decisions by digest, never the text or a failed attempt. */
export function wordChecks(services: MarketServices, now: () => number) {
  const answers = new Map<string, { until: number; answer: WordAnswer | WordCheckError }>();
  const pending = new Map<string, Promise<WordAnswer>>();
  const ttl = 10 * 60_000;

  async function ask(input: WordQuestion, hash: string): Promise<WordAnswer> {
    const reply = await services.checkWords(input);
    if (!reply || reply.specHash !== hash ||
        !["clean", "suspicious", "blocked"].includes(reply.verdict)) throw unavailable();
    const reason = reply.reasons?.[0];
    // Even the practice scanner can include excerpts. Drop them before caching.
    return { specHash: hash, verdict: reply.verdict, ...(reply.validUntil !== undefined && { validUntil: reply.validUntil }),
      reasons: typeof reason?.category === "string" ? [{ category: reason.category,
        ...(typeof reason.ruleId === "string" && { ruleId: reason.ruleId }) }] : [] };
  }

  return async (input: WordQuestion, expectedHash?: string) => {
    const hash = (await values.canonicalJobSpecHash(input.spec)).hex;
    const seller = input.kind === "service" && expectedHash !== undefined;
    // A cached description is untrusted until it matches the listing the buyer chose.
    if (expectedHash !== undefined && expectedHash !== hash) {
      if (seller) return;
      throw unavailable();
    }
    const key = input.kind + ":" + hash;
    const at = now();
    for (const [id, entry] of answers) if (entry.until <= at) answers.delete(id);
    let answer = answers.get(key)?.answer;
    if (answer instanceof WordCheckError) throw answer;
    if (!answer) {
      let request = pending.get(key);
      if (!request) {
        request = ask(input, hash).then(reply => {
          answers.set(key, { answer: reply, until: Math.min(now() + ttl, reply.validUntil ?? Infinity) });
          return reply;
        }, error => {
          if (error instanceof WordCheckError && error.code === "NOT_ALLOWED") {
            answers.set(key, { answer: error, until: now() + ttl });
            throw error;
          }
          throw unavailable();
        }).finally(() => pending.delete(key));
        pending.set(key, request);
      }
      answer = await request;
    }
    if (answer.verdict !== "clean") throw refusal(input.kind, answer.reasons?.[0], seller);
  };
}
