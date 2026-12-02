import {
  createNoopSigner,
  getPublicKeyFromAddress,
  verifySignature,
  type Address,
  type ReadonlyUint8Array,
  type SignatureBytes,
  type TransactionPartialSigner,
} from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS,
  facade,
  findRequiredFilesVerifiersPda,
  getRequiredFilesVerifiersDecoder,
  type Task,
} from "@tetsuo-ai/marketplace-sdk";
import type { WorkerContext } from "./runtime.js";

/** A host capability. The worker sends unsigned message bytes after the delivery is uploaded. */
export interface RequiredFilesVerifier {
  address: Address;
  acceptsSpec(spec: Record<string, unknown>): boolean;
  signSubmission(message: ReadonlyUint8Array, signal?: AbortSignal): Promise<Uint8Array>;
}

export async function verifierForTask(ctx: WorkerContext, task: Task) {
  const verifier = ctx.requiredFilesVerifier;
  if (!verifier || verifier.address === "11111111111111111111111111111111" || !ctx.config.resultUploader || verifier.address === task.creator || verifier.address === ctx.signer.address) {
    return null;
  }
  const [pda] = await findRequiredFilesVerifiersPda();
  const raw = ctx.readAccountInfo && await ctx.readAccountInfo(pda);
  if (ctx.readAccountInfo && (!raw || raw.owner !== AGENC_COORDINATION_PROGRAM_ADDRESS || raw.executable)) return null;
  const bytes = raw ? raw.data : await ctx.readAccount(pda);
  if (!bytes) return null;
  const config = getRequiredFilesVerifiersDecoder().decode(bytes);
  return config.primary === verifier.address || config.backup === verifier.address ? verifier : null;
}

export async function requiredFilesSigner(ctx: WorkerContext, task: Task, simulation: boolean): Promise<TransactionPartialSigner | undefined> {
  if (!facade.requiresVerifiedFiles(task)) return undefined;
  const verifier = await verifierForTask(ctx, task);
  if (!verifier) throw new Error("The marketplace's required-file verifier is unavailable.");
  if (simulation) return createNoopSigner(verifier.address);
  const key = await getPublicKeyFromAddress(verifier.address);
  return {
    address: verifier.address,
    async signTransactions(transactions, { abortSignal } = {}) {
      return Promise.all(transactions.map(async transaction => {
        const signature = await verifier.signSubmission(transaction.messageBytes, abortSignal ?? ctx.signal);
        if (signature.length !== 64 || !await verifySignature(key, signature as SignatureBytes, transaction.messageBytes)) {
          throw new Error("The required-file verifier did not sign this delivery.");
        }
        return { [verifier.address]: signature as SignatureBytes };
      }));
    },
  };
}
