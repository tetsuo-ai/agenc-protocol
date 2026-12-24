import type { FirstCallPrice, PaidModel } from "../src/room-selection.js";

/** A model as the host writes it down: what its first call can cost, and how long a job may take. */
export const paidModel = (firstCall: FirstCallPrice, jobMs = 13 * 60_000): PaidModel => ({ firstCall, jobMs, entry: JSON.stringify({ firstCall, jobMs }) });

/** 3.7 cents for a first call, and a cent for each 5,000 bytes of the job's text. */
export const SMALL = paidModel({ baseTicks: 369_970_000, inputTicksPerByte: 20_000 });
/** 0.35 cents, and a cent for each 12,000 bytes. */
export const TINY = paidModel({ baseTicks: 34_992_000, inputTicksPerByte: 8_250 });
/** 4.2 cents, and a cent for each 12,000 bytes. */
export const PLAN = paidModel({ baseTicks: 418_272_000, inputTicksPerByte: 8_250 });
/** 6 dollars for each call, whatever the job says. */
export const WHOLE = paidModel({ baseTicks: 60_000_000_000, inputTicksPerByte: 0 });
