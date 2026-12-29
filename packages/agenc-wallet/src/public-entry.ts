// The owner's one decision covers exactly one metadata-only update. No general approval, service setup or standing
// limit stands in for it. Inspect the complete message both at the signer and on the way out (including sendSigned).
import { AsyncLocalStorage } from "node:async_hooks";
import { getCompiledTransactionMessageDecoder, type Address, type Transaction } from "@solana/kit";
import {
  AGENC_COORDINATION_PROGRAM_ADDRESS, COMPUTE_BUDGET_PROGRAM_ADDRESS, getUpdateAgentInstructionDataCodec, UPDATE_AGENT_DISCRIMINATOR,
} from "@tetsuo-ai/marketplace-sdk";
import { parseContact, publicContactQuestion } from "./client/public-contact.js";
import { WalletError } from "./errors.js";
import { allowsWirePriorityFee } from "./priority-fee.js";

interface Decision {
  agent: Address;
  authority: Address;
  metadataUri: string;
  signed?: Buffer;
  done?: boolean;
}
const decision = new AsyncLocalStorage<Decision>();

export async function withContactDecision<T>(agent: Address, authority: Address, metadataUri: string, send: () => Promise<T>): Promise<T> {
  if (metadataUri !== "" && !parseContact(metadataUri))
    throw new WalletError("BAD_REQUEST", "Invalid Messages name or account.");
  const yes: Decision = { agent, authority, metadataUri };
  try { return await decision.run(yes, send); }
  finally { yes.done = true; }
}

const update = getUpdateAgentInstructionDataCodec();

function decodeUpdate(data: Uint8Array) {
  try {
    const fields = update.decode(data);
    if (Buffer.from(update.encode(fields)).equals(data)) return fields;
  } catch { /* A partial update is never setup. */ }
  throw new WalletError("NOT_ALLOWED", "Market cannot read this change to the agent's public entry.");
}

export function checkAgentUpdates(tx: Transaction, phase: "sign" | "send") {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (!("instructions" in message)) throw new WalletError("NOT_ALLOWED", "Market cannot read this transaction.");
  const yes = decision.getStore();
  const questions: string[] = [];
  let hasUpdate = false;
  for (const ix of message.instructions) {
    if (message.staticAccounts[ix.programAddressIndex] !== AGENC_COORDINATION_PROGRAM_ADDRESS ||
        !UPDATE_AGENT_DISCRIMINATOR.every((byte, i) => ix.data?.[i] === byte)) continue;
    const { capabilities, status, endpoint, metadataUri } = decodeUpdate(Uint8Array.from(ix.data!));
    hasUpdate = true;
    if (endpoint.__option === "None" && metadataUri.__option === "None") continue;

    const keys = ix.accountIndices ?? [];
    const sameAgent = yes && keys.length === 2 && message.staticAccounts[keys[0]!] === yes.agent &&
      keys[1] === 0 && message.staticAccounts[0] === yes.authority;
    const sameChange = yes && metadataUri.__option === "Some" && metadataUri.value === yes.metadataUri &&
      capabilities.__option === "None" && status.__option === "None" && endpoint.__option === "None";
    // The SDK may add a capped compute budget. Every other instruction needs its own decision.
    if (yes && !yes.done && sameAgent && sameChange && message.instructions.every(step =>
      step === ix || message.staticAccounts[step.programAddressIndex] === COMPUTE_BUDGET_PROGRAM_ADDRESS) && allowsWirePriorityFee(tx)) {
      if (phase === "sign" && !yes.signed) {
        yes.signed = Buffer.from(tx.messageBytes);
        return { message, hasUpdate };
      }
      if (phase === "send" && yes.signed?.equals(Buffer.from(tx.messageBytes))) {
        yes.done = true;
        return { message, hasUpdate };
      }
    }

    if (endpoint.__option === "Some") {
      const shown = JSON.stringify(endpoint.value).replace(/[^ -~]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
      questions.push(`Change this agent's public entry to use the service address ${shown}?`);
    }
    if (metadataUri.__option === "Some") {
      const contact = parseContact(metadataUri.value);
      questions.push(contact || metadataUri.value === "" ? publicContactQuestion(contact)
        : "This would replace the agent's public entry with other text. Market cannot publish it.");
    }
  }
  if (questions.length) throw new WalletError("APPROVAL_REQUIRED", questions.join(" "));
  if (yes && !yes.done) throw new WalletError("NOT_ALLOWED", "This is not the public entry change you approved.");
  return { message, hasUpdate };
}
