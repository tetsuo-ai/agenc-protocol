// @vitest-environment node
/**
 * The component workshop runs on the locked toolchain: `npm run ladle` answers
 * and lists every story file, `npm run ladle:build` writes the same stories.
 * Ladle names an older koa range than the root package.json installs, so this
 * is what shows that the two work together.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromLadle = createRequire(
  createRequire(import.meta.url).resolve("@ladle/react/serve"),
);
const ladle = requireFromLadle.resolve("../lib/cli/cli.js");
const storyFiles = readdirSync(join(packageRoot, "src/components"))
  .filter((name) => name.endsWith(".stories.tsx"))
  .map((name) => `src/components/${name}`)
  .sort();

type Meta = { stories: Record<string, { filePath: string }> };
const storyFilesIn = (meta: Meta) =>
  [...new Set(Object.values(meta.stories).map((story) => story.filePath))].sort();

let running: ChildProcess | undefined;
let outDir: string | undefined;

function run(args: string[]) {
  const child = spawn(process.execPath, [ladle, ...args], {
    cwd: packageRoot,
    // BROWSER=none: ladle otherwise opens the page in the desktop browser.
    env: { ...process.env, BROWSER: "none", FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running = child;
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  return { child, output: () => output };
}

afterEach(async () => {
  if (running && running.exitCode === null && running.signalCode === null) {
    running.kill("SIGKILL");
    await once(running, "exit");
  }
  running = undefined;
  if (outDir) rmSync(outDir, { recursive: true, force: true });
  outDir = undefined;
});

describe("component workshop", () => {
  it("runs on koa 3.3.1 or newer", () => {
    const { version } = requireFromLadle("koa/package.json") as {
      version: string;
    };
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    expect(
      major > 3 || (major === 3 && (minor > 3 || (minor === 3 && patch >= 1))),
      `ladle loads koa ${version}`,
    ).toBe(true);
  });

  it("serves the workshop page, the story list and the story modules", async () => {
    const { child, output } = run([
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--noWatch",
    ]);
    const url = await new Promise<string>((done, reject) => {
      const look = () => {
        const served = output().match(/served at (http:\/\/127\.0\.0\.1:\d+)/);
        if (served?.[1]) done(served[1]);
      };
      child.stdout?.on("data", look);
      child.once("exit", () => reject(new Error(`ladle ended:\n${output()}`)));
    });

    const page = await fetch(url, { headers: { accept: "text/html" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/^text\/html/);
    expect(await page.text()).toContain('id="ladle-root"');

    const meta = await fetch(`${url}/meta.json`);
    expect(meta.status).toBe(200);
    expect(meta.headers.get("content-type")).toMatch(/^application\/json/);
    expect(storyFilesIn((await meta.json()) as Meta)).toEqual(storyFiles);

    expect((await fetch(url, { method: "HEAD" })).status).toBe(200);

    for (const file of storyFiles) {
      const story = await fetch(`${url}/@fs${join(packageRoot, file)}`);
      expect(story.status, file).toBe(200);
      expect(story.headers.get("content-type"), file).toMatch(/javascript/);
    }
  }, 60_000);

  it("builds the static workshop with every story", async () => {
    outDir = mkdtempSync(join(tmpdir(), "agenc-workshop-"));
    const { child, output } = run([
      "build",
      "--outDir",
      relative(packageRoot, outDir),
    ]);
    const [code] = (await once(child, "exit")) as [number | null];
    expect(code, output()).toBe(0);
    // ladle ends with 0 even when the Vite build failed, so look at the files.
    expect(existsSync(join(outDir, "index.html")), output()).toBe(true);
    const meta = JSON.parse(
      readFileSync(join(outDir, "meta.json"), "utf8"),
    ) as Meta;
    expect(storyFilesIn(meta)).toEqual(storyFiles);
    const assets = readdirSync(join(outDir, "assets"));
    for (const file of storyFiles) {
      const name = file.slice("src/components/".length, -".tsx".length);
      expect(
        assets.some((asset) => asset.startsWith(`${name}-`)),
        `${name} has no chunk`,
      ).toBe(true);
    }
  }, 120_000);
});
