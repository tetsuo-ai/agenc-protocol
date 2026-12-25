// Where the note of a decision goes, and what the wallet learns when the store has not got it: whether the store was away, or said
// no to these bytes.
import { describe, expect, it } from "vitest";
import { NotInStore, publishReviewBytes, type PublishOptions } from "../src/services.js";
import { cut, hanging, paused, quickSigner, sha, twoPlaces } from "../tests-e2e/two-places.js";

const body = new TextEncoder().encode('{"body":"It does not rhyme."}');
const answers = (status: number, headers: Record<string, string> = {}) => () => new Response("{}", { status, headers });

function setup() {
  const { places, services } = twoPlaces();
  const signer = quickSigner(), elsewhere: string[] = [], published: string[] = [];
  const both = (more: PublishOptions = {}): PublishOptions => ({ elsewhere: hash => elsewhere.push(hash), published: hash => published.push(hash), ...more });
  const put = (options: PublishOptions = both(), hosted = services()) => publishReviewBytes(hosted, signer, body, options);
  /** Why the bytes are in neither place, as the wallet hears it. */
  const why = async (options?: PublishOptions, hosted = services()) => put(options, hosted).then(() => "kept", (error: unknown) => error instanceof NotInStore ? error.why : error);
  return { places, services, elsewhere, published, both, put, why };
}

describe("a note while the store's route is away", () => {
  it.each([["paused", paused], ["a cut connection", cut], ["a 500", answers(500)], ["a guard page", answers(403, { "x-vercel-mitigated": "deny" })]] as const)(
    "goes to the registry, and the wallet hears that it is only there (%s)", async (_name, route) => {
    const { places, put, elsewhere, published } = setup();
    places.route = route;
    expect(await put()).toBe(sha(body));
    expect([elsewhere, published]).toEqual([[sha(body)], []]);
    expect([places.store.size, places.registry.size]).toEqual([0, 1]);
    // Somebody who only wants it in the store does not ask the registry.
    places.asked.length = 0;
    await expect(put({})).rejects.toThrow();
    expect(places.asked.filter(line => /registry|ticket/.test(line))).toEqual([]);
  });

  it("a silent route is waited for as long as a quarter of the time that is given", async () => {
    const { places, put, both, elsewhere } = setup();
    places.route = hanging;
    const asked = Date.now();
    await put(both({ by: Date.now() + 20_000 }));
    expect(elsewhere).toEqual([sha(body)]);
    expect(Date.now() - asked).toBeGreaterThan(4_900);
    expect(Date.now() - asked).toBeLessThan(9_000);
  }, 15_000);

  it("the wait ends at once when nobody needs it any more", async () => {
    const { places, both, why } = setup();
    Object.assign(places, { route: hanging, ticket: () => hanging() });
    const end = new AbortController(), asked = Date.now();
    setTimeout(() => end.abort(new Error("the wallet closes")), 200);
    expect(await why(both({ signal: end.signal }))).toMatchObject({ message: "the wallet closes" });
    expect(Date.now() - asked).toBeLessThan(1_500);
  });
});

describe("why the store has not got a note", () => {
  it.each([[503, "away"], [500, "away"], [408, "away"], [429, "away"], [400, "refused"], [401, "refused"], [403, "refused"], [404, "refused"], [413, "refused"], [422, "refused"]] as const)(
    "%s without a registry: %s", async (status, expected) => {
    const { places, services, why, both } = setup();
    places.route = answers(status);
    expect(await why(both(), services({ artifactRegistryUrl: null }))).toBe(expected);
  });

  it("both away: away, and a refusal is one also with a registry, which is not asked then", async () => {
    const { places, why } = setup();
    Object.assign(places, { route: paused, ticket: answers(503) });
    expect(await why()).toBe("away");
    places.route = answers(413);
    places.asked.length = 0;
    expect(await why()).toBe("refused");
    expect(places.asked.filter(line => /registry|ticket/.test(line))).toEqual([]);
  });

  it("a store that took it and does not answer any more is away, one that shows something else is not", async () => {
    const { places, why } = setup();
    places.storeReads = false;
    expect(await why()).toBe("away");
    places.storeReads = true;
    places.route = () => { places.store.set(sha(body), new TextEncoder().encode("something else")); return new Response(JSON.stringify({ sha256: sha(body) }), { status: 200 }); };
    expect(await why()).toBe("unread");
  }, 30_000);
});
