export const UNTITLED_JOB = "Untitled job";
const MAX_TITLE = 120;

// A title is a stranger's text. A bare hash (hex, with or without 0x, maybe cut short) is no title.
const HASH_TITLE = /^(?:0x)?[0-9a-f]{12,}(?:\.{2,3}|…)?$/i;
// Control, zero-width and bidi characters. Built from a string so a bundler cannot rewrite the escapes.
const HIDDEN = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]", "g");

/** The title to show for a job or task: cleaned, capped, and never a hash. */
export function jobTitle(raw: unknown): string {
  if (typeof raw !== "string") return UNTITLED_JOB;
  const clean = raw.replace(HIDDEN, " ").replace(/\s+/g, " ").trim();
  if (clean === "" || HASH_TITLE.test(clean)) return UNTITLED_JOB;
  const chars = [...clean];
  return chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join("").trimEnd()}…` : clean;
}
