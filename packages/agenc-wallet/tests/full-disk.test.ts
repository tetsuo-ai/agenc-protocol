// A full disk takes a part of a write, and `writeSync` says so only by the number it returns. No such half may take the
// place of a file that was whole.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDetailsCache, type ListingDetails } from "../src/listing-details.js";

/** How many bytes the disk still takes. */
const disk = vi.hoisted(() => ({ room: Infinity }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const take = (fd: number, data: unknown): number => {
    if (disk.room === 0) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const part = Buffer.from(data as string).subarray(0, disk.room);
    disk.room -= part.length;
    return fs.writeSync(fd, part);
  };
  return {
    ...fs,
    writeSync: (...args: Parameters<typeof fs.writeSync>) => disk.room === Infinity ? fs.writeSync(...args) : take(args[0], args[1]),
    // What Node does with a descriptor: one write after the other until everything is out.
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      const [file, data] = args;
      if (disk.room === Infinity || typeof file !== "number") return fs.writeFileSync(...args);
      const bytes = Buffer.from(data as string);
      for (let at = 0; at < bytes.length;) at += take(file, bytes.subarray(at));
    },
  };
});
afterEach(() => { disk.room = Infinity; });

const details = (description: string): ListingDetails => ({ description, tags: [], inputs: [], outputs: [], category: null }) as unknown as ListingDetails;

it("keeps the saved descriptions whole when the disk has no room for the new ones", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "full-disk-"));
  const file = path.join(folder, "descriptions.json");
  const lines: string[] = [];
  const cache = openDetailsCache({ file, log: (line) => lines.push(line) });
  cache.set("a".repeat(64), details("Two lines about tea."));
  await cache.flush();
  const whole = readFileSync(file, "utf8");

  disk.room = 100;
  cache.set("b".repeat(64), details("Two lines about ink."));
  await cache.flush();
  expect(readFileSync(file, "utf8")).toBe(whole);
  expect(readdirSync(folder)).toEqual(["descriptions.json"]);
  expect(lines).toEqual([expect.stringContaining("could not be saved (ENOSPC")]);

  disk.room = Infinity;
  cache.set("c".repeat(64), details("Two lines about salt."));
  await cache.flush();
  const again = openDetailsCache({ file });
  for (const [letter, thing] of [["a", "tea"], ["b", "ink"], ["c", "salt"]] as const)
    expect(again.get(letter.repeat(64))?.description).toBe(`Two lines about ${thing}.`);
});
