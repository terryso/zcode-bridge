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
  accountModelsNotice,
  createRuntimeHeadersHandler,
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
import { BridgeError, ZCodeClient } from "./protocol.js";
import { describeRetryCause } from "./reporter.js";
import { MODES, listSessions, openSession, parseModelSelection, runTurn, transcriptFromMessages } from "./session.js";
import { RESULT_SCHEMA, classifyOutcome } from "./result.js";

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
  { env = process.env, home = homedir(), onEvent = () => {} } = {},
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

  // Only a task asks for account models; the read-only commands never touch the stored key.
  const account =
    request.accountModels === true
      ? loadAccountModels({ personal: environment.provider.personal, builtin: environment.provider.builtin })
      : null;
  const { handlers, record } = createHostHandlers({
    permissionPolicy: request.permissionPolicy,
    onPermission: request.onPermission,
    onUserInput: request.onUserInput,
    onEvent,
    // Set once the session is open; see host.js for what plan mode changes about permissions.
    planMode: () => sessionState.planMode,
    runtimePreferences: (scope) =>
      runtimePreferences(settings, {
        memoryEnabled: request.memoryEnabled,
        nativeSearchEnhancementsEnabled: request.nativeSearchEnhancementsEnabled,
        scope,
      }),
    replyLanguage: request.replyLanguage !== undefined ? request.replyLanguage : replyLanguage(settings),
    runtimeHeaders: account ? createRuntimeHeadersHandler(account, { onEvent }) : undefined,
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
  client.on("reverseRequest", (message) => {
    if (!handlers[message.method]) unsupportedHostRequests.add(message.method);
  });
  client.start();
  return { client, environment, settings, mcp, record, sessionState, unsupportedHostRequests, account };
}

/**
 * A frame as `--record-wire` may write it. The answer to a credential request carries the coding
 * plan key, and a wire dump is a debugging file that gets shared: the key is left out of it.
 */
export function withoutCredentials(message) {
  const auth = message?.result?.requestAuth;
  if (!auth || typeof auth !== "object") return message;
  return { ...message, result: { ...message.result, requestAuth: "<redacted>" } };
}

function validateRequest(request) {
  if (!String(request.text ?? "").trim()) {
    throw new BridgeError("No task text given. Pass it as an argument, with --file <path>, or pipe it on stdin with `-`.", { kind: "usage" });
  }
  if (request.mode !== undefined && request.mode !== null && !MODES.includes(request.mode)) {
    throw new BridgeError(`Unknown --mode "${request.mode}". Expected one of: ${MODES.join(", ")}`, { kind: "usage" });
  }
  if (request.permissionPolicy !== undefined && !PERMISSION_POLICIES.includes(request.permissionPolicy)) {
    throw new BridgeError(`Unknown --permission-policy "${request.permissionPolicy}". Expected: ${PERMISSION_POLICIES.join(", ")}`, { kind: "usage" });
  }
  if (request.trustWorkspaceMcp === true && request.includeWorkspaceMcp === false) {
    throw new BridgeError("--trust-workspace-mcp and --no-workspace-mcp contradict each other.", { kind: "usage" });
  }
  const cwd = resolve(request.cwd ?? process.cwd());
  if (!isDirectory(cwd)) {
    throw new BridgeError(`--cwd "${cwd}" is not an existing directory.`, { kind: "usage" });
  }
  return {
    ...request,
    cwd,
    model: request.model ? parseModelSelection(request.model) : undefined,
    // On unless a caller says otherwise; startAgent reads the stored key only for a task.
    accountModels: request.accountModels !== false,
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
 * so `response` is the agent's last answer and `turnCount` says how many turns it took.
 *
 * `request`: { text, cwd, mode, sessionId, model, thoughtLevel, permissionPolicy, timeoutMs,
 *             mcpConfig, includeUserMcp, includeWorkspaceMcp, trustWorkspaceMcp, memoryEnabled,
 *             replyLanguage, accountModels, recordWire, resumedFromPlan, onPermission, onUserInput, runId }
 * `mode` is always honored here — callers decide whether a resumed session's mode may change
 * (see openSession) by omitting `mode` for resumed sessions unless it was set explicitly.
 * `resumedFromPlan` (set by the CLI from its own run records) only adds a warning: it tells the
 * caller that a session last run in plan mode is now continued without plan.
 * `accountModels` (default true) makes `account:<plan>/<model>` ids available from the coding plan
 * key ZCode has stored (src/account.js).
 */
export async function executeTask(request, { env = process.env, home, onEvent = () => {}, signal } = {}) {
  const validated = validateRequest(request);
  const events = (type, data) => onEvent(type, data);
  const started = startAgent(validated, { env, home, onEvent: events });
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
    turn = await runTurn(client, {
      sessionId: session.sessionId,
      cwd: validated.cwd,
      text: validated.text,
      inputId: validated.inputId ?? `bridge-${randomUUID()}`,
      timeoutMs: validated.timeoutMs ?? 0,
      signal,
      onEvent: events,
    });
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
  // `messages` feeds the transcript below and `modelRetries` the warnings; neither is in the document.
  const { messages, modelRetries, ...turnResult } = turn;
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
    // `zcode-bridge show`; stripped from `run` / `wait` stdout to keep those readable.
    transcript: transcriptFromMessages(messages, { cwd: validated.cwd }),
    permissions: started.record.permissions,
    questions: started.record.questions,
    // Things that did not stop the task but explain it: servers the bridge could not pass,
    // workspace servers ZCode has not trusted, trust that could not be recorded, model requests
    // ZCode had to retry. Then what was approved or refused on the user's behalf: a refusal
    // leaves the turn a success.
    warnings: [...warnings, ...permissionWarnings(started.record.permissions), ...retryWarnings(modelRetries)],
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
