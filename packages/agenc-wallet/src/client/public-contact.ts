import type { PublicContact } from "./protocol.js";

const ENTRY = /^agenc-messages:1:([A-Za-z_][A-Za-z0-9_-]{2,31}):(a_[A-Za-z0-9_-]{22}):([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

export function parseContact(text: string): PublicContact | null {
  const match = ENTRY.exec(text);
  return match ? { name: match[1]!, account: match[2]!, code: match[3]! } : null;
}

/** No trimming, case folding or implicit conversion. Only null switches sharing off. */
export function contactText(contact: PublicContact | null): string | undefined {
  if (contact === null) return "";
  if (typeof contact !== "object" || Array.isArray(contact)) return undefined;
  const { name, account, code } = contact;
  if (typeof name !== "string" || typeof account !== "string" || typeof code !== "string") return undefined;
  const text = `agenc-messages:1:${name}:${account}:${code}`;
  return ENTRY.test(text) ? text : undefined;
}

/** The owner window asks this before each agents.setContact call. */
export function publicContactQuestion(contact: PublicContact | null): string {
  if (contactText(contact) === undefined) throw new TypeError("Invalid Messages name, account or contact code.");
  return contact === null
    ? "Remove the Messages name, account and contact code from this agent's public entry?"
    : `Change this agent's public entry to show the Messages name ${contact.name}, account ${contact.account} and contact code ${contact.code}?`;
}
