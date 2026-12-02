import {
  getConfigureRequiredFilesVerifiersInstructionAsync,
  getEnableRequiredFilesInstructionAsync,
  type ConfigureRequiredFilesVerifiersAsyncInput,
  type EnableRequiredFilesAsyncInput,
  type Task,
  type TaskSubmission,
} from "../generated/index.js";
import { canonicalizeFacadeInputSignerFields } from "../client/signer-identity.js";
import { snapshotFixedBytes } from "../values/fixed-bytes.js";
import { appendMultisigSignerMetas, snapshotMultisigFacadeInput } from "./wire.js";
import type { MultisigSignersInput } from "./governance.js";

/** Carved in place. Zero is the original settlement policy. */
export function requiresVerifiedFiles(task: Pick<Task, "reserved">): boolean {
  return task.reserved[14] === 1;
}

export function submissionFilesVerified(submission: Pick<TaskSubmission, "reserved">): boolean {
  return submission.reserved[3] === 1;
}

export async function configureRequiredFilesVerifiers(
  input: ConfigureRequiredFilesVerifiersAsyncInput & MultisigSignersInput,
) {
  const { generatedInput, multisigSigners } = snapshotMultisigFacadeInput(input, ["authority"]);
  return appendMultisigSignerMetas(
    await getConfigureRequiredFilesVerifiersInstructionAsync(generatedInput),
    multisigSigners,
  );
}

/** Append to the same transaction that pins the published specification. */
export async function enableRequiredFiles(input: EnableRequiredFilesAsyncInput) {
  const stable = canonicalizeFacadeInputSignerFields(input, ["creator"]);
  return getEnableRequiredFilesInstructionAsync({
    ...stable,
    jobSpecHash: snapshotFixedBytes(stable.jobSpecHash, 32, "enableRequiredFiles: jobSpecHash"),
  });
}
