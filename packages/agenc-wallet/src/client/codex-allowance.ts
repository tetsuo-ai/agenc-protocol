// Amounts are in fortieths of a microdollar. Keep integer rates on both sides of admission.
// The rate is the reviewed gpt-5.4-mini price: $0.75 in, $0.075 cached and $4.50 out per million tokens. A ChatGPT
// plan's models (gpt-6-luna, gpt-5.6-luna) have no reviewed rate, so they are metered at this one, never a lower one.
export const CODEX_PRICE = { cent: 400_000, input: 30, cached: 3, output: 180 };
export const CODEX_CAP = { tokens: 1_000_000, calls: 64, input: 272_000, output: 128_000 };
export const CODEX_ENVELOPE_BYTES = 4096;
export const CODEX_MIN_OUTPUT = 16;
/**
 * A ChatGPT plan call's answer ceiling, reasoning included: the API key's per-call ceiling. The plan's route takes no
 * output limit, so the host proxy reserves this much for every plan call and ends the job, keeping the whole
 * reservation, when the plan reports more.
 */
export const CODEX_PLAN_OUTPUT = 8192;
/**
 * Input a plan call may carry beyond its request's byte bound. The plan's route counts nothing before a call and renders
 * the request itself, so each plan call also reserves this many tokens for what the route adds.
 */
export const CODEX_PLAN_INPUT_MARGIN = 2048;

export function codexInputBound(bytes: number): number {
  return Math.min(CODEX_CAP.input, Math.ceil(bytes * 1.1) + 64);
}

/** The input a plan call reserves for a request of `bytes`, priced from the request the host proxy actually sends. */
export function codexPlanInputBound(bytes: number): number {
  return Math.min(CODEX_CAP.input, codexInputBound(bytes) + CODEX_PLAN_INPUT_MARGIN);
}

export function codexMinimum(plan: boolean, promptBytes: number, file: boolean) {
  const calls = file ? 2 : 1;
  const firstBytes = promptBytes + CODEX_ENVELOPE_BYTES;
  const bound = plan ? codexPlanInputBound : codexInputBound;
  const input = bound(firstBytes) + (file ? bound(firstBytes + CODEX_ENVELOPE_BYTES) : 0);
  const output = calls * (plan ? CODEX_PLAN_OUTPUT : CODEX_MIN_OUTPUT);
  return { calls, tokens: input + output, units: input * CODEX_PRICE.input + output * CODEX_PRICE.output };
}
