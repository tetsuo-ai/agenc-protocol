import type { Address } from "@solana/kit";
import { getTaskEncoder, lighthouse, type Task } from "@tetsuo-ai/marketplace-sdk";

// Revision 9 increments this generation on every claim, including contests.
// The reserved bytes precede the referrer and its fee in the Borsh layout.
export function taskClaimGeneration(task: Task): string {
  return Buffer.from(task.reserved).readBigUInt64LE(3).toString();
}

export function assertTaskClaimGeneration(address: Address, task: Task) {
  const offset = getTaskEncoder().encode(task).length - 32 - 2 - 16 + 3;
  return lighthouse.assertBytes(address, offset, Uint8Array.from(task.reserved).slice(3, 11));
}
