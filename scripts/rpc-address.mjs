// An RPC address for files and output: scheme and host. A provider's key sits in
// the login, the path or the query, so none of these is written down.

/** `https://host:port` of an address, or a placeholder for one that cannot be read. */
export function rpcOrigin(raw) {
  try {
    const { origin } = new URL(String(raw).trim());
    return origin === "null" ? "<unreadable-rpc-address>" : origin;
  } catch {
    return "<unreadable-rpc-address>";
  }
}

/** Whether an address is nothing but scheme and host, so that it can be shown as it is. */
export function isPlainRpcAddress(raw) {
  try {
    const url = new URL(String(raw).trim());
    return url.username === "" && url.password === "" && url.search === "" && url.hash === "" && /^\/*$/u.test(url.pathname);
  } catch {
    return false;
  }
}

/** A text with every web address in it reduced to scheme and host. Punctuation after one belongs to the text. */
export function withRpcOrigins(text) {
  return String(text).replace(/(?:https?|wss?):\/\/[^\s"'`<>]*[^\s"'`<>.,;:!?)\]}]/giu, (address) => rpcOrigin(address));
}
