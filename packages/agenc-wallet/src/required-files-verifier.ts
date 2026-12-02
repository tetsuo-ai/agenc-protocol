import {
  createNoopSigner,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  signBytes,
  unwrapOption,
  type KeyPairSigner,
} from "@solana/kit";
import { fetchAndVerifyJobSpec, type RequiredFilesVerifier } from "@tetsuo-ai/agenc-worker";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, COMPUTE_BUDGET_PROGRAM_ADDRESS, facade, getSubmitTaskResultInstructionDataDecoder,
  lighthouse,
} from "@tetsuo-ai/marketplace-sdk";
import type { Chain } from "./chain.js";
import { hasRequiredFileAgreement, outputAgreementFromSpec } from "./client/job-exchange.js";
import { verifyRequiredPublicFiles } from "./delivery-evidence.js";
import { WalletError } from "./errors.js";
import { readAgent, readRequiredFilesVerifiers, readTask } from "./market.js";
import { privateRequirementFromSpec } from "./private-inputs.js";
import type { MarketServices } from "./services.js";

const refuse = (): never => { throw new WalletError("NOT_ALLOWED", "The verifier can only sign a protected delivery."); };

/**
 * Check and sign only an exact, public submit instruction. The verifier is a
 * readonly cosigner. It never receives the worker's signature or submits a transaction.
 * A hosted adapter must connect this logic to a trusted chain and retained file store.
 */
export function createRequiredFilesVerifier(chain: Chain, services: MarketServices, signer: KeyPairSigner): RequiredFilesVerifier {
  return {
    address: signer.address,
    acceptsSpec: hasRequiredFileAgreement,
    async signSubmission(message, signal) {
      signal?.throwIfAborted();
      if (message.length > 1103) return refuse(); // 1,232 minus two signatures and their count.
      const bytes = Uint8Array.from(message);
      const decoded = getCompiledTransactionMessageDecoder().decode(bytes);
      if (decoded.version !== 0 || decoded.addressTableLookups?.length ||
          !Buffer.from(getCompiledTransactionMessageEncoder().encode(decoded)).equals(bytes)) return refuse();
      const { header, instructions, staticAccounts } = decoded;
      const [payer, verifier] = staticAccounts;
      if (!payer || verifier !== signer.address || header.numSignerAccounts !== 2 ||
          header.numReadonlySignerAccounts !== 1 || new Set(staticAccounts).size !== staticAccounts.length) return refuse();

      const submit = instructions.at(-1);
      if (!submit?.data || !submit.accountIndices || staticAccounts[submit.programAddressIndex] !== AGENC_COORDINATION_PROGRAM_ADDRESS) return refuse();
      for (const prefix of instructions.slice(0, -1)) {
        const program = staticAccounts[prefix.programAddressIndex];
        if (program === COMPUTE_BUDGET_PROGRAM_ADDRESS && !prefix.accountIndices?.length) continue;
        if (program === lighthouse.LIGHTHOUSE && prefix.accountIndices?.length === 1 && prefix.accountIndices[0]! >= 2) continue;
        return refuse();
      }
      const accounts = submit.accountIndices.map(index => staticAccounts[index]);
      const [task] = accounts;
      const worker = accounts[5];
      if (!task || !worker) return refuse();
      const parsed = getSubmitTaskResultInstructionDataDecoder().decode(submit.data);
      const resultData = unwrapOption(parsed.resultData);
      const proofHash = Uint8Array.from(parsed.proofHash);
      const proofHashHex = Buffer.from(proofHash).toString("hex");
      if (!resultData || !Buffer.from(resultData).equals(Buffer.from(proofHashHex))) return refuse();
      const expected = await facade.submitTaskResult({
        task, worker, authority: createNoopSigner(payer), proofHash, resultData: Uint8Array.from(resultData),
        requiredFilesVerifier: createNoopSigner(verifier),
      });
      if (!Buffer.from(expected.data).equals(Uint8Array.from(submit.data)) ||
          accounts.length !== expected.accounts.length ||
          expected.accounts.some((meta, index) => meta.address !== accounts[index])) return refuse();

      const [policy, workerAccount, taskAccount] = await Promise.all([
        readRequiredFilesVerifiers(chain), readAgent(chain, worker), readTask(chain, task),
      ]);
      if (!policy || (policy.primary !== verifier && policy.backup !== verifier) ||
          workerAccount?.authority !== payer || !taskAccount || taskAccount.creator === verifier ||
          !facade.requiresVerifiedFiles(taskAccount)) return refuse();
      const spec = await fetchAndVerifyJobSpec({
        task, readAccount: key => chain.readAccount(key),
        ...(services.resolveAgencUri && { resolveAgencUri: services.resolveAgencUri }),
      });
      const terms = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(spec.content));
      const agreement = outputAgreementFromSpec(terms);
      if (!agreement || privateRequirementFromSpec(terms) || (!agreement.requiredFiles.length && agreement.allowTextOnly)) return refuse();
      await verifyRequiredPublicFiles(services, proofHashHex, Uint8Array.from(resultData), agreement);
      signal?.throwIfAborted();
      return Uint8Array.from(await signBytes(signer.keyPair.privateKey, bytes));
    },
  };
}
