// Execute a claimed task by shelling out to the coding-agent CLI the operator
// already runs (Claude Code by default) — WITHOUT a shell.
//
// SECURITY INVARIANTS (do not weaken):
// - `spawn(..., { shell: false })` ALWAYS. The prompt (task description +
//   job-spec content) is UNTRUSTED DATA; it is passed as ONE argv element, so
//   `;`, `$( )`, backticks, pipes, and quotes in task content are inert bytes
//   to the OS — the executor process receives them verbatim as an argument.
// - Safe/sandboxed execution uses a fresh 0700 scratch cwd and HOME, a
//   minimal environment, and no ambient worker/RPC/wallet variables.
// - Task content is never eval'd, never string-concatenated into a shell, and
//   never written to a file that gets executed.
// - stdout is captured with a hard byte cap (default 10 MiB); exceeding it
//   kills the executor and fails the task (nothing is submitted).
// - A non-zero exit code, a signal death, or a wall-clock timeout is a task
//   execution FAILURE — nothing is submitted.
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  writeFileSync,
  constants,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Placeholder element replaced by the prompt (as a single argv element). */
export const PROMPT_PLACEHOLDER = "{prompt}";

/** Hard cap on captured executor stdout (bytes). */
export const DEFAULT_MAX_STDOUT_BYTES = 10 * 1024 * 1024;

/** Hard cap on drained (never inherited) executor stderr. */
export const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;

/**
 * Pre-claim cap for a prompt transported as one argv element. Unix kernels
 * commonly impose a much smaller per-argument limit than ARG_MAX; Windows'
 * command-line ceiling is smaller still.
 */
export const DEFAULT_MAX_EXECUTOR_PROMPT_BYTES =
  process.platform === "win32" ? 12 * 1024 : 48 * 1024;

/** Non-secret process variables safe to preserve in the isolated executor. */
const BASE_ENV_ALLOWLIST = ["LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;

/** Thrown when the executor fails (non-zero exit, signal, timeout, overflow). */
/**
 * The executor's exit when the job cannot run on this seller's setup at all
 * (sysexits' EX_CONFIG): the seller's AI model refused its key, so every
 * other try would fail the same way and use up the job's model budget. The
 * worker gives such a job up at once and gives the claim back where it can.
 */
export const SELLER_SETUP_EXIT = 78;
/**
 * The executor's exit when it cannot get something that the order itself names
 * (sysexits' EX_NOINPUT), such as code at an address that nobody can read. The
 * worker gives the job up at once and the claim back in the same way. It says
 * nothing about the worker, so it is no failed job of its own.
 */
export const ORDER_INPUT_EXIT = 66;
/** The Core room proved its last attempt was unsent and saved a lower output ceiling. */
export const MODEL_ADMISSION_RETRY_EXIT = 79;
/** Core could not admit even the smallest output ceiling, or the allocation is empty. */
export const MODEL_ALLOWANCE_EXHAUSTED_EXIT = 80;

export class ExecutorError extends Error {
  override name = "ExecutorError";
  constructor(
    message: string,
    readonly detail: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      reason:
        | "exit"
        | "signal"
        | "timeout"
        | "stdout-overflow"
        | "stderr-overflow"
        | "prompt-overflow"
        | "prompt-invalid"
        | "spawn"
        | "aborted";
      /** A readiness probe's own sentence for people about why it did not pass, and until when it says so (ms since the epoch). */
      said?: string;
      until?: number;
    },
  ) {
    super(message);
  }
}

/**
 * Build the concrete argv from the template: every element that IS exactly
 * `"{prompt}"` becomes the prompt (one element, verbatim). If no element is
 * the placeholder, the prompt is appended as the final argv element. The
 * prompt is NEVER spliced into the middle of another string — that would
 * reintroduce an injection surface through executor-specific flag parsing.
 */
export function buildExecutorArgv(
  template: readonly string[],
  prompt: string,
): string[] {
  if (template.length === 0) {
    throw new ExecutorError("executor argv template is empty", {
      exitCode: null,
      signal: null,
      reason: "spawn",
    });
  }
  let replaced = false;
  const argv = template.map((element) => {
    if (element === PROMPT_PLACEHOLDER) {
      replaced = true;
      return prompt;
    }
    return element;
  });
  if (!replaced) argv.push(prompt);
  return argv;
}

/** Result of a successful executor run. */
export type ExecutorResult = {
  /** Captured stdout bytes (the task result body). */
  stdout: Buffer;
  exitCode: 0;
};

/**
 * Reject a prompt before claiming when it cannot safely fit in one argv
 * element on the current platform.
 */
export function assertExecutorPromptFits(
  prompt: string,
  maxBytes = DEFAULT_MAX_EXECUTOR_PROMPT_BYTES,
): void {
  if (prompt.includes("\0")) {
    throw new ExecutorError(
      "executor prompt contains a NUL byte and cannot be represented as argv",
      { exitCode: null, signal: null, reason: "prompt-invalid" },
    );
  }
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > maxBytes) {
    throw new ExecutorError(
      `executor prompt is ${bytes} bytes, above the pre-claim ${maxBytes}-byte argv cap`,
      { exitCode: null, signal: null, reason: "prompt-overflow" },
    );
  }
}

function isolatedEnvironment(
  scratchDir: string,
  allowlist: readonly string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: scratchDir,
    TMPDIR: scratchDir,
    XDG_CONFIG_HOME: path.join(scratchDir, "config"),
    XDG_CACHE_HOME: path.join(scratchDir, "cache"),
    XDG_DATA_HOME: path.join(scratchDir, "data"),
    XDG_STATE_HOME: path.join(scratchDir, "state"),
    // Defense in depth for Claude Code. The default argv also carries the
    // equivalent command-line switches, which cannot be overridden by task
    // content because the prompt is a single final argv element.
    CLAUDE_CODE_SAFE_MODE: "1",
    CLAUDE_CODE_SIMPLE: "1",
    NO_COLOR: "1",
  };
  // PATH is operational data, not a secret. Remove relative entries so a
  // task cannot influence executable lookup through the scratch cwd.
  const safePath = (process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry))
    .join(path.delimiter);
  env.PATH = safePath || "/usr/local/bin:/usr/bin:/bin";
  for (const key of [...BASE_ENV_ALLOWLIST, ...allowlist]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function executablePath(command: string): string | null {
  const candidates: string[] = [];
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    candidates.push(path.resolve(command));
  } else {
    const extensions =
      process.platform === "win32"
        ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
        : [""];
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(directory)) continue;
      for (const extension of extensions) candidates.push(path.join(directory, command + extension));
    }
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

function missingExecutable(command: string): ExecutorError {
  return new ExecutorError(`executor command is not installed or executable: ${command}`, {
    exitCode: null,
    signal: null,
    reason: "spawn",
  });
}

/** Fail before a claim when the configured executor cannot actually start. */
export function preflightExecutor(options: {
  argv: readonly string[];
  safeClaudeMode: boolean;
  envAllowlist?: readonly string[];
}): void {
  const command = options.argv[0];
  if (command === undefined) throw missingExecutable("(empty argv)");
  const resolved = executablePath(command);
  if (resolved === null) throw missingExecutable(command);
  if (!options.safeClaudeMode) return;

  const scratchDir = mkdtempSync(path.join(tmpdir(), "agenc-worker-preflight-"));
  try {
    const check = spawnSync(resolved, ["--help"], {
      shell: false,
      cwd: scratchDir,
      env: isolatedEnvironment(scratchDir, options.envAllowlist ?? []),
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    if (check.error !== undefined || check.status !== 0) {
      throw new ExecutorError(
        `safe executor preflight failed: ${check.error?.message ?? `exit ${check.status}`}`,
        { exitCode: check.status, signal: check.signal, reason: "spawn" },
      );
    }
    const help = `${check.stdout}\n${check.stderr}`;
    const requiredFlags = [
      "--bare",
      "--safe-mode",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--tools",
      "--no-session-persistence",
    ];
    const missing = requiredFlags.filter((flag) => !help.includes(flag));
    if (missing.length > 0) {
      throw new ExecutorError(
        `installed Claude CLI is too old for safe mode (missing ${missing.join(", ")})`,
        { exitCode: check.status, signal: check.signal, reason: "spawn" },
      );
    }
  } finally {
    removeScratch(scratchDir);
  }
}

/**
 * Remove a run's folder, also when its program left folders in it that nobody may write (a Go build does). Says why it
 * could not, instead of throwing: a folder that stays behind is no reason to stop, and the run is over either way.
 */
function removeScratch(scratchDir: string): unknown {
  const remove = (): unknown => {
    try { rmSync(scratchDir, { recursive: true, force: true }); return null; } catch (error) { return error; }
  };
  if (remove() === null) return null;
  const folders = [scratchDir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    try {
      // Never through a link: what it points to is not the run's.
      if (!lstatSync(folder).isDirectory()) continue;
      chmodSync(folder, 0o700);
      for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    } catch { /* It stays, and the second removal says so. */ }
  }
  return remove();
}

/**
 * How long a stopped job program has, after it is asked to end (SIGTERM), to
 * end on its own before whatever is left of its process group is killed. A
 * program that cleans up after itself gets to: Desktop's job room cancels its
 * AI run and ends its session, which a kill at once would skip. Well inside a
 * host's own stop limit (Desktop waits 5 s for the wallet).
 */
export const ABORT_GRACE_MS = 2_000;

/**
 * How long the output of a program that was killed or has failed is still
 * read. What it wrote is there at once. A helper it started in a session of
 * its own can hold the output open for as long as it likes, and nothing waits
 * for that.
 */
export const OUTPUT_GRACE_MS = 1_000;

function signalExecutor(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      // Safe/sandboxed children start a new process group. Signal descendants
      // as well so an executor cannot leave background helpers behind.
      process.kill(-child.pid, signal);
      return;
    } catch {
      // It may have exited between the event and this call; fall through.
    }
  }
  child.kill(signal);
}

function killExecutor(child: ReturnType<typeof spawn>): void {
  signalExecutor(child, "SIGKILL");
}

/**
 * Why a host's readiness probe did not pass, from the report it prints on
 * stdout (`{"ok":false,"checks":[...],"failure":"...","said":"...","until":0}`):
 * its reason, or which checks failed (`why`, one bounded line for the log), and
 * what it says to people, if it says anything to them.
 */
function probeReport(stdout: Buffer): { why: string | null; said?: string; until?: number } {
  type Report = { failure?: unknown; checks?: unknown; said?: unknown; until?: unknown } | null;
  let report: Report;
  try {
    report = JSON.parse(stdout.toString("utf8").trim().split("\n").at(-1) ?? "") as Report;
  } catch {
    return { why: null };
  }
  const failed = (Array.isArray(report?.checks) ? report.checks as ({ id?: unknown; ok?: unknown } | null)[] : [])
    .filter((check) => check?.ok === false).map((check) => String(check!.id));
  const oneLine = (text: unknown): string => typeof text !== "string" ? ""
    // eslint-disable-next-line no-control-regex
    : text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, 300);
  const why = oneLine(typeof report?.failure === "string" ? report.failure
    : failed.length > 0 ? `these checks were not as expected: ${failed.join(", ")}` : "");
  const said = oneLine(report?.said), until = report?.until;
  return { why: why === "" ? null : why, ...(said !== "" && { said, ...(typeof until === "number" && Number.isSafeInteger(until) && until > 0 && { until }) }) };
}

/**
 * Spawn the executor argv with `shell: false`, pass the prompt as one argv
 * element, capture stdout (bounded), and drain stderr through a separate cap.
 */
export async function runExecutor(options: {
  /** Argv template (element `"{prompt}"` is replaced; see buildExecutorArgv). */
  argv: readonly string[];
  reviewInputs?: readonly import("./review-artifact.js").ReviewInputFile[];
  /** Untrusted job data. Omit for a host readiness probe with exact argv. */
  prompt?: string;
  /** Wall-clock budget in ms. */
  timeoutMs: number;
  /** stdout byte cap (default 10 MiB). */
  maxStdoutBytes?: number;
  /** stderr byte cap (default 256 KiB); stderr is drained but never inherited. */
  maxStderrBytes?: number;
  /**
   * Explicit environment variable names copied into an otherwise-scrubbed
   * child environment. Values come from the worker process and are never
   * included in the prompt (default: none).
   */
  envAllowlist?: readonly string[];
  /**
   * UNSAFE compatibility escape hatch: inherit the ambient cwd/environment.
   * Only set after an operator explicitly selected executorMode="unsafe".
   */
  unsafeInheritProcessContext?: boolean;
  /**
   * When this aborts, the program and everything in its process group is
   * asked to end (SIGTERM), killed {@link ABORT_GRACE_MS} later if it has
   * not, and the run fails with reason "aborted": whoever runs the worker is
   * stopping, and a program left running would outlive it.
   */
  signal?: AbortSignal;
  /** Told when the run's folder could not be removed. */
  onFolderLeft?: (folder: string, error: unknown) => void;
}): Promise<ExecutorResult> {
  const { argv, prompt, timeoutMs, signal } = options;
  if (signal?.aborted) {
    throw new ExecutorError("executor was stopped before it started", {
      exitCode: null,
      signal: null,
      reason: "aborted",
    });
  }
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  if (prompt !== undefined) assertExecutorPromptFits(prompt);
  const [command, ...args] = prompt === undefined ? [...argv] : buildExecutorArgv(argv, prompt);
  const resolvedCommand = executablePath(command!);
  if (resolvedCommand === null) throw missingExecutable(command!);
  const unsafe = options.unsafeInheritProcessContext === true;
  const scratchDir = unsafe
    ? null
    : mkdtempSync(path.join(tmpdir(), "agenc-worker-executor-"));
  if (scratchDir !== null) {
    for (const directory of ["config", "cache", "data", "state"]) {
      mkdirSync(path.join(scratchDir, directory), { mode: 0o700 });
    }
  }

  if (scratchDir && options.reviewInputs?.length) {
    try {
      const directory = path.join(scratchDir, "inputs");
      mkdirSync(directory, { mode: 0o700 });
      for (const file of options.reviewInputs) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(file.name) || file.name.includes("..")) throw new Error("Invalid input name.");
        writeFileSync(path.join(directory, file.name), file.bytes, { mode: 0o400, flag: "wx" });
      }
    } catch (error) {
      removeScratch(scratchDir);
      throw error;
    }
  }
  return new Promise<ExecutorResult>((resolve, reject) => {
    let cleaned = false;
    const cleanup = () => {
      if (cleaned || scratchDir === null) return;
      cleaned = true;
      const error = removeScratch(scratchDir);
      if (error !== null) options.onFolderLeft?.(scratchDir, error);
    };
    const walletRoom = !unsafe && (argv[2] === "job" || argv[2] === "self-test") && process.platform !== "win32";
    const child = spawn(resolvedCommand, args, {
      shell: false, // NEVER a shell — see the module invariants.
      // stderr is task-influenced too. Drain it through a hard cap instead of
      // inheriting it into an operator terminal or an unbounded service log.
      stdio: walletRoom ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      ...(unsafe
        ? {}
        : {
            cwd: scratchDir!,
            env: { ...isolatedEnvironment(scratchDir!, options.envAllowlist ?? []), ...(walletRoom && { AGENC_JOB_WALLET_PID: String(process.pid) }), AGENC_JOB_REVIEW_INPUTS: options.reviewInputs?.length ? "1" : "0" },
            detached: process.platform !== "win32",
          }),
    });

    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let failure: ExecutorError | null = null;
    let reading: ReturnType<typeof setTimeout> | null = null;
    /** Kill what is left of it, and end the run soon also when something still holds its output open. */
    const kill = (): void => {
      killExecutor(child);
      reading ??= setTimeout(() => finish(child.exitCode, child.signalCode), OUTPUT_GRACE_MS);
    };

    const timer = setTimeout(() => {
      failure = new ExecutorError(
        `executor timed out after ${timeoutMs}ms`,
        { exitCode: null, signal: null, reason: "timeout" },
      );
      kill();
    }, timeoutMs);
    let grace: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (signal?.reason instanceof DOMException && signal.reason.name === "TimeoutError") {
        failure = new ExecutorError("The job deadline passed.", { exitCode: null, signal: null, reason: "timeout" });
        clearTimeout(timer);
        kill();
        return;
      }
      if (failure === null) {
        failure = new ExecutorError("executor was stopped", {
          exitCode: null,
          signal: null,
          reason: "aborted",
        });
      }
      // Stopped, so its own time limit no longer applies: the grace does.
      clearTimeout(timer);
      // Asked to end first, so a program that cleans up after itself can;
      // whatever is left of its group is killed once the grace is over.
      signalExecutor(child, "SIGTERM");
      grace = setTimeout(kill, ABORT_GRACE_MS);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout!.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        if (failure === null) {
          failure = new ExecutorError(
            `executor stdout exceeded the ${maxStdoutBytes}-byte cap`,
            { exitCode: null, signal: null, reason: "stdout-overflow" },
          );
        }
        kill();
        return;
      }
      chunks.push(chunk);
    });

    child.stderr!.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxStderrBytes) {
        if (failure === null) {
          failure = new ExecutorError(
            `executor stderr exceeded the ${maxStderrBytes}-byte cap`,
            { exitCode: null, signal: null, reason: "stderr-overflow" },
          );
        }
        kill();
      }
      // Deliberately discard bytes: hostile prompts can emit terminal control
      // sequences and forge structured service logs. Exit status/reason remain
      // available to the operator without reflecting task-controlled stderr.
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      if (reading !== null) clearTimeout(reading);
      if (grace !== null) clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      if (!unsafe) killExecutor(child);
      cleanup();
      reject(
        new ExecutorError(`executor failed to spawn: ${error.message}`, {
          exitCode: null,
          signal: null,
          reason: "spawn",
        }),
      );
    });

    // A program that failed has nothing more to say. One that ended well may have a helper that still writes its answer.
    child.on("exit", (exitCode) => { if (exitCode !== 0 && grace === null) kill(); });

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      if (reading !== null) clearTimeout(reading);
      if (grace !== null) clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
      // The process leader has exited. Kill any ordinary background children
      // that remain in its dedicated group before deleting their scratch cwd.
      if (!unsafe) killExecutor(child);
      cleanup();
      if (failure !== null) {
        reject(failure);
        return;
      }
      if (exitSignal !== null) {
        reject(
          new ExecutorError(`executor was killed by signal ${exitSignal}`, {
            exitCode,
            signal: exitSignal,
            reason: "signal",
          }),
        );
        return;
      }
      if (exitCode !== 0) {
        // Only a probe's words are the host's own: a job program's output is
        // shaped by its task and stays out of the operator's log.
        const { why, ...said } = prompt === undefined ? probeReport(Buffer.concat(chunks)) : { why: null };
        reject(
          new ExecutorError(
            `executor exited with code ${exitCode} — task execution failed, nothing submitted${why === null ? "" : ` (${why})`}`,
            { exitCode, signal: null, reason: "exit", ...said },
          ),
        );
        return;
      }
      resolve({ stdout: Buffer.concat(chunks), exitCode: 0 });
    };
    child.on("close", finish);
  });
}
