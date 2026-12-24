import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, existsSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSignatureJournal } from "../src/claim-admission.js";
import { enrollClaimBudget, pinClaim, pinClaimModel, spendClaimRound, unspentClaim } from "../src/revision-budget.js";
const dirs: string[] = [];
const root = () => { const dir=mkdtempSync(join(tmpdir(),"claim-upgrade-")); dirs.push(dir); return dir; };
afterEach(()=>{for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true});});
it("holds an empty 0.1.16 claim across enrollment and worker restore",()=>{
  const dir=root(); mkdirSync(join(dir,"seller-claim"));
  const journal=claimSignatureJournal(dir,"seller","task","claim");
  expect(journal.exists()).toBe(true);
  enrollClaimBudget(dir,"seller" as never,"claim" as never);
  expect(()=>journal.reserve()).toThrow();
});
it("publishes no reservation if the initial zero receipt cannot be flushed",()=>{
  const dir=root(), claim=join(dir,"seller-claim");
  enrollClaimBudget(dir,"seller" as never,"claim" as never);
  mkdirSync(join(claim,"0.usage"));
  expect(()=>spendClaimRound(dir,"seller" as never,"claim" as never,0,10)).toThrow();
  expect(existsSync(join(claim,"0"))).toBe(false);
});

it("recovers a matching zero receipt after the reserving process exited",()=>{
  const dir=root(), claim=join(dir,"seller-claim");
  enrollClaimBudget(dir,"seller" as never,"claim" as never);
  writeFileSync(join(claim,".reserving"),"");
  writeFileSync(join(claim,"0.usage"),JSON.stringify({reservedCents:10,costUsd:0}));
  const reserve=(cents:number)=>spendClaimRound(dir,"seller" as never,"claim" as never,0,cents);
  expect(()=>reserve(11)).toThrow();
  expect(readFileSync(reserve(10),"utf8")).toBe("10");
  expect(()=>reserve(10)).toThrow();
});

it("keeps a live reservation exclusive and recovers it when its owner exits",async()=>{
  const dir=root(), claim=join(dir,"seller-claim");
  enrollClaimBudget(dir,"seller" as never,"claim" as never);
  const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {acquireStateLock} from "./src/state.ts";
    import {writeFileSync} from "node:fs";
    acquireStateLock(process.argv[1]);
    writeFileSync(process.argv[1]+"/0.usage",JSON.stringify({reservedCents:10,costUsd:0}),{flush:true});
    process.stdout.write("ready");setInterval(()=>{},1000);
  `,claim],{stdio:["ignore","pipe","inherit"]});
  const exited=once(child,"exit");
  try {
    await once(child.stdout,"data");
    expect(()=>spendClaimRound(dir,"seller" as never,"claim" as never,0,10)).toThrow();
  } finally { child.kill("SIGKILL"); await exited; }
  expect(readFileSync(spendClaimRound(dir,"seller" as never,"claim" as never,0,10),"utf8")).toBe("10");
});

it("lets a claim that can never land be signed again, and only one that ran nothing (0.1.23)", () => {
  const dir = root(), claim = join(dir, "seller-claim");
  const journal = claimSignatureJournal(dir, "seller", "task", "claim");
  // A Take job's claim was reserved, pinned and signed, and its blockhash expired with no claim on chain.
  journal.reserve();
  writeFileSync(join(claim, "admission"), JSON.stringify({ executor: "core", budget: 50 }));
  journal.signed("Sig1111");
  expect(journal.clearNeverLanded("Sig2222")).toBe(false);
  expect(journal.exists()).toBe(true);
  expect(journal.clearNeverLanded("Sig1111")).toBe(true);
  expect(journal.exists()).toBe(false);
  expect(existsSync(join(claim, "admission"))).toBe(false);
  // Taken again: a new reservation, then that claim landed. A landed claim, or one whose rounds ran, is never cleared.
  journal.reserve();
  journal.signed("Sig3333");
  journal.confirmed("Sig3333");
  expect(journal.clearNeverLanded("Sig3333")).toBe(false);
  expect(journal.exists()).toBe(true);
  const other = claimSignatureJournal(dir, "seller", "task2", "claim2");
  other.reserve();
  other.signed("Sig4444");
  writeFileSync(join(dir, "seller-claim2", "0"), "10");
  expect(other.clearNeverLanded("Sig4444")).toBe(false);
  expect(other.exists()).toBe(true);
  // Nothing reserved at all: nothing to clear.
  expect(claimSignatureJournal(dir, "seller", "task3", "claim3").clearNeverLanded("Sig5555")).toBe(false);
});

it("keeps the model with the pin, and takes both away from a claim that never came to be", () => {
  const all = root(), dir = join(all, "seller-claim"), model = join(dir, "model"), journal = claimSignatureJournal(all, "seller", "task", "claim");
  const pin = (words: string) => { journal.reserve(); pinClaim(dir, "claude-code", 40); pinClaimModel(dir, words); };
  pin("first");
  expect(readFileSync(model, "utf8")).toBe("first");
  expect(statSync(model).mode & 0o777).toBe(0o600);
  journal.clearUnsigned(true);
  expect([existsSync(model), existsSync(join(dir, "admission"))]).toEqual([false, false]);
  pin("second");
  journal.signed("Sig1111");
  expect(journal.clearNeverLanded("Sig1111")).toBe(true);
  expect(existsSync(model)).toBe(false);
  // Nothing to say (a host without models): no file, and a claim without one is still a claim.
  pinClaim(dir, "claude-code", 40);
  pinClaimModel(dir, undefined);
  expect(existsSync(model)).toBe(false);
  pinClaimModel(dir, "third");
  // The record is no round and no spend.
  expect(unspentClaim(dir)).toEqual({ budget: 40 });
});

it("knows a claim that spent nothing from every other one", () => {
  const all = root(), dir = join(all, "seller-claim"), enroll = () => enrollClaimBudget(all, "seller" as never, "claim" as never);
  expect(unspentClaim(dir)).toBeNull();
  // Taken over from the marketplace: enrolled, and nothing else.
  enroll();
  expect(unspentClaim(dir)).toEqual({});
  // Admitted with a budget, and no round of it began.
  pinClaim(dir, "core", 40);
  expect(unspentClaim(dir)).toEqual({ budget: 40 });
  spendClaimRound(all, "seller" as never, "claim" as never, 0, 24);
  expect(unspentClaim(dir)).toBeNull();
  // Signed for here, but no budget is known: a claim from before budgets, or one for work by hand.
  rmSync(dir, { recursive: true });
  enroll();
  writeFileSync(join(dir, "signature-attempt"), "");
  expect(unspentClaim(dir)).toBeNull();
  pinClaim(dir, "by-hand");
  expect(unspentClaim(dir)).toBeNull();
});
