import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { executablePath, ExecutorCapabilityError } from "@tetsuo-ai/agenc-worker";
import { basename, dirname, isAbsolute, join } from "node:path";

/** Ten billion ticks are one dollar. */
export const TICKS_PER_CENT = 100_000_000;
interface CallPrice {
  baseTicks: number;
  /** For each byte of the job's text. */
  inputTicksPerByte: number;
}
/** What the first model call of a round costs at most. */
export interface FirstCallPrice extends CallPrice {
  /** For a job with more bytes than `above`. */
  long?: CallPrice & { above: number };
}

/** Whether `cents` pay `calls` such calls for a job with `bytes` of text. */
export function firstCallFits(price: FirstCallPrice, cents: number, bytes: number, calls = 1): boolean {
  const paid = price.long && bytes > price.long.above ? price.long : price;
  const ticks = (paid.baseTicks + paid.inputTicksPerByte * bytes) * calls;
  return Number.isSafeInteger(cents) && cents >= 0 && Number.isSafeInteger(ticks) && ticks <= cents * TICKS_PER_CENT;
}

/** The model an agent does its jobs with, as the host wrote it down: its price, and how long a job may take. */
export interface PaidModel {
  /** Core has none: it holds its own calls to the job's money. */
  firstCall?: FirstCallPrice;
  /**
   * The same at the least effort of this model. A round for the buyer's changes has a part of the pay, and the host does it
   * at the most effort that this part holds. An entry without it is held to `firstCall` in every round.
   */
  leastCall?: FirstCallPrice;
  jobMs: number;
  /** The host's own words. They are part of the admission, and stay with a claim for all of its rounds. */
  entry: string;
}

const MODELS_BYTES = 64 * 1024;
const LONGEST_JOB_MS = 120 * 60_000;
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (v: Record<string, unknown>, ...names: string[]) => Object.keys(v).every(name => names.includes(name));
const whole = (v: unknown, least: number): v is number => Number.isSafeInteger(v) && (v as number) >= least;
const priced = (v: Record<string, unknown>) => whole(v.baseTicks, 1) && whole(v.inputTicksPerByte, 0);
const isPrice = (v: unknown): v is FirstCallPrice => record(v) && only(v, "baseTicks", "inputTicksPerByte", "long") && priced(v) &&
  (v.long === undefined || (record(v.long) && only(v.long, "above", "baseTicks", "inputTicksPerByte") && priced(v.long) && whole(v.long.above, 0)));

/** A small regular file of this user, never through a link. Undefined: there is none. Null: it is something else. */
function ownText(path: string): string | null | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null; }
  try {
    const stat = fstatSync(fd), uid = process.getuid?.();
    return stat.isFile() && stat.size <= MODELS_BYTES && (uid === undefined || stat.uid === uid) ? readFileSync(fd, "utf8") : null;
  } catch { return null; }
  finally { closeSync(fd); }
}

function paidModel(agent: string, v: unknown): PaidModel | undefined {
  if (!record(v) || !whole(v.ms, 60_000) || v.ms > LONGEST_JOB_MS || (v.effort !== undefined && typeof v.effort !== "string")) return undefined;
  const entry = JSON.stringify({ agent, ...v });
  if (agent === "core") return only(v, "effort", "ms") ? { jobMs: v.ms, entry } : undefined;
  const { first, least, model } = v;
  if (!only(v, "model", "effort", "first", "least", "ms") || !record(model) || typeof model.id !== "string" || !isPrice(first) ||
      (least !== undefined && !isPrice(least))) return undefined;
  return { firstCall: first, ...(least !== undefined && { leastCall: least }), jobMs: v.ms, entry };
}

/** What the host's file says for each agent. Nothing when it cannot be read. */
function readModels(path: string): { agents: Record<string, unknown>; core?: unknown } | undefined {
  try {
    const data: unknown = JSON.parse(ownText(path) ?? "");
    return record(data) && only(data, "version", "agents", "core") && data.version === 1 && record(data.agents) ? { agents: data.agents, core: data.core } : undefined;
  } catch { return undefined; }
}

/**
 * What a claim's rounds run on, from its spend ledger. Undefined: a claim from before claims said so. Null: nobody can
 * say, so no round of it starts.
 */
export function claimPaidModel(ledger: string): PaidModel | null | undefined {
  const text = ownText(join(ledger, "model"));
  if (text === undefined) return undefined;
  try {
    const { agent, ...entry } = JSON.parse(text ?? "") as Record<string, unknown>;
    return typeof agent === "string" ? paidModel(agent, entry) ?? null : null;
  } catch { return null; }
}

/**
 * A round of this claim ran before claims said what they run on. The host does the others on the model that its agent had
 * then, whatever was chosen since, and holds them to their money. Its price is not in the host's file.
 */
export function ranUnnamed(ledger: string): boolean {
  try { return claimPaidModel(ledger) === undefined && readdirSync(ledger).some(name => /^(?:-1|[0-2])$/.test(name)); }
  catch { return false; }
}

export interface LiveRoom {
  setting: string;
  keyStore: string;
  coreCandidates: readonly string[];
  baseFiles: readonly string[];
  agentFiles: readonly string[];
  /** The host's file with each agent's model, its price and its time. Without it no connected agent takes a job. */
  models?: string;
  codexFiles?: readonly string[];
  acpFiles?: readonly string[];
  /** `needsExpiry`: its login ends at the envelope's `validUntil`. The host renews it while it checks the room. */
  acpAgents?: Record<string, { needsExpiry?: boolean }>;
  piFiles?: readonly string[];
  piAgents?: readonly string[];
  generationFiles?: readonly string[];
  managedSettingsRoot?: string;
}
export interface RoomSelection {
  agent: string;
  /** What the next job runs on. Undefined for a connected agent: nobody knows its price, so it takes no job. */
  model?: PaidModel;
  needsExpiry?: boolean;
  /** Not part of `ready`: the room's check renews a login that ended. */
  validUntil?: number;
  identity?: string;
  ready: boolean;
  /** Ready for a job in hand: that the account does not have the model chosen for the next one says nothing about it. */
  heldReady?: boolean;
  coreCommand: string | null;
  generation: string;
  /** The generation without the model: a job in hand keeps the one it was taken for. */
  heldGeneration?: string;
}

function file(path: string) {
  try {
    const link = lstatSync(path, { bigint: true });
    const stat = link.isSymbolicLink()
      ? statSync(path, { bigint: true })
      : link;
    return {
      regular: stat.isFile(),
      id: [
        link.ino,
        link.ctimeNs,
        stat.dev,
        stat.ino,
        stat.ctimeNs,
        stat.mode,
        stat.size,
      ].join("/"),
    };
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      (error as NodeJS.ErrnoException).code !== "ENOTDIR"
    )
      throw error;
    return { regular: false, id: "missing" };
  }
}

function entryPoint(argv: readonly string[]): string | undefined {
  const command = basename(argv[0] ?? "");
  if (!/^(?:node|nodejs|python[\d.]*|bash|sh|electron)(?:\.exe)?$/i.test(command))
    return ["job","peer-job"].includes(argv[2] ?? "") ? argv[1] : undefined;
  const name = command.toLowerCase().replace(/\.exe$/, "");
  const node = ["node","nodejs","electron"].includes(name);
  const python = name.startsWith("python");
  const inline = node ? ["-e","--eval"] : ["-c"];
  const flags = node ? ["--no-warnings","--no-deprecation","--trace-warnings","--unhandled-rejections=strict","--enable-source-maps"] :
    python ? ["-u","-B","-E","-I","-s","-S","-O"] : ["-e","-u","-x","--noprofile","--norc"];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") return argv[i+1] ?? "";
    if (!arg.startsWith("-")) return arg;
    if (inline.includes(arg)) return argv[i+1] ? undefined : "";
    if (node && arg === "--disable-warning") {
      if (!argv[++i] || argv[i]!.startsWith("-")) return "";
    } else if (!flags.includes(arg)) return "";
  }
  return "";
}

export function privateProcessing(argv:readonly string[],agent:string): string | undefined {
  if (argv[2] !== "job" || !argv[3] || !isAbsolute(argv[3])) return undefined;
  const slot=argv[3].replaceAll("{agent}",agent)+".processing.json";
  try {
    const data=JSON.parse(readFileSync(slot,"utf8"));
    const name=/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;
    if (data.version === 1 && Object.keys(data).sort().join() === "model,provider,version" &&
        typeof data.provider === "string" && name.test(data.provider) && typeof data.model === "string" && name.test(data.model))
      return JSON.stringify([file(slot).id,data.provider,data.model]);
  } catch {}
  return "unavailable";
}

export function checkNamedProgram(argv: readonly string[]) {
  const command = argv[0];
  if (!command || !executablePath(command))
    throw new ExecutorCapabilityError("The named job program is unavailable.");
  const script = entryPoint(argv);
  if (script === undefined) return;
  try {
    if (!isAbsolute(script) || !statSync(script).isFile()) throw new Error();
    accessSync(script, constants.R_OK);
  } catch {
    throw new ExecutorCapabilityError("The named job script is unavailable.");
  }
}

// Named executors own their program, script and readiness command independently of the default.
export function commandGeneration(
  argv: readonly string[],
  probe: readonly string[] = [],
): string {
  const commands = [argv,probe].flatMap(parts => {
    if (!parts[0]) return [];
    const script = entryPoint(parts);
    return [executablePath(parts[0]) ?? parts[0], ...(script && isAbsolute(script) ? [script] : [])];
  });
  // The paired executor authenticates with this profile. Only its file identity is needed.
  if (probe[2] === "peer-ready" && probe[3] && isAbsolute(probe[3])) commands.push(probe[3]);
  return JSON.stringify(commands.map(file));
}

export function liveRoomSelection(room: LiveRoom): () => RoomSelection {
  if (
    ![
      room.setting,
      room.keyStore,
      ...room.coreCandidates,
      ...room.baseFiles,
      ...room.agentFiles,
      ...(room.codexFiles ?? []),
      ...(room.acpFiles ?? []),
      ...(room.piFiles ?? []),
      ...(room.models === undefined ? [] : [room.models]),
      ...(room.generationFiles ?? []),
      ...(room.managedSettingsRoot ? [room.managedSettingsRoot] : []),
    ].every((p) => typeof p === "string" && isAbsolute(p)) ||
    !room.baseFiles.length ||
    !room.agentFiles.length ||
    (!!room.acpAgents !== !!room.acpFiles?.length) ||
    (!!room.piAgents !== !!room.piFiles?.length) ||
    (room.piAgents ?? []).some(id => typeof id !== "string" || Object.hasOwn(room.acpAgents ?? {}, id))
  )
    throw new Error("Invalid job room paths.");
  // Read again only when the file is another one. The host replaces it whole.
  let models: { id: string; read: ReturnType<typeof readModels> } | undefined;
  const modelOf = (agent: string): PaidModel | undefined => {
    if (room.models === undefined) return undefined;
    const { id } = file(room.models);
    if (models?.id !== id) models = { id, read: readModels(room.models) };
    return paidModel(agent, agent === "core" ? models.read?.core : Object.hasOwn(models.read?.agents ?? {}, agent) ? models.read!.agents[agent] : undefined);
  };
  return () => {
    const slot = file(room.setting);
    const base = room.baseFiles.map(file),
      commands = room.coreCandidates.map(file);
    const coreCommand =
      room.coreCandidates.find((p, i) => {
        if (!commands[i]?.regular) return false;
        try {
          accessSync(p, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }) ?? null;
    let profile: unknown = "claude-code";
    let validUntil: unknown;
    let version: unknown;
    let tag: unknown;
    let validSlot = slot.regular;
    // Desktop seals the login and owns this envelope. Only its public choice enters the wallet.
    if (slot.regular && (room.acpAgents || room.piAgents || room.codexFiles !== undefined)) {
      try {
        if (statSync(room.setting).size > 65536) throw new Error();
        const envelope = JSON.parse(readFileSync(room.setting, "utf8"));
        profile = envelope.agent;
        version = envelope.version;
        tag = envelope.tag;
        validUntil = envelope.validUntil;
      } catch { profile = null; }
    }
    let agent: RoomSelection["agent"] = slot.id === "missing" ? "core" : "claude-code";
    let planVersion: string | undefined;
    let planTag: string | undefined;
    if (agent !== "core" && profile !== "claude-code") {
      if (room.codexFiles !== undefined && (profile === "codex-api" || profile === "codex-plan")) {
        agent = profile;
        if (profile === "codex-plan" && typeof version === "string" && /^[a-f0-9]{64}$/.test(version)) {
          planVersion = version;
          planTag = typeof tag === "string" ? tag : undefined;
        }
      } else if (typeof profile === "string" && room.piAgents?.includes(profile)) agent = "pi";
      else if (room.acpAgents) agent = "acp";
      else validSlot = false;
    }
    const named = agent === "acp" || agent === "pi";
    const known = typeof profile === "string" && (agent === "pi" || (agent === "acp" && Object.hasOwn(room.acpAgents!, profile)));
    const needsExpiry = agent === "acp" && known && room.acpAgents![profile as string]?.needsExpiry === true;
    const identity = known && typeof version === "string" && /^[a-f0-9]{64}$/.test(version)
      ? agent + ":" + profile + ":" + version : undefined;
    const model = modelOf(named ? (known ? profile as string : "") : agent);
    let retryAt = 0;
    let entitled = true;
    if (identity) {
      const marker = join(dirname(room.setting), ".paid-agent-entitlement." + profile + "." + version);
      if (file(marker).regular) {
        retryAt = Number(readFileSync(marker, "utf8"));
        entitled = Number.isSafeInteger(retryAt) && Date.now() >= retryAt;
      }
    }
    const agentFiles = (agent === "codex-api" || agent === "codex-plan" ? room.codexFiles ?? [] :
      agent === "pi" ? room.piFiles ?? [] : agent === "acp" ? room.acpFiles ?? [] : room.agentFiles).map(file);
    const epochPath = room.setting + ".epoch";
    const epoch = file(epochPath).regular
      ? readFileSync(epochPath, "utf8")
      : "legacy";
    const keysEpochPath = room.keyStore + ".epoch";
    const keysEpoch = file(keysEpochPath).regular
      ? readFileSync(keysEpochPath, "utf8")
      : "legacy";
    const keysStable =
      agent !== "core" ||
      keysEpoch === "legacy" ||
      /^[0-9a-f-]{36}$/.test(keysEpoch);
    let managed = false;
    if (room.managedSettingsRoot) {
      try {
        const config = join(room.managedSettingsRoot,"config.toml");
        const drop = join(room.managedSettingsRoot,"config.d");
        const occupied = (path: string) => {
          try { return lstatSync(path); }
          catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
        };
        const directory = occupied(drop);
        managed = !!occupied(config) || !!directory && (!directory.isDirectory() || readdirSync(drop).length > 0);
      } catch { managed = true; }
    }
    const works =
      !managed && keysStable &&
      (epoch === "legacy" || /^[0-9a-f-]{36}$/.test(epoch)) &&
      base.every((f) => f.regular) &&
      (agent === "core"
        ? !!coreCommand
        : validSlot && agentFiles.length > 0 && agentFiles.every((f) => f.regular) && (!named || !!identity));
    let refusals: string[] = [];
    if (slot.regular)
      refusals = readdirSync(dirname(room.setting))
        .filter((n) => {
          if (/^\.paid-agent-(denied|refused)\./.test(n))
            return !planVersion || n === ".paid-agent-denied.unidentified" || n === ".paid-agent-refused." + planVersion || n === ".paid-agent-denied." + planTag;
          if (!/^\.paid-agent-claim\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(n)) return false;
          if (planVersion && !n.startsWith(".paid-agent-claim." + planTag + ".")) return false;
          const marker = readFileSync(join(dirname(room.setting),n),"utf8");
          if (!isAbsolute(marker)) return true;
          if (!file(marker).regular) return false;
          if (!planVersion) return true;
          const denied = readFileSync(marker,"utf8");
          return !/^[a-f0-9]{64}$/.test(denied) || denied === planTag;
        })
        .sort();
    // The host writes a login that was renewed into the same envelope, within its version. A job in hand goes on.
    const heldGeneration = JSON.stringify([
      epoch,
      keysEpoch,
      managed,
      refusals,
      typeof version === "string" && /^[a-f0-9]{64}$/.test(version) ? version : slot.id,
      file(room.keyStore).id,
      coreCommand,
      commands,
      base,
      agentFiles,
      room.generationFiles?.map(file),
      ...(agent === "pi" ? [profile] : []),
    ]);
    // A new job is taken on the very login that was checked, except where the check itself renews it.
    // Whether the account has the chosen model says nothing about the one of a job in hand.
    const generation = JSON.stringify([heldGeneration, entitled, retryAt, model?.entry ?? null, ...(planVersion || (needsExpiry && identity) ? [] : [slot.id])]);
    const refused = refusals.includes(".paid-agent-denied.unidentified") || refusals.includes(".paid-agent-refused." + version) || (typeof tag === "string" && /^[a-f0-9]{64}$/.test(tag) &&
      (refusals.includes(".paid-agent-denied." + tag) || refusals.some(n => n.startsWith(".paid-agent-claim." + tag + "."))));
    const heldReady = works && !refused && !file(join(dirname(room.setting),".paid-agent-clearing")).regular;
    return { agent, ready:heldReady && entitled, heldReady, coreCommand, generation, heldGeneration,
      ...(model && {model}), ...(identity && {identity}), ...(needsExpiry && {needsExpiry}), ...(needsExpiry && typeof validUntil === "number" && {validUntil}) };
  };
}

/** Tells the room's check that this wallet goes by the chosen model's price and time (`LiveRoom.models`). Also a capability. */
export const MODEL_ADMISSION = "room-model-admission-v1";

/** `ledger`: of the claim in hand that the check is for. The model it was taken for counts, not the one chosen since. */
export function admissionArgs(argv: readonly string[], selection?: RoomSelection, ledger?: string): string[] {
  if (argv[2] !== "self-test" || selection === undefined) return [];
  return [...(selection.agent !== "core" ? [MODEL_ADMISSION] : []), ...(ledger !== undefined ? ["claim:" + ledger] : [])];
}
