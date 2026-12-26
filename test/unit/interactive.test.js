import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { InteractionControl } from "../../src/interactive.js";

const BIN = fileURLToPath(new URL("../../bin/zcode-bridge", import.meta.url));
const FAKE = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "zcode-interactive-"));
  const home = join(root, "home"), cwd = join(root, "workspace");
  mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
  mkdirSync(cwd);
  const builtin = join(home, ".zcode", "v2", "builtin.json"), personal = join(home, ".zcode", "v2", "provider_config.json");
  writeFileSync(builtin, "{}\n"); writeFileSync(personal, "{}\n");
  // Explicit fake entry and isolated home. Refuse to run if these ever change.
  const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), ZCODE_APP: join(home, "no.app"),
    ZCODE_CLI_ENTRY: FAKE, ZCODE_BRIDGE_NODE: process.execPath,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal,
    ZCODE_DATA_BASE_DIR: home, ZCODE_BRIDGE_HOME: join(root, "registry"), FAKE_AGENT_STATE: join(root, "fake-state.json"),
  };
  const live = new Set(), outputs = [];
  function cli(args, input, expected = 0) {
    assert.equal(env.ZCODE_CLI_ENTRY, FAKE);
    return new Promise((resolve, reject) => {
      const p = execFile(BIN, args, { env, cwd, timeout: 20_000 }, (error, stdout, stderr) => {
        try {
          if (error && !Number.isInteger(error.code)) throw error;
          outputs.push(stdout, stderr);
          const doc = JSON.parse(stdout), code = error?.code ?? 0;
          if (expected === "refuse") assert.notEqual(code, 0, stdout);
          else if (expected === "race") assert.equal(doc.ok, !code);
          else assert.equal(code, expected, stdout + stderr);
          if (args[0] === "start" && !code) live.add(doc.runId);
          if (["wait", "stop"].includes(args[0]) && doc.runId) live.delete(doc.runId);
          resolve(doc);
        } catch (e) { reject(e); }
      });
      p.stdin.on("error", (e) => { if (e.code !== "EPIPE") reject(e); });
      p.stdin.end(input);
    });
  }
  t.after(async () => {
    for (const id of live) await cli(["stop", id], undefined, "race").catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  const start = (variant, ...options) => cli(["start", "interactive fixture " + variant, "--interactive", "--no-account-models", "--record-wire", "--timeout", "10", ...options]);
  async function status(id, ready = () => true) {
    const until = Date.now() + 8000;
    do {
      const current = await cli(["status", id]);
      if (ready(current)) return current;
      if (current.result) assert.fail(JSON.stringify(current));
      await sleep(20);
    } while (Date.now() < until);
    assert.fail("status did not become ready");
  }
  const privateRecords = (id) => {
    const dir = join(env.ZCODE_BRIDGE_HOME, "runs", id);
    const records = readdirSync(dir, { withFileTypes: true }).filter((file) => file.isFile()).map((file) => readFileSync(join(dir,file.name),"utf8"));
    // Live status exposes offered values, not the user's selection; wire and
    // persisted files must not store even the offered values in this fixture.
    assert.equal(records.join("\n").includes("fake-choice-red-239"), false);
    assert.equal(records.join("\n").includes("beta-choice-992"), false);
  };
  return { cli, start, status, privateRecords, memory: () => JSON.parse(readFileSync(env.FAKE_AGENT_STATE, "utf8")) };
}

test("actual CLI answers two native questions exactly once across three RPC transport IDs", async (t) => {
  const { cli, start, status, privateRecords, memory } = sandbox(t);
  const { runId } = await start("normal");
  const pending = await status(runId, (s) => s.pending?.length === 2);
  assert.equal(pending.state,"waiting_for_input");
  const [first, second] = pending.pending;
  assert.equal(first.turnId,"turn_1");
  await cli(["answer",runId,first.id],"wrong-choice","refuse");
  const replies = await Promise.all([
    cli(["answer",runId,first.id],"fake-choice-red-239","race"),
    cli(["answer",runId,first.id],"fake-choice-red-239","race"),
  ]);
  assert.equal(replies.filter((x)=>x.ok).length,1);
  assert.equal(replies.find((x)=>x.ok).status,"staged");
  assert.equal((await status(runId)).pending.length,1);
  const ack = await cli(["answer",runId,second.id],"beta-choice-992");
  assert.equal(ack.status,"submitted");
  const result = await cli(["wait",runId]);
  assert.equal(result.response,"INTERACTION_PROOF_731");
  assert.equal(result.questions.length,1);
  assert.equal(result.questions[0].resolution,"submitted");
  assert.equal(memory().prompts.length,1);
  assert.equal(memory().runtimePreferences[0].askUserQuestionAutoResolutionEnabled,false);
  await cli(["answer",runId,second.id],"beta-choice-992","refuse");
  assert.deepEqual((await status(runId)).pending,[]);
  privateRecords(runId);
});

test("approval is distinct, explicit, once; plan and MCP cannot grant", async (t) => {
  const { cli, start, status, memory } = sandbox(t);
  const { runId } = await start("approval");
  const s = await status(runId,(s)=>s.pending?.length===1);
  assert.equal(s.state,"waiting_for_approval");
  const [q]=s.pending;
  await cli(["answer",runId,q.id],"anything","refuse");
  assert.equal((await cli(["approve",runId,q.id])).status,"submitted");
  const result=await cli(["wait",runId]);
  assert.equal(result.response,"APPROVAL_PROOF_89");
  assert.equal(result.permissions.length,1);
  assert.equal(memory().permissionAnswers.filter((p)=>p.decision==="allow").length,2);
  const plan=await start("plan-mcp","--mode","plan");
  assert.equal((await cli(["wait",plan.runId])).response,"PLAN_SAFE_PROOF_37");
});

test("local deadline or completed turn withdraws pending and refuses continuation", async (t) => {
  const { cli, start, status, memory }=sandbox(t);
  const {runId}=await start("normal","--interaction-timeout","0.5");
  const live=await status(runId,(s)=>s.pending?.length===2);
  const expired=await cli(["wait",runId]);
  assert.equal(expired.response,"CANCEL_PROOF_917");
  assert.equal(expired.continuation.available,false);
  assert.equal(expired.deferredQuestions[0].resolution,"expired");
  await cli(["answer",runId,live.pending[0].id],"fake-choice-red-239","refuse");
  const second=await start("ended");
  const ended=await cli(["wait",second.runId]);
  assert.equal(ended.response,"QUESTION_ENDED_PROOF");
  assert.equal(ended.continuation.available,false);
  assert.equal(ended.deferredQuestions[0].disposition,"continuation_unavailable");
  await cli(["continue",second.runId,ended.deferredQuestions[0].id],"fake-choice-red-239","refuse");
  assert.equal(memory().prompts.length,2);
});

test("ordinary unattended behavior still supplies empty answers immediately", async (t) => {
  const { cli, memory }=sandbox(t);
  const result=await cli(["run","interactive fixture normal","--no-account-models","--timeout","5"]);
  assert.equal(result.response,"UNATTENDED_PROOF_42");
  assert.equal(result.questions[0].resolution,"auto-continued");
  assert.equal(memory().runtimePreferences[0].askUserQuestionAutoResolutionEnabled,true);
  assert.equal(memory().prompts.length,1);
});

test("business scope and expiry are retained past changing transport IDs and original deadline", async () => {
  let now=1000;
  const control=new InteractionControl({runId:"id",timeoutMs:120000,checkpoint:()=>{},emit:()=>{},now:()=>now});
  control.begin("session","turn");
  const request={sessionId:"session",requestId:"same",toolName:"AskUserQuestion",questions:[{question:"Choice?",options:[{value:"VALUE_A",label:"A"}]}]};
  let records=0;
  const a=control.request("question",request,()=>{records++;});
  let resolved=false; a.then(()=>{resolved=true;});
  const initial=control.handle({runId:"id",deadline:now+10000,command:"status"});
  const originalId=initial.pending[0].id;
  now+=59000;
  const b=control.request("question",request,()=>{records++;});
  assert.equal(control.handle({runId:"id",deadline:now+10000,command:"status"}).pending[0].id,originalId);
  now+=2000;
  const c=control.request("question",request,()=>{records++;});
  const s=control.handle({runId:"id",deadline:now+10000,command:"status"});
  assert.equal(s.pending.length,1);
  const [pending]=s.pending;
  assert.equal(pending.id,originalId); assert.equal(pending.turnId,"turn");
  await Promise.resolve(); assert.equal(resolved,false); assert.equal(records,0);
  now+=29000;
  const ack=control.handle({runId:"id",sessionId:"session",turnId:"turn",deadline:now+10000,command:"answer",opId:"op",id:pending.id,text:"VALUE_A"});
  assert.equal(ack.status,"submitted");
  assert.deepEqual(await a,{action:"accept",content:{answers:{"Choice?":"VALUE_A"}}});
  assert.deepEqual(await b,await a);
  assert.deepEqual(await c,await a);
  assert.equal(records,1);
  control.end("turn");
  control.begin("session","newturn");
  assert.deepEqual(await control.request("question",request,()=>{records++;}),{action:"cancel"});
  assert.equal(records,1);
  control.close();
});

test("conflicting same-business request cancels the original group and unverified child cannot receive an answer", async (t) => {
  const { cli, start, status, memory }=sandbox(t);
  const {runId}=await start("mutated");
  const result=await cli(["wait",runId]);
  assert.equal(result.response,"CANCEL_PROOF_917");
  assert.equal(result.deferredQuestions[0].resolution,"conflicting-reannouncement");
  assert.equal(result.continuation.available,false);
  assert.equal(memory().prompts.length,1);
  assert.deepEqual((await status(runId)).pending,[]);
});

test("scope cannot reopen on duplicate delayed turn start", async () => {
  const control=new InteractionControl({runId:"id",checkpoint:()=>{},emit:()=>{}});
  control.end("old"); // terminal before a delayed start
  control.begin("sess","old");
  control.begin("sess","old");
  const state=control.handle({runId:"id",deadline:Date.now()+10000,command:"status"});
  assert.equal(state.controlActive,false);
  assert.deepEqual(await control.request("question",{sessionId:"sess",requestId:"ask"},()=>{}),{action:"cancel"});
  control.close();
});

test("quota terminal after an interactive answer never resends the prompt", async (t) => {
  const { cli, start, status, memory }=sandbox(t);
  const { runId }=await start("quota");
  const {pending}=await status(runId,(s)=>s.pending?.length===2);
  await cli(["answer",runId,pending[0].id],"fake-choice-red-239");
  await cli(["answer",runId,pending[1].id],"beta-choice-992");
  const result=await cli(["wait",runId],undefined,1);
  assert.equal(result.state,"failed");
  assert.equal(String(result.error.code),"1308");
  assert.equal(memory().prompts.length,1);
});

test("owner exit withdraws pending and never starts a new turn", async (t) => {
  const { cli, start, status }=sandbox(t);
  const {runId}=await start("crash");
  const live=await status(runId,(s)=>s.pending?.length===2);
  const result=await cli(["wait",runId],undefined,1);
  assert.equal(result.state,"failed");
  assert.equal(result.continuation.available,false);
  await cli(["answer",runId,live.pending[0].id],"fake-choice-red-239","refuse");
  assert.deepEqual((await status(runId)).pending,[]);
});

test("foreground CLI run has the same owner control channel", async (t) => {
  const { cli, status }=sandbox(t);
  const running=cli(["run","interactive fixture normal","--interactive","--no-account-models","--timeout","10"]);
  let runId;
  while (!runId) {
    runId=(await cli(["list"])).runs?.[0]?.runId;
    if (!runId) await sleep(20);
  }
  const {pending}=await status(runId,(s)=>s.pending?.length===2);
  await cli(["answer",runId,pending[0].id],"fake-choice-red-239");
  await cli(["answer",runId,pending[1].id],"beta-choice-992");
  assert.equal((await running).response,"INTERACTION_PROOF_731");
});

test("explicit deny and deadline never allow the confirmed Bash request", async (t) => {
  const { cli, start, status, memory }=sandbox(t);
  const {runId}=await start("approval-deny");
  const {pending}=await status(runId,(s)=>s.pending?.length===1);
  assert.equal((await cli(["deny",runId,pending[0].id])).status,"submitted");
  assert.equal((await cli(["wait",runId])).response,"DENIAL_PROOF_74");
  const expired=await start("approval-expire","--interaction-timeout","0.1");
  assert.equal((await cli(["wait",expired.runId])).response,"DENIAL_PROOF_74");
  assert.equal(memory().permissionAnswers.every((p)=>p.decision==="deny"),true);
});

test("secret questions and unsupported interactive combinations are refused", async (t) => {
  const { cli, start, status, privateRecords, memory }=sandbox(t);
  for (const opts of [
    ["--mode","yolo"], ["--permission-policy","allow"], ["--credential","auto"],
    ["--session","sess_known"], ["--trust-workspace-mcp"]
  ]) {
    const res=await cli(["start","interactive fixture normal","--interactive",...opts],undefined,2);
    assert.equal(res.error.kind,"usage");
  }
  assert.deepEqual((await cli(["list"])).runs,[]);
  const {runId}=await start("secret");
  const result=await cli(["wait",runId]);
  assert.equal(result.response,"SECRET_REFUSED");
  assert.equal(result.questions[0].resolution,"unsupported");
  assert.equal(JSON.stringify(result).includes("synthetic-secret-123"),false);
  assert.deepEqual((await status(runId)).pending,[]);
  privateRecords(runId);
  assert.equal(memory().prompts.length,1);
});

test("abrupt owner loss leaves only non-actionable checkpoint ids; wait is safe", async (t) => {
  const { cli, start, status }=sandbox(t);
  const {runId,pid}=await start("normal");
  const active=await status(runId,(s)=>s.pending?.length===2);
  assert.equal(active.pid,pid);
  process.kill(pid,"SIGKILL"); // only the detached fake worker created in this sandbox
  const lost=await status(runId,(s)=>!s.alive);
  assert.deepEqual(lost.pending,[]);
  assert.equal(lost.continuation.available,false);
  await cli(["answer",runId,active.pending[0].id],"fake-choice-red-239","refuse");
  const result=await cli(["wait",runId],undefined,1);
  assert.equal(result.error.kind,"worker-lost");
  assert.equal(result.continuation.available,false);
  assert.equal(result.deferredQuestions.length,2);
  assert.equal(result.deferredQuestions[0].resolution,"owner-lost");
});

test("chosen value matching schema key never destroys result and nested tool input echoes are scrubbed", async (t) => {
  const { cli, start, status }=sandbox(t);
  const {runId}=await start("schema-word");
  const {pending}=await status(runId,(s)=>s.pending?.length===1);
  await cli(["answer",runId,pending[0].id],"response");
  const result=await cli(["wait",runId]);
  assert.equal(typeof result,"object");
  assert.equal(result.response,"SCHEMA_PROOF_389");
  assert.equal(result.toolCalls[0].input.status,"<redacted>");
  assert.equal(Object.keys(result.toolCalls[0].input).some((k)=>k==="response"),false);
  assert.equal(result.toolCalls[0].output,"<redacted>");
});

test("background reporting turn cannot take an unscoped old question as a new approval target", async (t) => {
  const { cli, start, status, memory }=sandbox(t);
  const {runId}=await start("followup");
  const result=await cli(["wait",runId]);
  assert.equal(result.response,"FOLLOWUP_REFUSED");
  assert.deepEqual((await status(runId)).pending,[]);
  assert.equal(memory().prompts.length,1);
});

test("interactive implicit non-account model fails before session/send", async (t) => {
  const { cli, memory }=sandbox(t);
  const result=await cli(["run","interactive fixture normal","--interactive"],undefined,2);
  assert.match(result.error.message,/implicit ZCode model/);
  assert.equal(memory().prompts.length,0);
});

test("stopping a pending RPC cannot give approval or continue the task", async (t) => {
  const {cli,start,status}=sandbox(t);
  const {runId}=await start("normal");
  const active=await status(runId,(s)=>s.pending?.length===2);
  const stopped=await cli(["stop",runId],undefined,"race");
  assert.ok(["stopped","completed"].includes(stopped.state),JSON.stringify(stopped));
  await cli(["answer",runId,active.pending[0].id],"fake-choice-red-239","refuse");
  assert.deepEqual((await status(runId)).pending,[]);
});

test("0.18.4 tagged native reverse request maps exact label/value and question key", async (t) => {
  const {cli,start,status,memory}=sandbox(t);
  const {runId}=await start("v0184-native");
  const current=await status(runId,(s)=>s.pending?.length===1);
  const [q]=current.pending;
  assert.equal(q.question,"Which fictitious title should we choose?");
  assert.equal(q.header,"Title");
  assert.deepEqual(q.options,[
    {value:"Cedar",label:"Cedar",description:"Choose Cedar."},
    {value:"Birch",label:"Birch",description:"Choose Birch."},
  ]);
  assert.equal(q.sessionId,current.sessionId);
  assert.equal(q.turnId,current.turnId);
  await cli(["answer",runId,q.id],"birch","refuse");
  const ack=await cli(["answer",runId,q.id],"Birch");
  assert.equal(ack.status,"submitted");
  const result=await cli(["wait",runId]);
  assert.equal(result.response,"NATIVE_V0184_PROOF_907D");
  assert.equal(result.sessionId,q.sessionId);
  assert.equal(result.turnId,q.turnId);
  assert.equal(result.turnCount,1);
  assert.equal(result.questions.length,1);
  assert.equal(result.questions[0].resolution,"submitted");
  assert.equal(memory().prompts.length,1);
  assert.deepEqual((await status(runId)).pending,[]);
});

test("0.18.4 tagged shape defaults raw multiSelect to false but refuses ambiguous, partial or unknown envelopes", async () => {
  const make=()=>{
    const input={questions:[{question:"Which title?",header:"Title",options:[{label:"Cedar",description:"Choose Cedar."},{label:"Birch",description:"Choose Birch."}]}]};
    return {requestId:"business",sessionId:"sess",turnId:"turn",toolCallId:"tool",toolName:"AskUserQuestion",
      schema:{toolName:"AskUserQuestion"},input,
      questions:input.questions.map((q)=>({...q,multiSelect:false,options:q.options.map((o)=>({...o,value:o.label}))}))};
  };
  const open=()=>{const c=new InteractionControl({runId:"r",checkpoint:()=>{},emit:()=>{}});c.begin("sess","turn");return c;};
  const control=open();
  const p=control.request("question",make(),()=>{});
  const [q]=control.handle({runId:"r",command:"status",deadline:Date.now()+10000}).pending;
  assert.equal(control.handle({runId:"r",sessionId:"sess",turnId:"turn",command:"answer",id:q.id,opId:"op",deadline:Date.now()+10000,text:"Birch"}).status,"submitted");
  assert.deepEqual(await p,{action:"accept",content:{answers:{"Which title?":"Birch"}}});
  control.close();

  const bad=[
    (r)=>{r.questions[0].options[1].label="Cedar";r.questions[0].options[1].value="Cedar";r.input.questions[0].options[1].label="Cedar";},
    (r)=>{r.questions[0].options[1].label="cedar";r.questions[0].options[1].value="cedar";r.input.questions[0].options[1].label="cedar";},
    (r)=>{r.questions[0].options[1].label=" Other";r.questions[0].options[1].value=" Other";r.input.questions[0].options[1].label=" Other";},
    (r)=>{r.questions[0].multiSelect=true;r.input.questions[0].multiSelect=true;},
    (r)=>{r.questions[0].options=[];r.input.questions[0].options=[];},
    (r)=>{r.questions=[];r.input.questions=[];},
    (r)=>{r.questions[0].question="__proto__";r.input.questions[0].question="__proto__";},
    (r)=>{r.questions[0].question="constructor";r.input.questions[0].question="constructor";},
    (r)=>{r.questions[0].options[1].value=undefined;},
    (r)=>{r.questions[0].options[1].value="different-value";},
    (r)=>{r.questions[0].options[1].description="Different meaning";},
    (r)=>{r.questions[0].header="Different header";},
    (r)=>{delete r.input;},
    (r)=>{r.input.answers={"Which title?":"Cedar"};},
    (r)=>{r.schema={toolName:"DifferentTool"};},
    (r)=>{r.schema.extra="unknown";},
    (r)=>{r.schema={interaction:"plan_approval",toolName:"AskUserQuestion"};},
    (r)=>{r.questions[0].options[0].preview="<p>hidden context</p>";},
    (r)=>{r.questions[0].options[0].description="password: synthetic";r.input.questions[0].options[0].description="password: synthetic";},
    (r)=>{r.origin={kind:"subagent",childSessionId:"other"};},
    (r)=>{r.turnId="different-turn";},
    (r)=>{delete r.turnId;},
    (r)=>{delete r.toolCallId;},
    (r)=>{r.isSecret=true;},
  ];
  for (const mutate of bad) {
    const c=open(),r=make(); mutate(r);
    assert.deepEqual(await c.request("question",r,()=>{}),{action:"cancel"},String(mutate));
    assert.deepEqual(c.handle({runId:"r",command:"status",deadline:Date.now()+10000}).pending,[]);
    c.close();
  }
});
