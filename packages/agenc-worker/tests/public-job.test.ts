import {expect,it} from "vitest";
import {TaskType, values, type Task} from "@tetsuo-ai/marketplace-sdk";
import {requiresExtraRoom} from "../src/public-job.js";
// The envelope agenc.ag served for a $0.50 limerick posted from Desktop on mainnet (2026-12-02).
import hosted from "./fixtures/hosted-limerick-brief.json";

const ordinary={taskType:TaskType.Exclusive,requiredCapabilities:1n} as Task;
const brief={schemaVersion:1,kind:"agenc.marketplace.jobSpec",title:"Copy edit",instructions:"Return the text.",
  acceptanceCriteria:[],constraints:null,attachments:[],context:{},custom:null,execution:{sandbox:"default"}};

it("accepts the ordinary hosted public brief",()=>{
  expect(requiresExtraRoom(ordinary,brief)).toBe(false);
});
it.each([{attachments:[{}]},{unknown:true},{custom:{service:"special"}},{execution:{sandbox:"custom"}}])("holds extra public requirements",extra=>{
  expect(requiresExtraRoom(ordinary,{...brief,...extra})).toBe(true);
});
it.each([undefined,null,{},{sandbox:"default"}])("accepts the default room when the execution is %j",execution=>{
  expect(requiresExtraRoom(ordinary,{...brief,execution})).toBe(false);
});

// Every brief agenc.ag publishes carries the kit's standard execution plan.
type Plan=Record<string,any>;
const published=()=>JSON.parse(values.canonicalJobSpecJson(hosted.payload)) as Record<string,unknown>&{execution:Plan};

it("accepts the standard plan of a brief agenc.ag published",async()=>{
  // The worker checks the verified payload: the same bytes the task pins on chain.
  expect((await values.canonicalJobSpecHash(hosted.payload)).hex).toBe(hosted.integrity.payloadHash);
  expect(requiresExtraRoom(ordinary,published())).toBe(false);
});
it.each<[string,(plan:Plan)=>void]>([
  ["fewer tool groups",plan=>{plan.sandbox.allowedToolGroups=["filesystem.read"];}],
  ["no signer requests",plan=>{plan.signerRequests=[];}],
  ["other outputs and review words",plan=>{plan.outputs=[];plan.acceptanceCriteria=[];}],
])("accepts the standard plan with %s",(_,change)=>{
  const spec=published();
  change(spec.execution);
  expect(requiresExtraRoom(ordinary,spec)).toBe(false);
});
it.each<[string,(plan:Plan)=>void]>([
  ["another plan version",plan=>{plan.planVersion=2;}],
  ["no plan version",plan=>{delete plan.planVersion;}],
  ["a wallet",plan=>{plan.sandbox.requiresWallet=true;}],
  ["a signer",plan=>{plan.sandbox.requiresSigner=true;}],
  ["secrets",plan=>{plan.sandbox.environment.secretsAllowed=true;}],
  ["an environment variable",plan=>{plan.sandbox.environment.allowedEnv=["TMPDIR"];}],
  ["another tool group",plan=>{plan.sandbox.allowedToolGroups.push("shell.unsafe");}],
  ["a wallet tool group",plan=>{plan.sandbox.allowedToolGroups=["wallet"];}],
  ["no forbidden tool groups",plan=>{delete plan.sandbox.forbiddenToolGroups;}],
  ["another work kind",plan=>{plan.sandbox.workKind="read_write_files_with_wallet";}],
  ["an input",plan=>{plan.inputs=[{id:"input.1",kind:"uri",required:true,uri:"https://example.com/data.csv"}];}],
  ["a network rule",plan=>{plan.networkPolicy=[{id:"network.1",allowRemote:true,allowedProtocols:["https"],
    allowedHosts:["example.com"],allowedMethods:["GET"],maxBytes:1024,sendCredentials:false,blockPrivateNetworks:true}];}],
  ["a signer request that authorizes",plan=>{plan.signerRequests[1].authorizes=true;}],
  ["a signer request without its answer",plan=>{delete plan.signerRequests[0].authorizes;}],
  ["an unknown plan key",plan=>{plan.secrets=[];}],
  ["an unknown sandbox key",plan=>{plan.sandbox.image="custom";}],
  ["an unknown environment key",plan=>{plan.sandbox.environment.secretRefs=["vault"];}],
  ["a named sandbox",plan=>{plan.sandbox="default";}],
  ["no sandbox",plan=>{delete plan.sandbox;}],
])("holds a plan with %s",(_,change)=>{
  const spec=published();
  change(spec.execution);
  expect(requiresExtraRoom(ordinary,spec)).toBe(true);
});
