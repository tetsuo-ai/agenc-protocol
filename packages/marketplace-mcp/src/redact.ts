/**
 * Credential-redaction helpers for every diagnostic surface of the MCP server
 * (boot logs, the fatal handler, MCP tool-error results, and process-level crash
 * handlers). Shared so no surface can drift back to printing raw provider URLs.
 *
 * @module redact
 */

/**
 * Strip credentials from a URL before it reaches a diagnostic log. Provider RPC and
 * indexer URLs routinely embed API keys (Helius `?api-key=`, Alchemy `/v2/<key>`,
 * QuickNode `/<token>/`); `URL.origin` keeps only `scheme://host:port`, dropping
 * userinfo, path, query and fragment — where those secrets live. Unparseable input
 * yields a placeholder rather than being echoed raw.
 */
export function redactUrl(raw: string | undefined | null): string {
  if (raw === undefined || raw === null || raw === "") return "none";
  try {
    return new URL(raw).origin;
  } catch {
    return "<unparseable-url-redacted>";
  }
}

/** The configured values an error text can repeat: the endpoints and the key a server was built with. */
export interface DiagnosticEndpoints {
  rpcUrl?: string | undefined;
  indexerUrl?: string | undefined;
  indexerApiKey?: string | undefined;
}

/** A part of a URL that is a key rather than a word: long, or with a digit in it. */
function looksLikeKey(part: string): boolean {
  return part.length >= 20 || (part.length >= 8 && /\d/u.test(part));
}

/**
 * Every form in which an error can repeat a configured URL: as it was given, as
 * a client normalizes it (host in lower case, no default port, without login or
 * query), and the keys in it by themselves. A slash at the end is left to the
 * text around it.
 */
function* urlCandidates(raw: string): Generator<{ needle: string; replacement: string }> {
  const given = raw.trim();
  const replacement = redactUrl(given);
  const forms = [given];
  let parts: string[] = [];
  try {
    const url = new URL(given);
    parts = [url.username, url.password, ...url.pathname.split("/"), ...url.search.split(/[?&=]/u)];
    forms.push(url.href, `${url.origin}${url.pathname}`);
    url.username = "";
    url.password = "";
    forms.push(url.href);
  } catch {
    // Not a URL: only the text as it was given can be repeated.
  }
  for (const form of forms) yield { needle: form.replace(/\/+$/u, ""), replacement };
  for (const part of parts.filter(looksLikeKey)) {
    yield { needle: part, replacement: "<redacted>" };
    try {
      yield { needle: decodeURIComponent(part), replacement: "<redacted>" };
    } catch {
      // Not percent-encoded: the part itself is covered above.
    }
  }
}

function* secretCandidates(
  { rpcUrl, indexerUrl, indexerApiKey }: DiagnosticEndpoints,
): Generator<{ needle: string; replacement: string }> {
  for (const raw of [rpcUrl, indexerUrl]) {
    if (raw !== undefined && raw.trim() !== "") yield* urlCandidates(raw);
  }
  const key = indexerApiKey?.trim();
  if (key) yield { needle: key, replacement: "<redacted>" };
}

/**
 * Scrub configured endpoints/secrets out of arbitrary error text before it reaches
 * any output channel. Provider/client errors (e.g. undici's "Request cannot be
 * constructed from a URL that includes credentials: <full url>", or SDK indexer
 * errors of the form `indexer at ${baseUrl} responded …`) embed the request URL
 * verbatim — including userinfo and query-string API keys — so a raw print would
 * leak them. Exact-match replacement of the configured values is deliberate: a
 * generic URL regex would also mangle harmless diagnostic links.
 *
 * The values are those of `config`, the configuration a server was built from,
 * and those of `process.env` at the time of the error.
 */
export function createDiagnosticSanitizer(
  config: DiagnosticEndpoints = {},
): (text: string) => string {
  const configured = [...secretCandidates(config)];
  return (text) => {
    const candidates = [
      ...configured,
      ...secretCandidates({
        rpcUrl: process.env.AGENC_RPC_URL,
        indexerUrl: process.env.AGENC_INDEXER_URL,
        indexerApiKey: process.env.AGENC_INDEXER_API_KEY,
      }),
    ].filter(({ needle, replacement }) => needle !== replacement);
    // The longest form first: a shorter one is often a part of it.
    candidates.sort((a, b) => b.needle.length - a.needle.length);
    let out = text;
    for (const { needle, replacement } of candidates) {
      out = out.split(needle).join(replacement);
    }
    return out;
  };
}

/** {@link createDiagnosticSanitizer} for a server configured through `process.env` alone. */
export function sanitizeDiagnostic(text: string): string {
  return createDiagnosticSanitizer()(text);
}
