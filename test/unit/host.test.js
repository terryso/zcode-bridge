import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERMISSION_POLICIES,
  PLAN_MCP_DENY_REASON,
  UNATTENDED_DENY_REASON,
  UNATTENDED_PLAN_FEEDBACK,
  createHostHandlers,
  permissionResponse,
  permissionWarnings,
} from "../../src/host.js";
import { HOST_REQUEST } from "../../src/protocol.js";

const permissionRequest = {
  requestId: "perm_1",
  sessionId: "sess_1",
  toolName: "Bash",
  riskLevel: "high",
  reason: "has side effects",
  input: { command: "rm -rf cache" },
  options: [
    { optionId: "allow_once", kind: "allow_once", response: { decision: "allow", reason: "Approved once" } },
    { optionId: "allow_project", kind: "allow_always", response: { decision: "allow", permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash" }] }] } },
    { optionId: "deny", kind: "deny", response: { decision: "deny", reason: "The user doesn't want to proceed" } },
  ],
};

const askRequest = {
  requestId: "ask_1",
  sessionId: "sess_1",
  toolName: "AskUserQuestion",
  prompt: "Which color?",
  questions: [{ question: "Which color?", header: "Color", options: [{ value: "red", label: "red" }] }],
};

function setup(options) {
  const events = [];
  const { handlers, record } = createHostHandlers({ onEvent: (type, data) => events.push({ type, ...data }), ...options });
  return { handlers, record, events };
}

test("permission policy defaults to allow-once and records what was decided", async () => {
  const { handlers, record, events } = setup();
  const response = await handlers[HOST_REQUEST.permission](permissionRequest);
  assert.equal(response.decision, "allow");
  assert.match(response.reason, /zcode-bridge/);
  assert.equal(record.permissions.length, 1);
  assert.equal(record.permissions[0].decidedBy, "policy:allow");
  assert.equal(record.permissions[0].toolName, "Bash");
  assert.deepEqual(record.permissions[0].input, { command: "rm -rf cache" });
  assert.equal(events[0].type, "permission");
  assert.equal(events[0].decision, "allow");
});

test("permission policy deny explains that nobody can approve", async () => {
  const { handlers } = setup({ permissionPolicy: "deny" });
  assert.deepEqual(await handlers[HOST_REQUEST.permission](permissionRequest), { decision: "deny", reason: UNATTENDED_DENY_REASON });
  assert.deepEqual(PERMISSION_POLICIES, ["allow", "deny"]);
});

test("a permission hook can answer with allow/deny, an option or a full response", async () => {
  for (const [answer, expected] of [
    ["allow", { decision: "allow", reason: "Approved by zcode-bridge (unattended policy: allow)." }],
    ["deny", { decision: "deny", reason: UNATTENDED_DENY_REASON }],
    [{ optionId: "allow_project" }, permissionRequest.options[1].response],
    [{ optionId: "deny" }, permissionRequest.options[2].response],
    [{ optionId: "made-up" }, { decision: "deny", reason: UNATTENDED_DENY_REASON }],
    [{ decision: "deny", reason: "Not in this project" }, { decision: "deny", reason: "Not in this project" }],
  ]) {
    const { handlers } = setup({ onPermission: () => answer });
    assert.deepEqual(await handlers[HOST_REQUEST.permission](permissionRequest), expected, JSON.stringify(answer));
  }
  const seen = setup({ onPermission: async (request) => (request.toolName === "Bash" ? "deny" : "allow") });
  assert.equal((await seen.handlers[HOST_REQUEST.permission](permissionRequest)).decision, "deny");
  assert.equal(seen.record.permissions[0].decidedBy, "hook");
  assert.equal(permissionResponse(permissionRequest, undefined).decision, "deny");
});

test("AskUserQuestion continues with empty answers, exactly like the product's auto-continue", async () => {
  const { handlers, record, events } = setup();
  assert.deepEqual(await handlers[HOST_REQUEST.userInput](askRequest), { action: "accept", content: { answers: {} } });
  assert.equal(record.questions[0].kind, "ask");
  assert.equal(record.questions[0].resolution, "auto-continued");
  assert.equal(events[0].type, "question");
});

test("an ExitPlanMode approval returns the plan instead of starting to implement", async () => {
  const bySchema = setup();
  assert.deepEqual(await bySchema.handlers[HOST_REQUEST.userInput]({ ...askRequest, toolName: "ExitPlanMode", schema: { interaction: "plan_approval", toolName: "ExitPlanMode" } }), {
    action: "accept",
    content: { answer: UNATTENDED_PLAN_FEEDBACK },
  });
  assert.equal(bySchema.record.questions[0].kind, "plan_approval");
  assert.equal(bySchema.record.questions[0].resolution, "plan-returned");

  const byToolName = setup();
  const response = await byToolName.handlers[HOST_REQUEST.userInput]({ ...askRequest, toolName: "ExitPlanMode" });
  assert.equal(response.action, "accept");
});

test("in plan mode an MCP tool is denied even under the allow policy; a human relay still decides", async () => {
  const mcpRequest = { ...permissionRequest, toolName: "mcp__github__create_issue" };
  assert.equal((await setup().handlers[HOST_REQUEST.permission](mcpRequest)).decision, "allow", "outside plan mode the policy applies");

  const plan = setup({ planMode: () => true });
  assert.deepEqual(await plan.handlers[HOST_REQUEST.permission](mcpRequest), { decision: "deny", reason: PLAN_MCP_DENY_REASON });
  assert.equal(plan.record.permissions[0].decidedBy, "plan");
  // Any other prompt that reaches the host in plan mode is read-only by construction:
  // ZCode denies every workspace-changing tool before asking.
  assert.equal((await setup({ planMode: () => true }).handlers[HOST_REQUEST.permission](permissionRequest)).decision, "allow");

  const relay = setup({ planMode: () => true, onPermission: () => "allow" });
  assert.equal((await relay.handlers[HOST_REQUEST.permission](mcpRequest)).decision, "allow");
  assert.equal(relay.record.permissions[0].decidedBy, "hook");
  const denying = setup({ permissionPolicy: "deny" });
  assert.equal((await denying.handlers[HOST_REQUEST.permission](mcpRequest)).decision, "deny");
  assert.equal(denying.record.permissions[0].decidedBy, "policy:deny");
});

test("MCP elicitation is declined and a user-input hook wins over the default", async () => {
  const decline = setup();
  assert.deepEqual(await decline.handlers[HOST_REQUEST.userInput]({ ...askRequest, schema: { interaction: "mcp_elicitation" } }), { action: "decline" });
  assert.equal(decline.record.questions[0].resolution, "declined");

  const hooked = setup({ onUserInput: async () => ({ action: "accept", content: { answers: { "Which color?": "red" } } }) });
  const response = await hooked.handlers[HOST_REQUEST.userInput](askRequest);
  assert.deepEqual(response.content.answers, { "Which color?": "red" });
  assert.equal(hooked.record.questions[0].resolution, "answered");
});

test("permission decisions are repeated in `warnings` for a caller that reads only the top-level fields", () => {
  const DANGEROUS = "Dangerous command requires your approval for this execution";
  const HIGH_RISK = "High risk tools require explicit approval";
  const ask = (toolName, input, decision, decidedBy, reason = DANGEROUS) => ({ toolName, riskLevel: "high", reason, input, decision, decidedBy });
  const approved = (command, reason) => ask("Bash", { command }, "allow", "policy:allow", reason);
  assert.deepEqual(permissionWarnings([]), []);

  // Approved by the policy: the command ran, and the caller learns which one.
  assert.deepEqual(permissionWarnings([approved("rm -rf build")]), [
    `Unattended run: ZCode asked for approval before 1 tool call and the policy (allow) approved it without a person. ZCode's reason: "${DANGEROUS}". Approved: Bash: rm -rf build.`,
  ]);

  // Many calls: the first few are named, long ones are cut, the rest are counted.
  const [many] = permissionWarnings([...Array.from({ length: 9 }, (_, index) => approved(`cmd-${index} ${"x".repeat(300)}`)), approved("git push --force", HIGH_RISK)]);
  assert.match(many, /before 10 tool calls and the policy \(allow\) approved them without a person\. ZCode's reasons: "Dangerous command requires your approval for this execution", "High risk tools require explicit approval"\. Approved: /);
  // A preview is the first 120 characters of the input on one line.
  const kept = "x".repeat(120 - "cmd-0 ".length);
  assert.match(many, new RegExp(`Bash: cmd-0 ${kept}…; Bash: cmd-1 ${kept}…`));
  assert.match(many, /Bash: cmd-7[^;]*; and 2 more in permissions\[\]\.$/);
  assert.doesNotMatch(many, /cmd-[89]|push/);

  // Refused by the deny policy: the turn still ends as success, so this is the only top-level trace.
  assert.deepEqual(permissionWarnings([ask("Bash", { command: "rm -rf build" }, "deny", "policy:deny")]), [
    "Unattended run: ZCode asked for approval before 1 tool call and nobody could give it, so it was refused. " +
      "The agent was told to choose another approach or report what it could not do. " +
      "The task may be incomplete; read the response before treating this run as complete. Refused: Bash: rm -rf build.",
  ]);

  // Refused because of plan: said without the words "plan mode", which other warnings use to mean
  // "this run can change files".
  const [inPlan] = permissionWarnings([ask("mcp__ws__write", { text: "x" }, "deny", "plan", "Plan mode requires approval for MCP tools that are not read-only")]);
  assert.match(inPlan, /nobody could give it, so it was refused\. The task may be incomplete.*Refused: mcp__ws__write\.$/);
  assert.doesNotMatch(inPlan, /plan mode/i);

  // A person answered through onPermission: an approval needs no warning, a refusal explains a missing step.
  assert.deepEqual(permissionWarnings([ask("Write", { file_path: "src/a.js", content: "…" }, "allow", "hook")]), []);
  assert.deepEqual(permissionWarnings([ask("Write", { file_path: "src/a.js" }, "deny", "hook"), ask("Bash", { command: "ls" }, "deny", "hook")]), [
    "onPermission refused 2 tool calls: Write: src/a.js; Bash: ls.",
  ]);
});

test("runtime preferences and reply language are answered per scope", async () => {
  const scopes = [];
  const { handlers } = setup({ runtimePreferences: (scope) => (scopes.push(scope), { memoryEnabled: true }), replyLanguage: "English" });
  assert.deepEqual(await handlers[HOST_REQUEST.runtimePreferences]({ scope: "user-execution" }), { memoryEnabled: true });
  assert.deepEqual(await handlers[HOST_REQUEST.runtimePreferences]({}), { memoryEnabled: true });
  assert.deepEqual(scopes, ["user-execution", "runtime-materialization"]);
  assert.deepEqual(await handlers[HOST_REQUEST.replyLanguage]({}), { language: "English" });
  const plain = setup();
  assert.deepEqual(await plain.handlers[HOST_REQUEST.replyLanguage]({}), { language: null });
  assert.equal(Object.keys(plain.handlers).length, 4, "only the four implemented host requests");
  // The credential request is answered only when the bridge holds a credential (src/account.js).
  assert.equal(Object.keys(setup({ runtimeHeaders: () => ({ headersApplied: false }) }).handlers).length, 5);
});

test("configured permission decisions are automated, exact, default deny and retain the plan MCP gate", async () => {
  const list = { version: 1, allow: [{ toolName: "Bash", input: { command: "/usr/bin/true" } }] };
  let planMode = false;
  const { handlers, record } = setup({ permissionConfig: list, planMode: () => planMode });
  const ask = (requestId, toolName, input, reason) => handlers[HOST_REQUEST.permission]({ ...permissionRequest, requestId, toolName, input, reason });
  assert.equal((await ask("cfg1", "Bash", { command: "/usr/bin/true", description: "check" })).decision, "allow");
  for (const [i, input] of [{ command: "/usr/bin/true; false" }, { command: "/usr/bin/true && false" }, { command: "/usr/bin/true\nfalse" }, { command: "/usr/bin/true", cwd: "/other" }, { command: "/usr/bin/true", unexpected: undefined }].entries()) {
    assert.equal((await ask("deny-" + i, "Bash", input)).decision, "deny");
  }
  assert.equal((await ask("cfg2", "Write", { command: "/usr/bin/true" })).decision, "deny");
  planMode = true;
  assert.deepEqual(await ask("cfg3", "mcp__ws__write", { text: "x" }), { decision: "deny", reason: PLAN_MCP_DENY_REASON });
  planMode = false;
  assert.deepEqual(await ask("cfg4", "mcp__ws__write", { text: "x" }, "Plan mode requires approval"), { decision: "deny", reason: PLAN_MCP_DENY_REASON });
  assert.equal(record.permissions[0].decidedBy, "config");
  assert.equal(record.permissions.at(-1).decidedBy, "plan");
  const warnings = permissionWarnings(record.permissions).join("\n");
  assert.match(warnings, /--permission-config approved 1 tool call/);
  assert.match(warnings, /--permission-config refused 6 tool calls/);
});

test("null, empty, cancelled and declined user hook results do not claim an answer", async () => {
  const cases=[[null,"auto-continued"],[{action:"accept",content:{answers:{}}},"auto-continued"],[{action:"cancel"},"cancelled"],[{action:"decline"},"declined"]];
  for (const [reply,resolution] of cases) {
    const {handlers,record}=setup({onUserInput:async()=>reply});
    const result=await handlers[HOST_REQUEST.userInput](askRequest);
    assert.deepEqual(result,reply??{action:"accept",content:{answers:{}}});
    assert.equal(record.questions[0].resolution,resolution);
  }
});
