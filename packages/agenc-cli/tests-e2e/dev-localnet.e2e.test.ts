// `agenc dev` beside a localnet stack that is down. The stack's scripts are
// stand-ins that note how they were started. A plain run names them and uses the
// in-process sandbox; a flag starts them, from a checkout of agenc-protocol only.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDev } from "../src/dev.js";

let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "agenc dev localnet-")));
  vi.stubEnv("AGENC_LOCALNET_ENV", undefined);
  vi.stubEnv("INVENTED_API_KEY", "invented-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const started = () => path.join(root, "started.jsonl");
const runs = () =>
  existsSync(started())
    ? readFileSync(started(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
        script: string; args: string[]; cwd: string; env: Record<string, string>;
      })
    : [];

/** A folder with a stack that does not answer. `checkout`: it is one of agenc-protocol. */
function stack(checkout: boolean): string {
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write(".localnet/env.json", JSON.stringify({
    cluster: "localnet", rpcUrl: "http://user:invented-password@127.0.0.1:9/invented-path", programId: "11111111111111111111111111111111",
  }));
  for (const script of ["localnet-up", "localnet-down"]) {
    write(`scripts/${script}.mjs`, `import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(started())}, JSON.stringify({ script: ${JSON.stringify(script)}, args: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + "\\n");`);
  }
  write("package.json", JSON.stringify({ name: checkout ? "agenc-protocol" : "somebody-elses-project", private: true }));
  if (checkout) write("programs/agenc-coordination/Cargo.toml", "[package]\n");
  const project = path.join(root, "app");
  mkdirSync(project);
  return project;
}

async function dev(project: string, options: Parameters<typeof runDev>[1] = {}) {
  const logs: string[] = [];
  const result = await runDev(project, { ...options, log: (line) => logs.push(line) }).then(
    (summary) => ({ summary }), (error: Error) => ({ error }));
  return { ...result, output: logs.join("\n") };
}

describe("agenc dev beside a localnet stack that is down", () => {
  it("starts nothing by itself, names the script and the command, and uses the sandbox", async () => {
    const run = await dev(stack(true));
    expect(runs()).toEqual([]);
    expect("summary" in run && run.summary.mode).toBe("sandbox");
    expect(run.output).toContain("stack at http://127.0.0.1:9 is down. It is not started without a flag.");
    expect(run.output).toContain(path.join(root, "scripts", "localnet-up.mjs"));
    expect(run.output).toContain(`agenc dev --localnet --env-file '${path.join(root, ".localnet", "env.json")}'`);
    expect(run.output).not.toMatch(/invented-(?:password|path)/u);
  }, 60_000);

  it("offers no command for the script of another project", async () => {
    const run = await dev(stack(false));
    expect(runs()).toEqual([]);
    expect("summary" in run && run.summary.mode).toBe("sandbox");
    expect(run.output).toContain(`${path.join(root, "scripts", "localnet-up.mjs")} was found, but ${root} is not a checkout of agenc-protocol. It is not started.`);
    expect(run.output).not.toContain("--env-file");
  }, 60_000);

  it.each([
    ["--localnet", () => ({ localnet: true })],
    ["--purge", () => ({ purge: true })],
    ["--env-file", () => ({ envFile: path.join(root, ".localnet", "env.json") })],
  ])("refuses the scripts of another project also with %s", async (_flag, options) => {
    const run = await dev(stack(false), options());
    expect("error" in run && run.error.message).toContain(`${root} is not a checkout of agenc-protocol, so its scripts are not started.`);
    expect(runs()).toEqual([]);
  });

  it.each([
    ["--localnet", () => ({ localnet: true }), ["localnet-up --dev-ready"]],
    ["--purge", () => ({ purge: true }), ["localnet-down --purge", "localnet-up --dev-ready"]],
    ["--env-file", () => ({ envFile: path.relative(process.cwd(), path.join(root, ".localnet", "env.json")) }), ["localnet-up --dev-ready"]],
  ])("starts a checkout's stack with %s and passes on only what the scripts need", async (_flag, options, expected) => {
    const run = await dev(stack(true), options());
    // The stand-ins make no keys, so the run ends right after them.
    expect("error" in run && run.error.message).toContain("has no keypairs.moderator");
    expect(runs().map(({ script, args }) => [script, ...args].join(" "))).toEqual(expected);
    for (const { cwd, env } of runs()) {
      expect(cwd).toBe(root);
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.HOME).toBe(process.env.HOME);
      expect(env).not.toHaveProperty("INVENTED_API_KEY");
      expect(Object.keys(env).filter((name) => !/^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|XDG_RUNTIME_DIR|LANG|LC_ALL|LC_CTYPE|TZ|TERM|COLORTERM|NO_COLOR|RUST_LOG|SystemRoot|__CF_USER_TEXT_ENCODING)$/u.test(name))).toEqual([]);
    }
    expect(run.output).toContain(`node ${path.join(root, "scripts", "localnet-up.mjs")} --dev-ready`);
  });
});
