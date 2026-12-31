import { expect } from "vitest";

// Delay only the wire. The VM runs the signed bytes, including preflight.
// Status visibility is independent of the HTTP reply.
export function networkClock() {
  let start = 0, last = 0;
  const sent = new Map<string, number>();
  const confirmed = new Set<string>();
  const calls: { method: string; at: number }[] = [];
  return {
    confirmed,
    async request(method: string) {
      last = Date.now();
      if (!start) return;
      calls.push({ method, at: Date.now() - start });
      await new Promise(resolve => setTimeout(resolve, method === "attest" ? 450 : 150));
    },
    reply(method: string, keys: unknown, result: unknown) {
      if (!start) return;
      if (method === "sendTransaction") sent.set(String(result), Date.now() - 150);
      if (method === "getSignatureStatuses") {
        const { value } = result as { value: unknown[] };
        for (const [i, key] of (keys as string[]).entries())
          if (Date.now() - (sent.get(key) ?? 0) < 1300) value[i] = null;
          else if (value[i] && sent.has(key)) confirmed.add(key);
      }
    },
    /** A seller's record may still be coming in behind the open form. It is no part of a quote. */
    async quiet() {
      do await new Promise(resolve => setTimeout(resolve, 50)); while (Date.now() - last < 50);
    },
    async quote<T>(name: string, work: () => Promise<T>) {
      calls.length = 0;
      start = Date.now();
      try {
        const value = await work();
        console.log(name, Date.now() - start, calls.map(c => c.at + " " + c.method).join(", "));
        expect.soft(calls.every(call => call.at < 145), name).toBe(true);
        expect.soft(calls.map(c => c.method)).not.toContain("listing");
        return value;
      } finally { start = 0; }
    },
    async press<T>(name: string, work: () => Promise<T>) {
      calls.length = 0;
      start = Date.now();
      try {
        const result = await work();
        const sends = calls.filter(c => c.method === "sendTransaction");
        console.log(name, Date.now() - start, calls.length, calls.map(c => c.at + " " + c.method).join(", "));
        // Change also needs a public upload followed by an independent read of the note.
        expect.soft(sends[0]?.at, name).toBeLessThan(name === "change" ? 600 : 500);
        if (name === "change") expect.soft(calls.filter(c => c.method === "getNote")).toHaveLength(1);
        if (name === "Post" || name === "Hire") {
          const during = (index: number) => calls.filter(c => c.at > sends[index]!.at && c.at < sends[index]!.at + 1300);
          if (name === "Post") {
            expect.soft(calls.filter(c => c.method === "getLatestBlockhash")).toHaveLength(1);
            expect.soft(calls.filter(c => c.method === "getRecentPrioritizationFees").length).toBeLessThanOrEqual(1);
          } else {
            expect.soft(during(0).map(c => c.method)).toContain("getRecentPrioritizationFees");
            expect.soft(during(1).map(c => c.method)).toContain("getLatestBlockhash");
          }
          expect.soft(calls.find(c => c.method === "attest")!.at).toBeGreaterThanOrEqual(sends[0]!.at + 1300);
        }
        if (name === "Pay") {
          expect.soft(calls.map(c => c.method)).not.toContain("result");
          expect.soft(calls.map(c => c.method)).not.toContain("simulateTransaction");
          expect.soft(calls.filter(c => c.method === "getMultipleAccounts").length).toBeLessThanOrEqual(2);
        }
        expect.soft(calls.filter(c => c.method === "getEpochInfo"), name).toHaveLength(0);
        return result;
      } finally { start = 0; }
    },
  };
}
