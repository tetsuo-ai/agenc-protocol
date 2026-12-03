import { expect, it, vi } from "vitest";
import { correctChosenWork } from "../src/chosen-correction.js";
import type { WorkerContext } from "../src/runtime.js";
import { saveState } from "../src/state.js";
const s = vi.hoisted(() => ({marker:{} as any, spend:vi.fn(()=>"/fake/round")}));
vi.mock("../src/state.js",()=>({loadState:()=>({openClaim:s.marker}),saveState:vi.fn()}));
vi.mock("../src/revision-budget.js",()=>({spendClaimRound:s.spend}));
vi.mock("../src/upkeep.js",()=>({readTaskAccount:async()=>({kind:"task",task:{creator:"buyer",requiredCapabilities:1n}})}));
vi.mock("../src/chosen.js",()=>({heldWork:async()=>({task:"task",canSubmit:true,resultHash:"first",expiresAt:6000,deadline:6000,releaseWindow:null,claimAccount:"claim"})}));
it("admits the correction before charging it and passes a text result inline", async () => {
  const previous="First complete delivery.";
  s.marker={chosen:true,phase:"executed",execution:{resultHashHex:"first",resultBytesBase64:Buffer.from(previous).toString("base64")},modelBudget:{correctionCents:5,totalCents:20}};
  const signal=new AbortController().signal;
  const execute=vi.fn(async()=>({stdout:Buffer.from("Corrected delivery.")}));
  const ctx={config:{executorMode:"sandboxed",executorTimeoutMs:60000},withChosenRoom:(f:any)=>f(signal),
    checkChosenRoom:async()=>{},checkExecutionReady:async (job:any)=>{if(job.reviewFiles) throw new Error("Unsupported files.");},
    reviewRoom:{execute},modelSpendDir:"/fake",signer:{address:"seller"},executorForTask:async()=>["room"],clusterTime:async()=>1000} as unknown as WorkerContext;
  const correct=(files:any[])=>correctChosenWork(ctx,{} as never,signal,"task" as never,"first","Correct one sentence.",async()=>files,async()=>{});
  await expect(correct([{name:"file.txt",bytes:Buffer.from("review")}])).rejects.toThrow("Unsupported files");
  expect(s.spend).not.toHaveBeenCalled();
  expect(s.marker.modelBudget.correctionCents).toBe(5);
  s.marker.execution.resultBytesBase64=Buffer.alloc(240*1024,65).toString("base64");
  await expect(correct([])).rejects.toThrow();
  expect(s.spend).not.toHaveBeenCalled();
  s.marker.execution.resultBytesBase64=Buffer.from(previous).toString("base64");
  await correct([]);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({prompt:expect.stringContaining(previous)}));
  expect(s.spend).toHaveBeenCalledOnce();
});
it("counts a correction as a job program until its replacement result is saved, and ends the count when it fails", async () => {
  const fresh=()=>({chosen:true,phase:"executed",execution:{resultHashHex:"first",resultBytesBase64:Buffer.from("First.").toString("base64")},modelBudget:{correctionCents:5,totalCents:20}});
  const steps:string[]=[];
  vi.mocked(saveState).mockImplementation(((_dir:string,state:any)=>{steps.push(state.openClaim.execution.resultHashHex==="first"?"charged":"saved");}) as never);
  const signal=new AbortController().signal;
  const ctx={config:{executorMode:"sandboxed",executorTimeoutMs:60000},withChosenRoom:(f:any)=>f(signal),
    checkChosenRoom:async()=>{},checkExecutionReady:async()=>{},reviewRoom:{execute:async()=>({stdout:Buffer.from("Corrected.")})},
    modelSpendDir:"/fake",signer:{address:"seller"},executorForTask:async()=>["room"],clusterTime:async()=>1000,
    jobProgram:()=>{steps.push("counted");return ()=>{steps.push("over");};}} as unknown as WorkerContext;
  try {
    s.marker=fresh();
    await correctChosenWork(ctx,{} as never,signal,"task" as never,"first","Correct one sentence.",async()=>[],async()=>{steps.push("checked");});
    // A stop is held back until the replacement is saved: stopping between the run and the save would keep the old result.
    expect(steps).toEqual(["counted","charged","checked","saved","over"]);
    steps.length=0;
    s.marker=fresh();
    await expect(correctChosenWork(ctx,{} as never,signal,"task" as never,"first","Correct one sentence.",async()=>[],
      async()=>{throw new Error("The output is not a delivery.");})).rejects.toThrow("not a delivery");
    expect(steps).toEqual(["counted","charged","over"]);
  } finally { vi.mocked(saveState).mockReset(); }
});
