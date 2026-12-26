// Task execution: environment → agent process → session → one turn → result document.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  buildAgentEnv,
  inspectEnvironment,
  isDirectory,
} from "./env.js";
import {
  CREDENTIAL_CHOICES,
  accountModelsNotice,
  createCredentialPool,
  credentialWarnings,
  enableAccountModels,
  loadAccountModels,
} from "./account.js";
import { readDesktopSettings, replyLanguage, runtimePreferences } from "./settings.js";
import {
  EMPTY_LIST_PLACEHOLDER,
  inspectMcpServers,
  loadMcpServers,
  realServers,
  setWorkspaceMcpTrust,
} from "./mcp.js";
import { createHostHandlers, PERMISSION_POLICIES, permissionWarnings } from "./host.js";
import { validatePermissionConfig } from "./permission-config.js";
import { BridgeError, ZCodeClient } from "./protocol.js";
import { describeRetryCause } from "./reporter.js";
import { quotaResetTime } from "./quota.js";
import {
  MODES,
  hookName,
  listSessions,
  openSession,
  parseModelSelection,
  runTurn,
  skippedHookNotice,
  transcriptFromMessages,
} from "./session.js";
import { RESULT_SCHEMA, classifyOutcome } from "./result.js";
import { bridgeHome } from "./runs.js";

/**
 * The error codes with which ZCode says a plan's quota is used up. 1308 is the 5-hour limit of a
 * coding plan, with the reset time in the message (measured on ZCode 0.18.4: the model request
 * fails with HTTP 429, `retryable: false`, and the turn ends `turn.failed`).
 */
const QUOTA_ERROR_CODES = new Set(["1308"]);

/**
 * What the agent is told when its turn stopped on a quota failure after it had begun to work.
 * Sent as a prompt of the run, so the agent finds its earlier turns in the session and goes on
 * from there instead of starting the task over.
 */
export const QUOTA_CONTINUE_PROMPT =
  "[zcode-bridge] The previous turn stopped because the quota of the credential in use was used up " +
  "(ZCode error 1308). Another credential is in use now. Continue the task from where it stopped: " +
  "check what was already done, do not redo work that is finished, and end with the answer you " +
  "would have given.";

/** Human-readable problems that stop a task before the agent is started. */
export function environmentProblems(environment) {
  const problems = [];
  if (!environment.agent) {
    problems.push({
      message: "ZCode was not found: no ZCode.app bundle, no ZCODE_CLI_ENTRY, no `zcode` on PATH.",
      fix: "Install the ZCode desktop app, or point ZCODE_APP / ZCODE_CLI_ENTRY at an install, or install the `zcode` CLI.",
    });
    return problems;
  }
  // A `zcode` executable on PATH locates its own bundled provider config; the desktop
  // bundle cannot (nothing sits next to zcode.cjs), so the cached file is required there.
  if (!environment.provider.builtin && environment.agent.source !== "path") {
    const looked = environment.provider.searched.slice(0, 4).join("\n") || "(no <~/.zcode>/v2/runtime/provider directory)";
    problems.push({
      message: `Built-in provider config not found. Looked for:\n${looked}`,
      fix: "Start the ZCode desktop app and sign in once — it materializes this file. Or set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE explicitly.",
    });
  }
  return problems;
}

/** Resolves everything a session needs and spawns the agent. Caller must `client.close()`. */
export function startAgent(
  request = {},
  { env = process.env, home = homedir(), onEvent = () => {}, io = {}, interaction } = {},
) {
  const environment = inspectEnvironment({ env, home });
  const problems = environmentProblems(environment);
  if (problems.length) {
    throw new BridgeError(
      `The ZCode agent cannot be started:\n${problems.map((problem) => `- ${problem.message}\n  Fix: ${problem.fix}`).join("\n")}`,
      { kind: "environment" },
    );
  }
  const settings = readDesktopSettings(environment.settingsFile);
  const mcp = loadMcpServers({
    home: environment.dataBase,
    cwd: request.cwd,
    extraConfig: request.mcpConfig,
    includeUser: request.includeUserMcp !== false,
    includeWorkspace: request.includeWorkspaceMcp !== false,
  });
  for (const note of mcp.notes) onEvent("warning", { message: note });

  // Only a task asks for account models; the read-only commands never go near a credential.
  // `credentials` answers the agent's credential requests (src/account.js); `io` stands in for the
  // Keychain, the token endpoint and the clock in the tests.
  const account =
    request.accountModels === true
      ? loadAccountModels({ personal: environment.provider.personal, builtin: environment.provider.builtin, env, home })
      : null;
  // A question put to the Keychain can wait two minutes for a person (src/plan-login.js). Once the
  // agent is gone — the run is over, or the agent crashed — nobody waits for the answer: the
  // question is taken back, and with it the `security` process that would keep this one alive.
  const keychainWait = new AbortController();
  const credentials = account
    ? createCredentialPool(account, {
        credential: request.credential,
        onEvent,
        env,
        home: bridgeHome(env),
        appVersion: environment.app?.version,
        io: { ...io, signal: keychainWait.signal },
      })
    : null;
  const { handlers, record } = createHostHandlers({
    permissionPolicy: request.permissionPolicy,
    permissionConfig: request.permissionConfig,
    onPermission: request.onPermission,
    onUserInput: request.onUserInput,
    interaction,
    onEvent,
    // Set once the session is open; see host.js for what plan mode changes about permissions.
    planMode: () => sessionState.planMode,
    runtimePreferences: (scope) =>
      runtimePreferences(settings, {
        interactive: Boolean(interaction),
        memoryEnabled: request.memoryEnabled,
        nativeSearchEnhancementsEnabled: request.nativeSearchEnhancementsEnabled,
        scope,
      }),
    replyLanguage: request.replyLanguage !== undefined ? request.replyLanguage : replyLanguage(settings),
    runtimeHeaders: credentials ? credentials.answer : undefined,
  });
  const sessionState = { planMode: false };

  const unsupportedHostRequests = new Set();
  const client = new ZCodeClient({
    command: environment.agent.command,
    args: environment.agent.args,
    cwd: request.cwd,
    env: buildAgentEnv(env, { agent: environment.agent, provider: environment.provider, dataBase: environment.dataBase }),
    handlers,
    onStderrLine: (line) => onEvent("agent.stderr", { line }),
    onMessage: request.recordWire ? (direction, message) => onEvent("wire", { direction, message: withoutCredentials(message) }) : undefined,
  });
  client.on("exit", () => keychainWait.abort());
  client.on("reverseRequest", (message) => {
    if (!handlers[message.method]) unsupportedHostRequests.add(message.method);
  });
  client.start();
  return { client, environment, settings, mcp, record, sessionState, unsupportedHostRequests, account, credentials };
}

/**
 * A frame as `--record-wire` may write it. The answer to a credential request carries a
 * credential — the coding plan key, or the personal account's short-lived token — and a wire dump
 * is a debugging file that gets shared: it is left out of it.
 */
export function withoutCredentials(message) {
  const auth = message?.result?.requestAuth;
  if (!auth || typeof auth !== "object") return message;
  return { ...message, result: { ...message.result, requestAuth: "<redacted>" } };
}

/**
 * Checks a request the way a task will, before anything is started or recorded. `executeTask`
 * runs it too, for callers of the library.
 */
export function validateRequest(request) {
  if (!String(request.text ?? "").trim()) {
    throw new BridgeError("No task text given. Pass it as an argument, with --file <path>, or pipe it on stdin with `-`.", { kind: "usage" });
  }
  if (request.mode !== undefined && request.mode !== null && !MODES.includes(request.mode)) {
    throw new BridgeError(`Unknown --mode "${request.mode}". Expected one of: ${MODES.join(", ")}`, { kind: "usage" });
  }
  if (request.interactive && (request.permissionPolicy !== undefined || request.permissionConfig !== undefined ||
      request.onPermission !== undefined || request.onUserInput !== undefined || request.mode === "yolo" || request.trustWorkspaceMcp === true)) {
    throw new BridgeError("--interactive cannot be combined with permission policies, hooks, yolo mode or workspace trust changes.", { kind: "usage" });
  }
  if (request.interactive && request.sessionId) throw new BridgeError("Interactive mode is limited to new sessions until safe continuation is verified.", { kind: "usage" });
  if (request.interactionTimeoutMs !== undefined && (!request.interactive || !Number.isSafeInteger(request.interactionTimeoutMs) ||
      request.interactionTimeoutMs <= 0 || request.interactionTimeoutMs > 240_000)) {
    throw new BridgeError("--interaction-timeout requires --interactive and must be between 0 and 240 seconds.", { kind: "usage" });
  }
  if (request.permissionPolicy !== undefined && !PERMISSION_POLICIES.includes(request.permissionPolicy)) {
    throw new BridgeError(`Unknown --permission-policy "${request.permissionPolicy}". Expected: ${PERMISSION_POLICIES.join(", ")}`, { kind: "usage" });
  }
  const hasConfig = request.permissionConfig !== undefined;
  const permissionConfig = hasConfig ? validatePermissionConfig(request.permissionConfig) : undefined;
  if (hasConfig) {
    if (request.permissionPolicy !== undefined || request.onPermission !== undefined) {
      throw new BridgeError("--permission-config cannot be combined with --permission-policy or onPermission.", { kind: "usage" });
    }
    if (request.mode === "yolo" || (request.sessionId && !request.mode)) {
      throw new BridgeError("--permission-config requires a non-yolo mode; continuing a session requires an explicit --mode.", { kind: "usage" });
    }
  }
  if (request.trustWorkspaceMcp === true && request.includeWorkspaceMcp === false) {
    throw new BridgeError("--trust-workspace-mcp and --no-workspace-mcp contradict each other.", { kind: "usage" });
  }
  if (request.interactive && request.credential === "auto") throw new BridgeError("Interactive runs require a fixed credential source (login by default).", { kind: "usage" });
  if (request.credential !== undefined && !CREDENTIAL_CHOICES.includes(request.credential)) {
    throw new BridgeError(`Unknown --credential "${request.credential}". Expected one of: ${CREDENTIAL_CHOICES.join(", ")}`, {
      kind: "usage",
    });
  }
  const cwd = resolve(request.cwd ?? process.cwd());
  if (!isDirectory(cwd)) {
    throw new BridgeError(`--cwd "${cwd}" is not an existing directory.`, { kind: "usage" });
  }
  return {
    ...request,
    permissionConfig,
    mode: hasConfig && !request.mode ? "guarded" : request.mode,
    cwd,
    model: request.model ? parseModelSelection(request.model) : undefined,
    // On unless a caller says otherwise; startAgent reads the stored key only for a task.
    accountModels: request.accountModels !== false,
    credential: request.credential ?? (request.interactive ? "login" : "auto"),
  };
}

/**
 * The quota error a turn failed with — its code and when the quota is back — or null. A turn the
 * caller stopped or that ran out of time is not one: nothing is switched for a run that is over.
 */
export function quotaFailure(turn) {
  const code = turn?.error?.code;
  if (turn?.resultType !== "failed" || turn.stopReason || !QUOTA_ERROR_CODES.has(String(code))) return null;
  const message = turn.error.message ?? "";
  return { code: String(code), message, until: quotaResetTime(message) };
}

/** Whether a turn that failed did anything before it did: a tool call, a turn of its own, or text. */
const madeProgress = (turn) =>
  turn.toolCalls.length > 0 || turn.turnCount > 1 || String(turn.response ?? "").trim() !== "";

/**
 * One report for a run that sent its prompt again after a quota failure (see executeTask): the
 * last attempt's, with what the earlier attempts did added. Tool calls and file changes are
 * listed in order — ZCode reports a turn's file changes per turn (measured 2026-12-10) — and the
 * turn count, the duration and the use are summed.
 */
export function mergeAttempts(attempts) {
  const all = attempts.flatMap((turn) => (turn ? [turn] : []));
  const last = all.at(-1);
  if (all.length < 2) return last;
  const numeric = (pick) => {
    const values = all.map(pick).filter((value) => typeof value === "number" && Number.isFinite(value));
    return values.length ? values.reduce((total, value) => total + value, 0) : null;
  };
  const usage = (pick) => {
    if (!all.some((turn) => pick(turn) && typeof pick(turn) === "object")) return null;
    return Object.fromEntries(
      ["modelRequestCount", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"].map(
        (field) => [field, numeric((turn) => pick(turn)?.[field])],
      ),
    );
  };
  const fileChanges = new Map();
  for (const turn of all) {
    for (const change of turn.fileChanges ?? []) {
      const seen = fileChanges.get(change.path);
      if (seen) {
        seen.additions += change.additions ?? 0;
        seen.deletions += change.deletions ?? 0;
        seen.toolNames = [...new Set([...seen.toolNames, ...(change.toolNames ?? [])])];
      } else {
        fileChanges.set(change.path, {
          ...change,
          additions: change.additions ?? 0,
          deletions: change.deletions ?? 0,
          toolNames: [...(change.toolNames ?? [])],
        });
      }
    }
  }
  // The hooks not run: one entry per hook again, each with what the attempts add to its count.
  const skippedHooks = new Map();
  for (const hook of all.flatMap((turn) => turn.skippedHooks ?? [])) {
    const seen = skippedHooks.get(hook.key);
    if (seen) seen.count += hook.count;
    else skippedHooks.set(hook.key, { ...hook });
  }
  return {
    ...last,
    turnCount: numeric((turn) => turn.turnCount),
    durationMs: numeric((turn) => turn.durationMs),
    usage: usage((turn) => turn.usage),
    subagentUsage: usage((turn) => turn.subagentUsage),
    toolCalls: all.flatMap((turn) => turn.toolCalls ?? []),
    fileChanges: [...fileChanges.values()],
    modelRetries: all.flatMap((turn) => turn.modelRetries ?? []),
    skippedHooks: [...skippedHooks.values()],
  };
}

/**
 * True when the session's latest bridge run was in plan mode and this one does not ask for
 * plan again. ZCode does not restore plan on `session/resume`, so such a run can change files;
 * executeTask then adds a warning. Says nothing about sessions the bridge never ran.
 */
export function resumedFromPlan(store, request) {
  if (!request.sessionId || request.mode === "plan") return false;
  // Run ids only sort by second; order by creation time to find the latest run of the session.
  const history = store
    .list()
    .filter((run) => run.sessionId === request.sessionId)
    .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || b.runId.localeCompare(a.runId));
  return history[0]?.mode === "plan";
}

/**
 * Workspace-declared MCP servers only run once the user has trusted that declaration, exactly
 * like in the desktop app. The bridge never trusts on its own: untrusted servers are reported,
 * and only an explicit `trustWorkspaceMcp` records trust (in ZCode's own store, so it sticks
 * for the desktop app too).
 *
 * Only asks when the bridge is about to hand workspace servers to the session. A workspace
 * declaration the bridge could not parse is not handed over, so it is not reported here either;
 * `zcode-bridge mcp status` shows everything ZCode sees.
 */
async function reviewWorkspaceMcp(client, { cwd, servers, includeWorkspace, trust, onEvent, warnings }) {
  const review = { untrusted: [], trusted: [] };
  const declared = realServers(servers).some((server) => server.scope === "workspace");
  if (includeWorkspace === false || !declared) return review;

  let statuses;
  try {
    statuses = await inspectMcpServers(client, { cwd, servers });
  } catch (error) {
    const message = `Could not read ZCode's trust status for the workspace MCP servers of ${cwd} (${error.message}); any that were never trusted stay unavailable.`;
    warnings.push(message);
    onEvent("mcp", { message });
    return review;
  }

  for (const server of statuses.filter((entry) => entry.scope === "workspace" && entry.enabled && entry.trusted === false)) {
    const entry = { name: server.name, sourcePaths: server.sourcePaths, display: server.display };
    if (!trust) {
      review.untrusted.push(entry);
      continue;
    }
    const outcome = await setWorkspaceMcpTrust(client, {
      cwd,
      name: server.name,
      declarationDigest: server.declarationDigest,
      trusted: true,
    }).catch((error) => ({ accepted: false, reasonCode: error.message }));
    if (outcome.accepted) {
      review.trusted.push(entry);
      onEvent("mcp", {
        message: `trusted workspace server "${server.name}" — recorded in ZCode like trusting it in the desktop app; revoke with: zcode-bridge mcp untrust ${server.name} --cwd ${cwd}`,
      });
    } else {
      const message = `ZCode did not record trust for workspace MCP server "${server.name}": ${outcome.reasonCode ?? "rejected"}`;
      warnings.push(message);
      onEvent("mcp", { message });
      review.untrusted.push(entry);
    }
  }

  if (review.untrusted.length) {
    const names = review.untrusted.map((entry) => `"${entry.name}"`).join(", ");
    const plural = review.untrusted.length > 1;
    const message =
      `ZCode has not trusted the workspace MCP server${plural ? "s" : ""} ${names} declared in ${cwd}, ` +
      `so ${plural ? "they are" : "it is"} not connected and ${plural ? "their" : "its"} tools are unavailable. ` +
      `Re-run with --trust-workspace-mcp to trust ${plural ? "them" : "it"}, or open the project in the ZCode desktop app once.`;
    warnings.push(message);
    onEvent("mcp", { message });
  }
  return review;
}

/**
 * Runs one prompt in a ZCode session and returns the result document.
 *
 * The run covers every turn the prompt causes. When the agent leaves work in the background (a
 * subagent, a background shell), it reports back in turns of its own; the bridge waits for them,
 * so `response` is the agent's last answer and `turnCount` says how many turns it took. A turn
 * that fails because its credential is out of quota is sent again on the run's next credential;
 * such a turn counts too.
 *
 * `request`: { text, cwd, mode, sessionId, model, thoughtLevel, permissionPolicy, timeoutMs,
 *             mcpConfig, includeUserMcp, includeWorkspaceMcp, trustWorkspaceMcp, memoryEnabled,
 *             replyLanguage, accountModels, credential, recordWire, resumedFromPlan, onPermission,
 *             onUserInput, runId }
 * `mode` is always honored here — callers decide whether a resumed session's mode may change
 * (see openSession) by omitting `mode` for resumed sessions unless it was set explicitly.
 * `resumedFromPlan` (set by the CLI from its own run records) only adds a warning: it tells the
 * caller that a session last run in plan mode is now continued without plan.
 * `accountModels` (default true) makes `account:<plan>/<model>` ids available, and `credential`
 * (default `auto`) says which quota their requests spend: the personal account's, then the coding
 * plan API key's when the first is out of quota or cannot be used (src/account.js).
 * `io` (tests only) stands in for the Keychain, the token endpoint and the clock.
 */
export async function executeTask(request, { env = process.env, home, onEvent = () => {}, signal, io = {}, interaction } = {}) {
  const validated = validateRequest(request);
  const events = (type, data) => onEvent(type, data);
  if (validated.interactive && !interaction) throw new BridgeError("Interactive runs require a CLI owner.", { kind: "usage" });
  const started = startAgent(validated, { env, home, onEvent: events, io, interaction });
  const { client } = started;
  const warnings = [...started.mcp.notes];

  let session;
  let turn;
  let planMode = false;
  let effectiveMode = null;
  let mcpReview = { untrusted: [], trusted: [] };
  try {
    mcpReview = await reviewWorkspaceMcp(client, {
      cwd: validated.cwd,
      servers: started.mcp.servers,
      includeWorkspace: validated.includeWorkspaceMcp !== false,
      trust: validated.trustWorkspaceMcp === true,
      onEvent: events,
      warnings,
    });
    // Before the session opens: a session created afterwards is what shows whether it took.
    const accountPushed = started.account
      ? Boolean(await enableAccountModels(client, started.account, { onEvent: events }))
      : false;
    session = await openSession(client, {
      cwd: validated.cwd,
      sessionId: validated.sessionId,
      mode: validated.mode,
      model: validated.model,
      thoughtLevel: validated.thoughtLevel,
      mcpServers: started.mcp.servers,
    });
    for (const note of session.notes) {
      warnings.push(note);
      onEvent("warning", { message: note });
    }
    const accountNotice = started.account
      ? accountModelsNotice(started.account, session.availableModels, accountPushed)
      : null;
    if (accountNotice) {
      warnings.push(accountNotice);
      onEvent("warning", { message: accountNotice });
    }
    // Plan is a runtime flag that no snapshot reports (a plan session reads "build" everywhere)
    // and that `session/resume` does not restore. So "plan" means exactly: this run asked for
    // it. Anything else runs with the session's own permission mode.
    planMode = validated.mode === "plan";
    effectiveMode = planMode ? "plan" : session.permissionMode;
    if (interaction && !["plan", "guarded", "build", "edit"].includes(effectiveMode)) throw new BridgeError("Interactive mode cannot use yolo or an unknown permission mode.", { kind: "usage" });
    if (interaction) {
      const accountModel = session.model?.providerId?.startsWith("account:");
      if (validated.accountModels && !validated.model && !accountModel) {
        throw new BridgeError("The implicit ZCode model is not an account model; no prompt was sent. Choose an explicit model and credential.", { kind: "usage" });
      }
      if (validated.model && (session.model?.providerId !== validated.model.providerId || session.model?.modelId !== validated.model.modelId)) {
        throw new BridgeError("ZCode did not select the requested model; no prompt was sent.", { kind: "usage" });
      }
      if (accountModel && (session.model.providerId !== started.account?.accountProvider || started.credentials?.current() !== validated.credential)) {
        throw new BridgeError("The requested account credential source is unavailable; no prompt was sent.", { kind: "usage" });
      }
    }
    if (validated.permissionConfig && !["plan", "guarded", "build", "edit"].includes(session.permissionMode)) {
      throw new BridgeError("--permission-config cannot run in yolo or an unknown effective mode.", { kind: "usage" });
    }
    // Prompts only arrive during the turn, and the mode is known only now.
    started.sessionState.planMode = planMode;
    events("session", {
      sessionId: session.sessionId,
      continued: session.continued,
      permissionMode: session.permissionMode,
      planMode,
      effectiveMode,
      model: session.model,
    });
    if (validated.resumedFromPlan && !planMode) {
      const message =
        `Session ${session.sessionId} was last run by zcode-bridge in plan mode, and ZCode does not carry plan mode across processes: ` +
        `this run is in "${effectiveMode}" mode and can change files (which is also how a plan gets approved). ` +
        `Pass --mode plan to keep it read-only.`;
      warnings.push(message);
      onEvent("warning", { message });
    }
    // A turn that fails because its credential is out of quota is sent again on the run's next
    // credential, in the same session (src/account.js). The first attempt carries the caller's
    // prompt; one after a turn that had begun to work asks the agent to continue instead.
    const now = io.now ?? Date.now;
    const deadline = validated.timeoutMs ? now() + validated.timeoutMs : null;
    const attempts = [];
    let text = validated.text;
    for (;;) {
      // The timeout bounds the whole run, its attempts together. What is left is measured in the
      // step that decides whether there is enough of it for another attempt: runTurn reads 0 as
      // "no limit", so a remainder that has just run out must never reach it as one.
      const remainingMs = deadline === null ? 0 : deadline - now();
      if (attempts.length > 0 && deadline !== null && remainingMs <= 0) break;
      const switches = started.credentials?.switchCount() ?? 0;
      const attempt = await runTurn(client, {
        sessionId: session.sessionId,
        cwd: validated.cwd,
        text,
        inputId: attempts.length === 0 && validated.inputId ? validated.inputId : `bridge-${randomUUID()}`,
        timeoutMs: deadline === null ? 0 : Math.max(1, remainingMs),
        signal,
        interaction,
        onEvent: (type, data) => {
          // ZCode's telemetry says so the moment a request is refused, a subagent's included.
          if (type === "quota.exhausted") {
            started.credentials?.exhausted({ ...data, source: started.credentials.sourceOf(data.sessionId) });
          }
          events(type, data);
        },
      });
      attempts.push(attempt);
      const failure = quotaFailure(attempt);
      if (failure) started.credentials?.exhausted({ ...failure, source: started.credentials.sourceOf(session.sessionId) });
      // On only when the turn failed on quota and the run has another credential to try it on;
      // whether its time is still left is what the next round of this loop looks at first.
      if (interaction || !failure || (started.credentials?.switchCount() ?? 0) === switches) break;
      text = madeProgress(attempt) ? QUOTA_CONTINUE_PROMPT : validated.text;
    }
    turn = mergeAttempts(attempts);
  } catch (error) {
    if (error.kind === "protocol" && validated.sessionId && !session) {
      throw new BridgeError(`Could not continue session ${validated.sessionId}: ${error.message}`, {
        kind: "resume-failed",
        code: error.code,
        data: error.data,
      });
    }
    throw error;
  } finally {
    await client.close();
  }

  const outcome = classifyOutcome(turn);
  // `messages` feeds the transcript below, `modelRetries` and `skippedHooks` the warnings; none of them is in the document.
  const { messages, modelRetries, skippedHooks, ...turnResult } = turn;
  // What the run's credentials were and why they changed; says which quota was spent, never a credential.
  const credentials = started.credentials?.report() ?? null;
  return {
    schema: RESULT_SCHEMA,
    runId: validated.runId ?? null,
    ...outcome,
    ...turnResult,
    title: turn.title ?? session.title,
    continuedSession: session.continued,
    cwd: validated.cwd,
    mode: validated.mode ?? null,
    // What the session really runs with. `planMode` is true iff this run asked for plan; a plan
    // session reports permissionMode "build", so `effectiveMode` is the field to branch on.
    permissionMode: session.permissionMode,
    planMode: effectiveMode === "plan",
    effectiveMode,
    model: session.model,
    // Whole-session transcript up to the end of this run. Kept in result.json and shown by
    // `zcode-bridge show`; stripped from `run` / `wait` stdout to keep those readable. Tool
    // outputs are not cut here: `show` is where the README sends whoever needs what `toolCalls[]`
    // left out.
    transcript: transcriptFromMessages(messages, { cwd: validated.cwd, maxOutputChars: Infinity }),
    permissions: started.record.permissions,
    questions: started.record.questions,
    // Things that did not stop the task but explain it: servers the bridge could not pass,
    // workspace servers ZCode has not trusted, trust that could not be recorded, model requests
    // ZCode had to retry, a credential that was out of quota or could not be used, hooks of the
    // workspace that were not run. Then what was approved or refused on the user's behalf: a
    // refusal leaves the turn a success.
    warnings: [
      ...warnings,
      ...permissionWarnings(started.record.permissions),
      ...retryWarnings(modelRetries),
      ...credentialWarnings({ ...credentials, failed: quotaFailure(turn) !== null }),
      ...hookWarnings(skippedHooks),
    ],
    // The credentials that answered this run's model requests, in order of their first use:
    // "login" is the personal account, "api-key" the coding plan API key. Empty when none was asked for.
    credentialSources: credentials?.sources ?? [],
    mcpServers: realServers(started.mcp.servers).map((server) => `${server.scope}:${server.name}`),
    // Workspace-declared servers ZCode refused to connect because nobody trusted them yet.
    mcpUntrusted: mcpReview.untrusted,
    // Workspace servers this run trusted on request (--trust-workspace-mcp); persists in ZCode.
    mcpTrusted: mcpReview.trusted,
    hostRequestsNotServed: [...started.unsupportedHostRequests].sort(),
    agent: {
      source: started.environment.agent.source,
      cli: started.environment.agent.cli,
      app: started.environment.agent.app,
    },
  };
}

/**
 * One warning per cause for the model requests ZCode retried, like the twelve rate-limited ones
 * three subagents ran into at once (measured on ZCode 0.18.4): nothing failed, the run only took
 * longer, and nothing else in the result says so.
 */
export function retryWarnings(retries = []) {
  const byCause = new Map(); // cause → who made the request → how many
  for (const retry of retries) {
    const cause = describeRetryCause(retry);
    const agents = byCause.get(cause) ?? new Map();
    const who = retry.agentType ?? "main session";
    agents.set(who, (agents.get(who) ?? 0) + 1);
    byCause.set(cause, agents);
  }
  return [...byCause].map(([cause, agents]) => {
    const count = [...agents.values()].reduce((total, n) => total + n, 0);
    const what = cause.startsWith("rate-limited") ? `${count === 1 ? "was" : "were"} ${cause}` : cause;
    const who = [...agents].map(([name, n]) => `${name} ${n}`).join(", ");
    return `ZCode retried ${count} model request${count === 1 ? " that " : "s that "}${what}: ${who}. The run took longer because of it.`;
  });
}

/** Hooks one `warnings` entry lists before it only counts the rest. */
const LISTED_HOOKS = 8;
const HOOK_TRUST_HINT =
  "ZCode runs a project's hooks only once their declaration is trusted: see ZCode's own \"zcode hooks trust\" command, then start a new session.";
/**
 * Reasons ZCode gives for not running a workspace hook that end once someone trusts the
 * declaration (read from ZCode 4.2.0's source: workspace-hook-runtime-admission.ts,
 * workspace-hook-review-flow.ts). Only workspace_hooks_pending_trust was seen on the wire
 * (2026-12-11). The others are listed so that the trust hint is not given for a hook that trust
 * would not fix: one forbidden by a policy, one whose hooks are switched off, one whose script is
 * gone. Those get HOOK_ZCODES_DECISION.
 */
const WAITING_FOR_TRUST = new Set([
  "workspace_hooks_pending_trust",
  "workspace_hooks_blocked_untrusted",
  "workspace_hooks_interaction_timeout",
  "workspace_hooks_review_superseded",
  "workspace_hooks_snapshot_mismatch",
  "workspace_hooks_revoked",
]);
const HOOK_ZCODES_DECISION = "That was ZCode's decision, for the reason in brackets; the bridge has no part in it.";

/**
 * One `warnings` entry for the hooks of the workspace ZCode did not run. Usually that is because
 * nobody has trusted the declaration they come from; the reason code in brackets is ZCode's own.
 * The turn goes on without them: measured on ZCode 4.2.0, the exit code was 0 and nothing else in
 * the result said that a hook had been left out. The entry names each hook with its event and its
 * file, and how often it was left out. The trust hint is given only when every reason is one that
 * trust ends. Its commands and its advice to start a new session come from ZCode's usage doc for
 * `zcode hooks trust`; the bridge has not run them.
 */
export function hookWarnings(skipped = []) {
  if (skipped.length === 0) return [];
  const hint = skipped.every((hook) => WAITING_FOR_TRUST.has(hook.reason)) ? HOOK_TRUST_HINT : HOOK_ZCODES_DECISION;
  const [only] = skipped;
  if (skipped.length === 1) {
    const times = only.count > 1 ? ` It was left out ${only.count} times.` : "";
    return [`${skippedHookNotice(only)}${times} The task went on without the hook. ${hint}`];
  }
  const reasons = [...new Set(skipped.map((hook) => hook.reason).filter(Boolean))];
  const listed = skipped
    .slice(0, LISTED_HOOKS)
    .map((hook) => `${hookName(hook)}${hook.source ? ` from ${hook.source}` : ""}${hook.count > 1 ? `, ${hook.count} times` : ""}`);
  const rest = skipped.length - LISTED_HOOKS;
  return [
    `ZCode did not run ${skipped.length} hooks declared in this project${reasons.length ? ` (${reasons.join(", ")})` : ""}: ` +
      `${listed.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}. The task went on without them. ${hint}`,
  ];
}

/** Lists persisted ZCode sessions (all, or one workspace) using a short-lived agent process. */
export async function fetchSessions({ cwd, limit = 50, env = process.env, home } = {}) {
  const workspace = cwd ? resolve(cwd) : undefined;
  const started = startAgent({ cwd: workspace ?? process.cwd() }, { env, home });
  try {
    return await listSessions(started.client, { workspace, limit });
  } finally {
    await started.client.close();
  }
}

/** What ZCode would do with the MCP servers of `cwd`. Read-only: nothing is connected. */
export async function fetchMcpStatus({ cwd = process.cwd(), env = process.env, home } = {}) {
  const workspace = resolve(cwd);
  const started = startAgent({ cwd: workspace }, { env, home });
  try {
    return await inspectMcpServers(started.client, { cwd: workspace });
  } finally {
    await started.client.close();
  }
}

/**
 * Trusts or un-trusts one workspace-declared server, the way the desktop settings page does.
 * The decision is stored by ZCode itself and applies to the desktop app as well.
 */
export async function changeMcpTrust({ cwd = process.cwd(), name, trusted, env = process.env, home } = {}) {
  const workspace = resolve(cwd);
  const started = startAgent({ cwd: workspace }, { env, home });
  try {
    const server = (await inspectMcpServers(started.client, { cwd: workspace })).find((entry) => entry.name === name);
    if (!server?.declarationDigest) {
      throw new BridgeError(
        `"${name}" is not a workspace-declared MCP server in ${workspace}. \`zcode-bridge mcp status\` lists what ZCode sees.`,
        { kind: "usage" },
      );
    }
    const outcome = await setWorkspaceMcpTrust(started.client, {
      cwd: workspace,
      name,
      declarationDigest: server.declarationDigest,
      trusted: trusted === true,
    });
    if (!outcome.accepted) {
      const changed = outcome.reasonCode === "workspace_mcp_declaration_changed";
      throw new BridgeError(
        `ZCode did not record the change for "${name}": ${outcome.reasonCode ?? "rejected"}.${changed ? " The workspace config changed while it was being read; retry." : ""}`,
        { kind: "mcp-trust" },
      );
    }
    return { cwd: workspace, name, trusted: trusted === true, sourcePaths: server.sourcePaths, accepted: true };
  } finally {
    await started.client.close();
  }
}

/**
 * Live check for `doctor`: starts the agent exactly like a task would and asks it two
 * read-only questions. Does not call the model, so it costs no tokens.
 */
export async function probeAgent({ env = process.env, home } = {}) {
  let started;
  const t0 = Date.now();
  try {
    started = startAgent({}, { env, home });
    const capabilities = await started.client.request("runtime/capabilities", {}, { timeoutMs: 60_000 });
    const sessions = await started.client.request("session/list", { limit: 1 }, { timeoutMs: 60_000 });
    return {
      ok: true,
      durationMs: Date.now() - t0,
      agentSource: started.environment.agent.source,
      protocolCapabilities: Object.keys(capabilities ?? {}),
      recentSessionCount: sessions?.sessions?.length ?? 0,
    };
  } catch (error) {
    return {
      ok: false,
      durationMs: Date.now() - t0,
      error: error.message,
      agentStderr: started?.client.stderrTail || null,
    };
  } finally {
    await started?.client.close();
  }
}
