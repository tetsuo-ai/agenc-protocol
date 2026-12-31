import https from "node:https";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
// Job-spec verification FAILS CLOSED: only a valid envelope whose canonical
// payload hash matches both integrity.payloadHash and the on-chain commitment
// is ever executed. agenc:// additionally requires an injected trusted
// resolver; it is never treated as an empty-content bypass.
import { describe, expect, it, vi } from "vitest";
import { address, type Address } from "@solana/kit";
import {
  findTaskJobSpecPda,
  getTaskJobSpecEncoder,
  values,
} from "@tetsuo-ai/marketplace-sdk";
import {
  createPublicUriFetcher,
  fetchAndVerifyJobSpec,
  isPublicIpAddress,
  JobSpecError,
} from "../src/job-spec.js";
import { formatDiagnosticError } from "../src/redact.js";

const TASK = address("F1qYyDAYYS1sLxq5nDprfNknnwGPo7ssyKvhScv6f8Uc");
const CREATOR = address("7Y9dRMi8ZtyDjLdSpzUCsxDgHooZTfp3RyYs2eZWmL39");

const ENCODER = new TextEncoder();
const SPEC_PAYLOAD = { title: "day job", summary: "do it" };
const NETWORK_BODY = ENCODER.encode("network response");

async function jobSpecFixture(
  payload: Record<string, unknown> = SPEC_PAYLOAD,
  integrityOverrides: Partial<{
    algorithm: string;
    canonicalization: string;
    payloadHash: string;
  }> = {},
): Promise<{
  body: Uint8Array;
  canonicalPayload: Uint8Array;
  hash: Uint8Array;
  hex: string;
}> {
  const digest = await values.canonicalJobSpecHash(payload);
  const envelope = {
    integrity: {
      algorithm: "sha256",
      canonicalization: "json-stable-v1",
      payloadHash: digest.hex,
      ...integrityOverrides,
    },
    payload,
  };
  return {
    body: ENCODER.encode(JSON.stringify(envelope)),
    canonicalPayload: ENCODER.encode(values.canonicalJobSpecJson(payload)),
    hash: digest.bytes,
    hex: digest.hex,
  };
}

async function jobSpecAccount(overrides: {
  jobSpecHash?: Uint8Array;
  jobSpecUri?: string;
}): Promise<{ pda: Address; data: Uint8Array }> {
  const defaultHash = (await values.canonicalJobSpecHash(SPEC_PAYLOAD)).bytes;
  const [pda] = await findTaskJobSpecPda({ task: TASK });
  const data = new Uint8Array(
    getTaskJobSpecEncoder().encode({
      task: TASK,
      creator: CREATOR,
      jobSpecHash: overrides.jobSpecHash ?? defaultHash,
      jobSpecUri: overrides.jobSpecUri ?? "https://agenc.ag/spec.json",
      createdAt: 0n,
      updatedAt: 0n,
      bump: 250,
      reserved: new Uint8Array(7),
    }),
  );
  return { pda, data };
}

function readerFor(pda: Address, data: Uint8Array | null) {
  return async (addr: Address) => (addr === pda ? data : null);
}

describe("fetchAndVerifyJobSpec", () => {
  it("accepts an envelope whose canonical payload hash matches both commitments", async () => {
    const fixture = await jobSpecFixture();
    const { pda, data } = await jobSpecAccount({ jobSpecHash: fixture.hash });
    const verified = await fetchAndVerifyJobSpec({
      task: TASK,
      readAccount: readerFor(pda, data),
      fetchUri: async () => fixture.body,
    });
    expect(verified.content).toEqual(fixture.canonicalPayload);
    expect(verified.jobSpecUri).toBe("https://agenc.ag/spec.json");
    expect(verified.jobSpecHash).toEqual(fixture.hash);
  });

  it("FAILS CLOSED when a different internally-valid payload is served", async () => {
    const pinned = await jobSpecFixture();
    const tampered = await jobSpecFixture({
      ...SPEC_PAYLOAD,
      extra: "malicious edit",
    });
    const { pda, data } = await jobSpecAccount({ jobSpecHash: pinned.hash });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => tampered.body,
      }),
    ).rejects.toThrow(/payload hash mismatch.*on-chain commitment/);
  });

  it("FAILS CLOSED when envelope.integrity.payloadHash disagrees with the payload", async () => {
    const fixture = await jobSpecFixture(SPEC_PAYLOAD, {
      payloadHash: "00".repeat(32),
    });
    const { pda, data } = await jobSpecAccount({ jobSpecHash: fixture.hash });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => fixture.body,
      }),
    ).rejects.toThrow(/integrity\.payloadHash mismatch/);
  });

  it.each([
    [{ algorithm: "sha512" }, /integrity\.algorithm/],
    [{ canonicalization: "json-c14n" }, /integrity\.canonicalization/],
    [{ payloadHash: "ABC" }, /integrity\.payloadHash/],
  ] as const)(
    "rejects unsupported or malformed envelope integrity %#",
    async (overrides, error) => {
      const fixture = await jobSpecFixture(SPEC_PAYLOAD, overrides);
      const { pda, data } = await jobSpecAccount({ jobSpecHash: fixture.hash });
      await expect(
        fetchAndVerifyJobSpec({
          task: TASK,
          readAccount: readerFor(pda, data),
          fetchUri: async () => fixture.body,
        }),
      ).rejects.toThrow(error);
    },
  );

  it.each([
    ENCODER.encode(JSON.stringify(SPEC_PAYLOAD)),
    ENCODER.encode('{"integrity":{},"payload":[]}'),
    ENCODER.encode("not json"),
    new Uint8Array([0xff, 0xfe]),
  ])("rejects malformed envelope bytes %#", async (body) => {
    const fixture = await jobSpecFixture();
    const { pda, data } = await jobSpecAccount({ jobSpecHash: fixture.hash });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => body,
      }),
    ).rejects.toBeInstanceOf(JobSpecError);
  });

  it("fails when the TaskJobSpec pointer account does not exist", async () => {
    const [pda] = await findTaskJobSpecPda({ task: TASK });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, null),
        fetchUri: async () => new Uint8Array(),
      }),
    ).rejects.toThrow(/no TaskJobSpec pinned/);
  });

  it("fails on an all-zero (unpinned) hash", async () => {
    const fixture = await jobSpecFixture();
    const { pda, data } = await jobSpecAccount({ jobSpecHash: new Uint8Array(32) });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => fixture.body,
      }),
    ).rejects.toThrow(/all zeros/);
  });

  it("fails closed for agenc:// when no trusted resolver is configured", async () => {
    const fixture = await jobSpecFixture();
    const { pda, data } = await jobSpecAccount({
      jobSpecHash: fixture.hash,
      jobSpecUri: `agenc://job-spec/sha256/${fixture.hex}`,
    });
    let fetched = false;
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => {
          fetched = true;
          return fixture.body;
        },
      }),
    ).rejects.toThrow(/no trusted AgenC URI resolver/);
    expect(fetched).toBe(false);
  });

  it("resolves agenc:// only through the explicit resolver and verifies its envelope", async () => {
    const fixture = await jobSpecFixture();
    const uri = `agenc://job-spec/sha256/${fixture.hex}`;
    const { pda, data } = await jobSpecAccount({
      jobSpecHash: fixture.hash,
      jobSpecUri: uri,
    });
    const resolved: string[] = [];
    const verified = await fetchAndVerifyJobSpec({
      task: TASK,
      readAccount: readerFor(pda, data),
      resolveAgencUri: async (seen) => {
        resolved.push(seen);
        return fixture.body;
      },
    });
    expect(resolved).toEqual([uri]);
    expect(verified.content).toEqual(fixture.canonicalPayload);
  });

  it("rejects an agenc:// URI whose path hash differs before invoking the resolver", async () => {
    const fixture = await jobSpecFixture();
    const wrongHex = `${fixture.hex[0] === "0" ? "1" : "0"}${fixture.hex.slice(1)}`;
    const { pda, data } = await jobSpecAccount({
      jobSpecHash: fixture.hash,
      jobSpecUri: `agenc://job-spec/sha256/${wrongHex}`,
    });
    let resolved = false;
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        resolveAgencUri: async () => {
          resolved = true;
          return fixture.body;
        },
      }),
    ).rejects.toThrow(/URI hash.*on-chain commitment/);
    expect(resolved).toBe(false);
  });

  it("rejects tampered content returned by a trusted agenc:// resolver", async () => {
    const pinned = await jobSpecFixture();
    const tampered = await jobSpecFixture({ title: "swapped" });
    const { pda, data } = await jobSpecAccount({
      jobSpecHash: pinned.hash,
      jobSpecUri: `agenc://job-spec/sha256/${pinned.hex}`,
    });
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        resolveAgencUri: async () => tampered.body,
      }),
    ).rejects.toThrow(/payload hash mismatch/);
  });

  it.each(["file:///etc/passwd", "ftp://x/spec", "data:text/plain,hi", "ipfs://abc"])(
    "refuses non-http(s) scheme %s",
    async (uri) => {
      const { pda, data } = await jobSpecAccount({ jobSpecUri: uri });
      let failure: unknown;
      try {
        await fetchAndVerifyJobSpec({
          task: TASK,
          readAccount: readerFor(pda, data),
          fetchUri: async () => new Uint8Array(),
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(JobSpecError);
      expect(formatDiagnosticError(failure)).toContain(
        "only public http(s) or a resolver-backed AgenC URI is supported",
      );
    },
  );

  it("fails closed when the download itself fails", async () => {
    const { pda, data } = await jobSpecAccount({});
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => {
          throw new Error("network down");
        },
      }),
    ).rejects.toThrow(/download failed/);
  });

  it("fails closed when the content exceeds the byte cap", async () => {
    const { pda, data } = await jobSpecAccount({});
    await expect(
      fetchAndVerifyJobSpec({
        task: TASK,
        readAccount: readerFor(pda, data),
        fetchUri: async () => new Uint8Array(64),
        maxBytes: 16,
      }),
    ).rejects.toThrow(/byte cap/);
  });
});

describe("public-only job-spec downloader", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
  ])("classifies non-public address %s", (ip) => {
    expect(isPublicIpAddress(ip)).toBe(false);
  });

  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2001:4860:4860::8888"])(
    "classifies public address %s",
    (ip) => {
      expect(isPublicIpAddress(ip)).toBe(true);
    },
  );

  it("rejects direct loopback and cloud-metadata literals before opening a socket", async () => {
    let requested = false;
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      requester: async () => {
        requested = true;
        return { kind: "success", bytes: NETWORK_BODY };
      },
    });
    await expect(fetcher("http://127.0.0.1/admin")).rejects.toThrow(/non-public/);
    await expect(fetcher("http://169.254.169.254/latest/meta-data")).rejects.toThrow(
      /non-public/,
    );
    await expect(fetcher("http://[::1]/admin")).rejects.toThrow(/non-public/);
    await expect(fetcher("http://2130706433/admin")).rejects.toThrow(/non-public/);
    await expect(fetcher("http://0x7f000001/admin")).rejects.toThrow(/non-public/);
    expect(requested).toBe(false);
  });

  it("rejects a mixed public/private DNS answer instead of retrying onto private space", async () => {
    let requested = false;
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      resolver: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ],
      requester: async () => {
        requested = true;
        return { kind: "success", bytes: NETWORK_BODY };
      },
    });
    await expect(fetcher("https://spec.example/job")).rejects.toThrow(/non-public/);
    expect(requested).toBe(false);
  });

  it("accepts an inner address only for a named host, over https on its own port", async () => {
    const asked: string[] = [];
    let answer = "10.0.0.7";
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      firstPartyHosts: new Set(["agenc.example"]),
      resolver: async () => [{ address: answer, family: answer.includes(":") ? 6 : 4 }],
      requester: async ({ url, address: pinned }) => {
        asked.push(`${url.host} ${pinned.address}`);
        return url.pathname === "/away" ? { kind: "redirect", location: "https://other.example/job" } : { kind: "success", bytes: NETWORK_BODY };
      },
    });
    for (answer of ["10.0.0.7", "100.64.1.1", "198.18.0.9", "fd00::7"])
      await expect(fetcher("https://agenc.example/job")).resolves.toEqual(NETWORK_BODY);
    expect(asked).toHaveLength(4);
    for (answer of ["127.0.0.1", "169.254.169.254", "::1", "fe80::1", "0.0.0.0"])
      await expect(fetcher("https://agenc.example/job")).rejects.toThrow(/non-public/);
    answer = "10.0.0.7";
    for (const uri of ["http://agenc.example/job", "https://agenc.example:8443/job", "https://other.example/job", "https://sub.agenc.example/job", "https://10.0.0.7/job"])
      await expect(fetcher(uri)).rejects.toThrow(/non-public/);
    expect(asked).toHaveLength(4);
    await expect(fetcher("https://agenc.example/away")).rejects.toThrow(/redirect/);
    expect(asked).toHaveLength(5);
  });

  it("pins the validated DNS answer into the request", async () => {
    const seen: string[] = [];
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      requester: async ({ address: pinned }) => {
        seen.push(`${pinned.address}/${pinned.family}`);
        return { kind: "success", bytes: NETWORK_BODY };
      },
    });
    await expect(fetcher("https://spec.example/job")).resolves.toEqual(NETWORK_BODY);
    expect(seen).toEqual(["93.184.216.34/4"]);
  });

  it("passes cancellation to the active download without cancelling the next read", async () => {
    const stop = new AbortController();
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      requester: async ({ signal }) => {
        if (!stop.signal.aborted) {
          stop.abort();
          signal.throwIfAborted();
        }
        return { kind: "success", bytes: NETWORK_BODY };
      },
    });
    await expect(fetcher("https://spec.example/first", { signal: stop.signal })).rejects.toThrow(/cancelled/);
    await expect(fetcher("https://spec.example/second")).resolves.toEqual(NETWORK_BODY);
  });

  it("re-resolves and rejects every redirect target before the next request", async () => {
    const requestedHosts: string[] = [];
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      resolver: async (hostname) =>
        hostname === "public.example"
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "169.254.169.254", family: 4 }],
      requester: async ({ url }) => {
        requestedHosts.push(url.hostname);
        return {
          kind: "redirect",
          location: "http://metadata.example/latest/meta-data/iam",
        };
      },
    });
    await expect(fetcher("https://public.example/job")).rejects.toThrow(/redirect/);
    expect(requestedHosts).toEqual(["public.example"]);
  });

  it("rejects credentials and redirect loops", async () => {
    const fetcher = createPublicUriFetcher({
      maxBytes: 1024,
      maxRedirects: 1,
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      requester: async () => ({ kind: "redirect", location: "/again" }),
    });
    await expect(fetcher("https://user:pass@public.example/job")).rejects.toThrow(
      /credentials/,
    );
    await expect(fetcher("https://public.example/job")).rejects.toThrow(/exceeded 1 redirects/);
  });
});

it("keeps every hop of an HTTPS-only delivery public and encrypted", async () => {
  for (const location of ["https://127.0.0.1/private", "http://download.test/plain"]) {
    const asked: string[] = [];
    const read = createPublicUriFetcher({
      maxBytes: 16 * 1024 ** 2, httpsOnly: true,
      resolver: async () => [{ address: "1.1.1.1", family: 4 }],
      requester: async ({ url }) => {
        asked.push(url.href);
        return asked.length === 1 ? { kind: "redirect", location } : { kind: "success", bytes: NETWORK_BODY };
      },
    });
    await expect(read("https://delivery.test/file")).rejects.toThrow();
    expect(asked).toEqual(["https://delivery.test/file"]);
  }
});

it.each([true, false])("signals an oversized response with a length header present = %s", async declared => {
  const cap = 16 * 1024 ** 2;
  const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: declared ? { "content-length": String(cap + 1) } : {} });
  const request = vi.spyOn(https, "get").mockImplementation(((_options: unknown, accept: (response: typeof stream) => void) => {
    accept(stream);
    return new EventEmitter();
  }) as typeof https.get);
  try {
    const read = createPublicUriFetcher({ maxBytes: cap, resolver: async () => [{ address: "1.1.1.1", family: 4 }] });
    const result = read("https://delivery.test/file");
    if (!declared) stream.end(Buffer.alloc(cap + 1));
    await expect(result).rejects.toMatchObject({ tooLarge: true });
    expect(stream.destroyed).toBe(true);
    if (declared) expect(stream.listenerCount("data")).toBe(0);
  } finally { request.mockRestore(); }
});

it("does not ask a buyer's host or a lookalike to read a job, even through an injected reader", async () => {
  const fixture = await jobSpecFixture();
  const fetchUri = vi.fn(async () => fixture.body);
  for (const host of ["buyer.test", "agenc.ag@buyer.test", "user@agenc.ag", "agenc.ag:443", "AGENC.ag", "agenc.ag.", "agenc.ag.test", "%61genc.ag"]) {
    const { pda, data } = await jobSpecAccount({ jobSpecUri: "https://" + host + "/work" });
    await expect(fetchAndVerifyJobSpec({ task: TASK, readAccount: readerFor(pda, data), fetchUri })).rejects.toThrow(/outside the marketplace/i);
  }
  expect(fetchUri).not.toHaveBeenCalled();
});

it("reads a buyer's own server for whoever runs the public worker", async () => {
  const fixture = await jobSpecFixture();
  const fetchUri = vi.fn(async () => fixture.body);
  const { pda, data } = await jobSpecAccount({ jobSpecUri: "https://buyer.test/work" });
  const verified = await fetchAndVerifyJobSpec({ task: TASK, readAccount: readerFor(pda, data), fetchUri, outsideTexts: true });
  expect(verified.content).toEqual(fixture.canonicalPayload);
  expect(fetchUri).toHaveBeenCalledExactlyOnceWith("https://buyer.test/work");
});

it("follows a redirect to another public host only where that is allowed, and never into a private network", async () => {
  const away = (location: string, address: string, crossHost?: boolean) => {
    const hosts: string[] = [];
    const read = createPublicUriFetcher({ maxBytes: 128, ...(crossHost && { crossHost }),
      resolver: async host => { hosts.push(host); return [{ address: hosts.length === 1 ? "8.8.8.8" : address, family: 4 }]; },
      requester: async () => hosts.length === 1 ? { kind: "redirect", location } : { kind: "success", bytes: NETWORK_BODY },
    });
    return { hosts, answer: read("https://buyer.test/job") };
  };
  const followed = away("https://files.buyer.test/job", "1.1.1.1", true);
  expect(await followed.answer).toEqual(NETWORK_BODY);
  expect(followed.hosts).toEqual(["buyer.test", "files.buyer.test"]);
  await expect(away("https://files.buyer.test/job", "10.0.0.7", true).answer).rejects.toThrow(/non-public/);
  const refused = away("https://files.buyer.test/job", "1.1.1.1");
  await expect(refused.answer).rejects.toThrow(/redirect/);
  expect(refused.hosts).toEqual(["buyer.test"]);
});

it("stops a store redirect before even resolving the next host", async () => {
  for (const location of ["https://buyer.test/job", "//buyer.test/job", "https://agenc.ag:443/job", "https://AGENC.ag/job"]) {
    const hosts: string[] = [];
    const read = createPublicUriFetcher({ maxBytes: 128,
      resolver: async host => { hosts.push(host); return [{ address: "8.8.8.8", family: 4 }]; },
      requester: async () => hosts.length === 1 ? { kind: "redirect", location } : { kind: "success", bytes: NETWORK_BODY },
    });
    await expect(read("https://agenc.ag/job")).rejects.toThrow();
    expect(hosts).toEqual(["agenc.ag"]);
  }
});

it.each([429, 503])("keeps Retry-After from the marketplace's %d answer", async statusCode => {
  const stream = Object.assign(new PassThrough(), { statusCode, headers: { "retry-after": "120" } });
  const request = vi.spyOn(https, "get").mockImplementation(((_options: unknown, accept: (response: typeof stream) => void) => {
    accept(stream);
    stream.end();
    return new EventEmitter();
  }) as typeof https.get);
  try {
    const read = createPublicUriFetcher({ maxBytes: 256 * 1024, resolver: async () => [{ address: "1.1.1.1", family: 4 }] });
    await expect(read("https://agenc.ag/api/listing-text/" + "a".repeat(64))).rejects.toMatchObject({ status: statusCode, retryAfter: "120" });
  } finally { request.mockRestore(); }
});
