import { TaskType, type Task } from "@tetsuo-ai/marketplace-sdk";

// A connected agent accepts the public brief and its agreed outputs. New room
// features need explicit adapter support before a seller can take the job.
const publicFields = new Set([
  "kind", "schemaVersion", "title", "instructions", "summary", "details", "shortDescription",
  "fullDescription", "acceptance", "acceptanceCriteria", "deliverable", "deliverables",
  "sourceListing", "constraints", "attachments", "context", "custom", "execution",
]);

// Every brief agenc.ag publishes (Desktop and kit posts alike) carries the
// standard execution plan of the kit's job-spec builder
// (buildMarketplaceJobSpecPayload): files and fetches in the default room, with
// no wallet, signer, secrets, inputs or network rules. It asks for nothing
// beyond { sandbox: "default" }. Any other plan still needs an extra room.
const planFields = new Set([
  "planVersion", "sandbox", "inputs", "outputs", "acceptanceCriteria", "forbiddenActions",
  "signerRequests", "reviewPlan", "networkPolicy", "artifactPolicy", "humanApproval",
]);
const sandboxFields = new Set([
  "workKind", "allowedToolGroups", "forbiddenToolGroups", "requiresWallet", "requiresSigner", "environment",
]);
const environmentFields = new Set(["secretsAllowed", "allowedEnv", "blockedEnvPrefixes"]);
const defaultToolGroups = new Set(["filesystem.read", "filesystem.write", "http.fetch"]);

function empty(value: unknown): boolean {
  return value == null || (typeof value === "object" && Object.keys(value).length === 0);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function only(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => fields.has(key));
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

function defaultRoomPlan(plan: Record<string, unknown>): boolean {
  const { sandbox } = plan, signerRequests = plan.signerRequests ?? [];
  if (plan.planVersion !== 1 || !only(plan, planFields) || !record(sandbox) || !only(sandbox, sandboxFields)) return false;
  const { environment } = sandbox;
  if (sandbox.workKind !== "read_write_files_no_wallet" || sandbox.requiresWallet !== false || sandbox.requiresSigner !== false ||
      !strings(sandbox.allowedToolGroups) || !sandbox.allowedToolGroups.every(group => defaultToolGroups.has(group)) ||
      !strings(sandbox.forbiddenToolGroups) || sandbox.forbiddenToolGroups.length === 0) return false;
  if (!record(environment) || !only(environment, environmentFields) || environment.secretsAllowed !== false ||
      !Array.isArray(environment.allowedEnv) || environment.allowedEnv.length > 0 || !strings(environment.blockedEnvPrefixes)) return false;
  return empty(plan.inputs) && empty(plan.networkPolicy) && Array.isArray(signerRequests) &&
    signerRequests.every(request => record(request) && request.authorizes === false);
}

export function requiresExtraRoom(task: Task, spec: Record<string, unknown>): boolean {
  if (task.taskType !== TaskType.Exclusive || task.requiredCapabilities > 1n) return true;
  if (Object.keys(spec).some(key => !publicFields.has(key))) return true;
  if (spec.kind !== undefined && spec.kind !== "agenc.marketplace.jobSpec") return true;
  if (spec.schemaVersion !== undefined && spec.schemaVersion !== 1) return true;
  if (![spec.attachments, spec.custom, spec.context, spec.constraints].every(empty)) return true;
  if (empty(spec.execution)) return false;
  const execution = spec.execution;
  if (!record(execution)) return true;
  if (Object.keys(execution).length === 1 && execution.sandbox === "default") return false;
  return !defaultRoomPlan(execution);
}
