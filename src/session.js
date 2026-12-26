// Session layer on top of the protocol client: open or continue a session, run one prompt
// turn to completion, and turn the event stream into a structured result.

import { relative } from "node:path";
import { BridgeError } from "./protocol.js";

export const MODES = ["plan", "build", "edit", "yolo", "guarded"];
/** Legacy stream profile: live push, no replay snapshots (same as the desktop app). */
export const DELIVERY_KIND = "desktop-continuous";

/**
 * How the bridge names a workspace in protocol calls. Local workspaces have no separate
 * identity (`buildWorkspaceRef` in the agent falls back to the path), which is what keeps
 * workspace MCP trust interchangeable with the desktop app.
 */
export function workspaceRef(cwd) {
  return { workspacePath: cwd, workspaceKey: cwd };
}

const STOP_GRACE_MS = 15_000;
const DEFAULT_MAX_OUTPUT_CHARS = 4_000;
/** What `shapeTurn` is given when a run is stopped before its prompt goes out. */
const STOPPED_BEFORE_SEND = { type: "turn.completed", payload: { resultType: "cancelled", response: "" }, turnId: null };
/** How often the background job list is read while jobs run and no turn is active. */
const BACKGROUND_POLL_MS = 2_500;
/**
 * How long the agent may take to start a turn of its own after the last sign of background
 * work. A sign is a job finishing or a turn ending: a notification that queued behind a turn
 * starts its turn once that turn is over.
 *
 * The agent's source has no timer in this path. A finished job queues its notification in the
 * same step that marks it completed (subagent/runner.ts: `registry.update` then
 * `enqueueBackgroundNotification`), and the command queue hands it over at once. Measured on
 * ZCode 0.18.4 in three runs, the reporting turn began 3, 4 and 8 ms after whichever came last,
 * a turn ending or a job finishing. The window is one polling interval: far wider than that,
 * for slow machines and for agent versions to come, and it costs time only once, at the end of
 * a run that had background work.
 */
const BACKGROUND_QUIET_MS = 2_500;

/**
 * Reasoning levels the bridge picks for a model that was selected without one.
 *
 * ZCode's own default for a model picked without a level is its highest one, which is "max" for
 * GLM-5.4 (measured on ZCode 0.18.4). The user asked for GLM-5.4 to run at "high" instead; every
 * other model keeps ZCode's default, `reasoning.defaultLevel` in the session's model list.
 */
const PREFERRED_REASONING_LEVELS = { "GLM-5.4": "high" };

const selectionLabel = (selection) => `${selection.providerId}/${selection.modelId}`;

/** ZCode's entry for one model in `settings.model.available`, or null when it is not listed. */
function modelEntry(available, selection) {
  return (
    (available ?? []).find(
      (entry) => entry?.ref?.providerId === selection.providerId && entry.ref.modelId === selection.modelId,
    ) ?? null
  );
}

/** The level a model runs at when nobody chose one: "high" for GLM-5.4, ZCode's default otherwise. */
export function preferredReasoningLevel(selection, available) {
  if (PREFERRED_REASONING_LEVELS[selection.modelId]) return PREFERRED_REASONING_LEVELS[selection.modelId];
  const reasoning = modelEntry(available, selection)?.reasoning;
  return reasoning?.defaultLevel ?? reasoning?.levels?.at(-1)?.value ?? null;
}

/** Parses `providerId/modelId[$reasoningLevel]` (the product's own picker format). */
export function parseModelSelection(value) {
  const raw = String(value ?? "").trim();
  const [identity, reasoningLevel] = raw.split("$");
  const separator = identity.indexOf("/");
  if (separator <= 0 || separator === identity.length - 1) {
    throw new BridgeError(
      `--model expects "providerId/modelId" (optionally followed by "$reasoningLevel"), got "${value}"`,
      { kind: "usage" },
    );
  }
  return {
    providerId: identity.slice(0, separator),
    modelId: identity.slice(separator + 1),
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

/**
 * Creates a session, or resumes a persisted one.
 *
 * `mode` is only sent when explicitly chosen: on a resumed session it goes through
 * `session/setMode`, which also stores the mode as the project's default — a side effect an
 * unattended run should not cause implicitly.
 *
 * A model given without a reasoning level gets one (see PREFERRED_REASONING_LEVELS); a level the
 * caller gave is used as is. A continued session that is given neither keeps the model and the
 * level it already has.
 *
 * Returns `{sessionId, continued, permissionMode, model, availableModels, title, notes}`;
 * `availableModels` is ZCode's whole model list for the session, and `notes` are things that did
 * not stop the run (a default level ZCode would not accept).
 */
export async function openSession(client, { cwd, sessionId, mode, model, thoughtLevel, mcpServers }) {
  if (mode && !MODES.includes(mode)) {
    throw new BridgeError(`Unknown mode "${mode}". Expected one of: ${MODES.join(", ")}`, { kind: "usage" });
  }
  const workspace = workspaceRef(cwd);
  const extra = mcpServers?.length ? { mcpServers } : {};
  const notes = [];

  let snapshot;
  let continued = false;
  // The whole model list is in exactly one answer, this one. Every later snapshot (after
  // session/setModel, session/setMode, session/read) lists only the current model on purpose:
  // "the provider catalog belongs to the app and should not travel with every session/read and
  // setModel answer" (mapSessionSettings, modelAvailability "current"). Measured on ZCode 0.18.4:
  // session/create lists six models, the setModel answer that follows lists one.
  let availableModels;
  if (sessionId) {
    snapshot = await client.request("session/resume", { sessionId, workspace, ...extra });
    availableModels = snapshot?.settings?.model?.available ?? [];
    continued = true;
    if (mode) snapshot = await client.request("session/setMode", { sessionId, mode });
  } else {
    // The model is not chosen here. `session/create` takes it as an identity only: measured on
    // ZCode 0.18.4, the level in `model.options` is dropped, and a model that needs one is
    // rejected with "Reasoning level is required for …". So the session opens on ZCode's own
    // default and an explicit choice is made afterwards with `session/setModel`.
    snapshot = await client.request("session/create", {
      workspace,
      ...(mode ? { mode } : {}),
      ...(!model && thoughtLevel ? { thoughtLevel } : {}),
      ...extra,
    });
    availableModels = snapshot?.settings?.model?.available ?? [];
  }
  const id = snapshot?.session?.sessionId ?? sessionId;
  const session = snapshot?.session ?? {};
  // The flag is read by the desktop host, which persists the workspace's "last used" model on
  // the agent's behalf. `false` says that this run's choice is not that.
  const notWorkspaceDefault = { persistAsWorkspaceLastUsed: false };

  if (model) {
    const explicit = model.options?.reasoningLevel ?? thoughtLevel;
    const level = explicit ?? preferredReasoningLevel(model, availableModels);
    if (!level) {
      // Not in what session/create listed, so there is no default level to give it. With a level
      // it would be tried and ZCode would say whether it exists; without one there is nothing to send.
      const offered = (availableModels ?? []).map((entry) => selectionLabel(entry.ref)).join(", ");
      throw new BridgeError(
        `--model "${selectionLabel(model)}" is not among the models ZCode offers this session (${offered || "it listed none"}), ` +
          `and it came without a reasoning level, so there is nothing to try it with. ` +
          `Pick one of those, or pass "providerId/modelId$level" to try this one anyway.`,
        { kind: "usage" },
      );
    }
    snapshot = await changeModel(
      client,
      "session/setModel",
      { sessionId: id, model: { providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel: level } }, ...notWorkspaceDefault },
      `--model "${selectionLabel(model)}$${level}"`,
    );
  } else if (thoughtLevel) {
    snapshot = await changeModel(
      client,
      "session/setThoughtLevel",
      { sessionId: id, thoughtLevel, ...notWorkspaceDefault },
      `--thought-level "${thoughtLevel}"`,
    );
  } else if (!continued) {
    // A new session and nobody chose a level: ZCode picked its default; GLM-5.4 gets "high".
    const current = snapshot?.settings?.model?.current ?? session.model ?? null;
    const level = current ? preferredReasoningLevel(current, availableModels) : null;
    if (level && level !== current?.options?.reasoningLevel) {
      try {
        snapshot = await client.request("session/setThoughtLevel", { sessionId: id, thoughtLevel: level, ...notWorkspaceDefault });
      } catch (error) {
        // The preference is worth a note, not a failed run.
        notes.push(`ZCode did not accept the reasoning level "${level}" for ${selectionLabel(current)}: ${error.message}`);
      }
    }
  }

  const settings = snapshot?.settings ?? {};
  return {
    sessionId: id,
    continued,
    // `settings.permission.mode` is the effective permission mode; the legacy
    // `projection.mode` / `session.mode` fields always say "build" and must not be used.
    //
    // There is no field for plan: it is a runtime flag (`planEnabled`) that a `mode: "plan"`
    // create sets and that every snapshot field reports as "build". executeTask therefore
    // decides "plan" from what the run asked for, never from the snapshot.
    permissionMode: settings.permission?.mode ?? (mode === "plan" ? "build" : mode) ?? null,
    model: settings.model?.current ?? session.model ?? null,
    availableModels,
    title: session.title ?? null,
    notes,
  };
}

/** Runs a model or level change; what ZCode refuses is the caller's mistake, hence a usage error. */
async function changeModel(client, method, params, describe) {
  try {
    return await client.request(method, params);
  } catch (error) {
    if (error.kind !== "protocol") throw error;
    throw new BridgeError(`ZCode rejected ${describe}: ${error.message}`, { kind: "usage", code: error.code, data: error.data });
  }
}

/** The token fields of a turn's `usage`, and so of `subagentUsage`. */
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"];
/**
 * The error codes with which ZCode says a plan's quota is used up. 1308 is the 5-hour limit of a
 * coding plan, with the reset time in the message (measured on ZCode 0.18.4).
 */
const QUOTA_ERROR_CODES = new Set(["1308"]);

/**
 * What ZCode's telemetry says about the model requests made while a run is on.
 *
 * ZCode reports its own doings in `v4/telemetry/event` notifications: one per request that
 * starts, completes or is retried, and one per streamed chunk. They arrive on this connection for
 * every session the agent runs for it — the run's own and each subagent's child session. Nothing
 * else on the wire says what a subagent cost: a turn's `usage` is its own session's. Summed per
 * session, the use reported here equalled what ZCode itself recorded, for the run's own session
 * and for each of six subagents (measured on ZCode 0.18.4).
 *
 * This is a telemetry channel, not part of the task protocol. A ZCode that sends none of it
 * reports no subagent use and no retries; nothing else changes.
 */
function createTelemetry({ sessionId, onEvent }) {
  const agents = new Map(); // childSessionId → the type of the agent that runs it
  const requests = new Map(); // requestId → an amount per field, for the subagents' sessions only
  const retries = [];

  const onNotification = (params) => {
    if (params?.kind === "usage.delta" && typeof params.sessionId === "string" && params.sessionId !== sessionId) {
      if (!Number.isFinite(params.totalTokens)) return;
      const tokens = {};
      for (const field of USAGE_FIELDS) tokens[field] = Number.isFinite(params[field]) ? params[field] : 0;
      requests.set(params.requestId ?? Symbol(), tokens);
      return;
    }
    if (params?.kind === "model.request.status" && params.status === "model_retry_scheduled") {
      const retry = {
        reason: params.reason ?? null,
        statusCode: params.statusCode ?? null,
        attempt: params.attempt ?? null,
        maxAttempts: params.maxAttempts ?? null,
        delayMs: params.delayMs ?? null,
        // Like a tool call: the session's own request comes without an agent, a subagent's with its type.
        agentType: params.sessionId === sessionId ? null : (agents.get(params.sessionId) ?? "subagent"),
      };
      retries.push(retry);
      onEvent("model.retry", retry);
      return;
    }
    // The plan's quota is used up. Every session reports it here, a subagent's included, and for
    // them nothing else on the wire says so (measured on ZCode 0.18.4: the session's own turn
    // also ends with `turn.failed`, carrying the same code and message).
    if (params?.kind === "turn.terminal" && params.status === "failed" && QUOTA_ERROR_CODES.has(String(params.errorCode))) {
      onEvent("quota.exhausted", {
        code: String(params.errorCode),
        message: typeof params.errorMessage === "string" ? params.errorMessage : null,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : null,
        agentType: params.sessionId === sessionId ? null : (agents.get(params.sessionId) ?? "subagent"),
      });
    }
  };

  return {
    onNotification,
    retries,
    /** Remembers which agent runs a child session, so the lines about it can name it. */
    noteAgent(childSessionId, agentType) {
      agents.set(childSessionId, agentType);
    },
    /** The subagents' requests summed, in the shape of a turn's `usage`; null when none was reported. */
    subagentUsage() {
      if (requests.size === 0) return null;
      const total = { modelRequestCount: requests.size };
      for (const field of USAGE_FIELDS) {
        total[field] = [...requests.values()].reduce((sum, tokens) => sum + tokens[field], 0);
      }
      return total;
    },
  };
}

/**
 * One prompt → the turns it causes → a structured TurnResult (see `shapeTurn`).
 *
 * After the prompt's own turn ends the agent may still be working: a tool that runs in the
 * background (a subagent, a background shell) reports back by starting a turn of its own, and
 * that turn can start more background work. The bridge waits for those turns until a turn ends
 * with no background job left, so the result is the agent's last word on the task and not the
 * "launched in the background" message in between (measured on ZCode 0.18.4: the first turn
 * ended at 21 s, the turn with the subagent's answer at 25–29 s).
 *
 * A job may also finish before the prompt's turn does; its reporting turn then starts the moment
 * that turn is over (measured: 8 ms later, while the bridge's first read of the job list was
 * still out), so the wait looks at three things before it ends the run: no turn the agent
 * started is running, no job is running, and a quiet window has passed since the last turn
 * ended or job finished (BACKGROUND_QUIET_MS).
 *
 * A stop, a timeout and the agent exiting mean here what they mean during the prompt's own turn.
 */
export async function runTurn(client, {
  sessionId, cwd, text, inputId, timeoutMs = 0, signal, onEvent = () => {}, interaction,
  quietMs = BACKGROUND_QUIET_MS, pollMs = BACKGROUND_POLL_MS,
}) {
  await client.request("session/subscribe", { sessionId, deliveryKind: DELIVERY_KIND });

  const turn = {
    turnId: undefined,
    userMessageId: undefined,
    // Messages whose answers belong to this run: the prompt's own and those of follow-up turns.
    parentMessageIds: new Set(),
    text: "",
    tools: new Map(),
    fileChangeItems: null,
    title: null,
    // Hooks of the workspace ZCode reported as not run, one entry per hook. Not part of the
    // document: executeTask turns them into a warning.
    skippedHooks: [],
  };
  // Turns the agent starts on its own. `active` is the one running; `ends` holds the end events
  // the waiting loop has not taken yet, so a turn that starts and ends while the loop is reading
  // the job list is not lost.
  const follow = { active: null, ends: [] };
  const telemetry = createTelemetry({ sessionId, onEvent });
  let ownTurnEnded = false;
  let lastTurnEndedAt = Date.now();
  let wake = null; // ends the current idle wait early
  let resolveEnd;
  const ended = new Promise((resolve) => {
    resolveEnd = resolve;
  });
  let stopReason = null; // "timeout" | "stopped" | null
  let stopRequested = false;
  let forceEnd;
  const forced = new Promise((resolve) => {
    forceEnd = () => resolve({ type: "forced", payload: {}, turnId: follow.active ?? turn.turnId });
  });
  // The third way a turn can end is the agent process going away. No request is pending here to
  // fail on it, so without this the wait never settles. It resolves rather than rejects: an exit
  // that lands after the race is over must stay harmless.
  let agentGone;
  let exitInfo = null;
  const exited = new Promise((resolve) => {
    agentGone = (exit) => {
      exitInfo = exit;
      resolve({ type: "agent-exit", exit });
    };
  });
  const timers = [];

  // `session/stop` makes the agent end its turn with resultType "cancelled". If it does not
  // react within the grace period we stop waiting and report the turn as interrupted.
  // Between two turns there is nothing to stop: the background jobs die with the agent process,
  // which executeTask closes as soon as this returns.
  //
  // A stop is delivered at most once, to whichever turn is running when it lands — or starts
  // afterwards. The second case is real (reproduced against the fake agent, after reading the
  // code against the lifecycle model): a stop that lands while no turn is known to be running
  // reaches no turn, and the reporting turn can start before the waiting loop next runs, while
  // the job list is still being read. Before this, the run went on with that turn to its natural
  // end and reported what it happened to end as.
  let stopDelivered = false;
  const stopRunningTurn = () => {
    if (stopDelivered) return;
    stopDelivered = true;
    const grace = setTimeout(forceEnd, STOP_GRACE_MS);
    grace.unref?.();
    timers.push(grace);
    client.request("session/stop", { sessionId }, { timeoutMs: 10_000 }).catch((error) => {
      onEvent("stop.failed", { message: error.message });
    });
  };
  const requestStop = () => {
    if (stopRequested) return;
    stopRequested = true;
    if (!ownTurnEnded || follow.active !== null) stopRunningTurn();
    wake?.();
  };

  /** Resolves "timer" after `ms` (never, when 0) or "event" when `wake` is called. */
  const sleep = (ms) =>
    new Promise((settle) => {
      const timer = ms > 0 ? setTimeout(() => settle("timer"), ms) : null;
      timer?.unref?.();
      wake = () => {
        clearTimeout(timer);
        settle("event");
      };
    });
  /** An idle wait, ended as well by the grace period running out or by the agent exiting. */
  const idle = (ms) => Promise.race([sleep(ms), forced.then(() => "forced"), exited.then(() => "exited")]);

  /**
   * The session's background jobs and whether a turn is running, or null when ZCode could not
   * say. Both come from one snapshot, so they describe one moment.
   */
  const readJobs = async () => {
    try {
      // "index" leaves out tool output and reasoning: only the job list is of interest here.
      const snapshot = await client.request(
        "session/read",
        { sessionId, messageLimit: 1, contentProfile: "index" },
        { timeoutMs: 30_000 },
      );
      const projection = snapshot?.projection ?? {};
      const jobs = Array.isArray(projection.backgroundJobs) ? projection.backgroundJobs : [];
      // A turn other than the prompt's own. The prompt's turn is over by the time this runs, but
      // a snapshot made just before its end could still name it.
      const current = projection.currentTurnId;
      return { jobs, turnRunning: projection.status === "running" && typeof current === "string" && current !== turn.turnId };
    } catch (error) {
      onEvent("background.failed", { message: error.message });
      return null;
    }
  };

  /**
   * Waits for the turns the agent starts on its own. Returns `{chain, outcome}`: the end events
   * of every turn that ran, the prompt's own first, and the one the report is built from.
   * Throws when the agent exits and no stop is in flight.
   */
  const forcedEnd = (previous) => ({ type: "forced", payload: {}, turnId: follow.active ?? previous?.turnId ?? null });
  const drain = async (first) => {
    const chain = [first];
    const startedAt = Date.now();
    const unstamped = new Map(); // job → when this run first saw it finished without a timestamp
    let waiting = false; // said so for the current idle period
    let waited = false;
    const check = (what) => {
      if (what === "exited" && !stopRequested) {
        throw BridgeError.fromExit(exitInfo, "ZCode agent exited while background work was still running");
      }
      return what;
    };
    /** Ends the run when a stop's grace period ran out, or the agent left during that stop. */
    const cutShort = (what) => what === "forced" || (what === "exited" && stopRequested);
    /** Waits while nothing else can move; true when the run was cut short. */
    const interrupted = async (ms) => {
      // A stop that landed just before this wait would only be seen when the wait ends.
      if (stopRequested) return false;
      return cutShort(check(await idle(ms)));
    };
    for (;;) {
      if (follow.ends.length) {
        const end = follow.ends.shift();
        chain.push(end);
        waiting = false;
        // A follow-up turn that failed or was cancelled ends the run like a failed prompt turn.
        if (end.type !== "turn.completed" || end.payload?.resultType !== "success") break;
        if (stopRequested) {
          // It finished before the stop landed: report it as the success it was, and end there.
          stopReason = null;
          break;
        }
        continue;
      }
      if (follow.active) {
        // A turn is running. Its end event ends this wait, and so do a stop's grace period and
        // the agent leaving during that stop.
        if (cutShort(check(await idle(0)))) return { chain, outcome: forcedEnd(chain.at(-1)) };
        continue;
      }
      // Stopped between turns. The report keeps the last answer and says it is not the whole task.
      if (stopRequested) return { chain, outcome: stoppedBetweenTurns(chain.at(-1)) };
      // As far as the bridge has heard, no turn is running. The job list says whether work is
      // still going on, and the same snapshot says whether a turn is running whose start the
      // bridge has not been told of yet. Measured on ZCode 0.18.4: the reporting turn started
      // 8 ms after the prompt's turn ended, and the first of these reads was answered 71 ms
      // after that end, already naming the new turn.
      const snapshot = await readJobs();
      // The read took time: a turn may have started or ended meanwhile.
      if (follow.ends.length || follow.active || stopRequested) continue;
      if (snapshot === null) {
        // The list could not be read. Give a reporting turn one window to start, then give up.
        const what = await idle(quietMs);
        if (cutShort(check(what))) return { chain, outcome: forcedEnd(chain.at(-1)) };
        if (follow.ends.length || follow.active || stopRequested) continue;
        break;
      }
      const { jobs, turnRunning } = snapshot;
      for (const job of jobs) {
        if (job?.taskId && job.status && job.status !== "running" && job.completedAt === undefined && !unstamped.has(job.taskId)) {
          unstamped.set(job.taskId, Date.now());
        }
      }
      const running = jobs.filter((job) => job?.status === "running");
      if (running.length || turnRunning) {
        waited = true;
        if (!waiting) {
          waiting = true;
          onEvent("background", { phase: "wait", startedAt, jobs: running.map(describeJob) });
        }
        if (await interrupted(pollMs)) return { chain, outcome: forcedEnd(chain.at(-1)) };
        continue;
      }
      // Nothing was ever left in the background, so nothing can report back: a run without
      // background work ends here, one read after its turn.
      if (jobs.length === 0 && chain.length === 1) break;
      const left = backgroundQuietMs({ jobs, unstamped, lastTurnEndedAt, now: Date.now(), quietMs });
      if (left <= 0) break;
      if (await interrupted(left)) return { chain, outcome: forcedEnd(chain.at(-1)) };
    }
    if (waited || chain.length > 1) {
      onEvent("background", { phase: "done", startedAt, turnCount: chain.length - 1, stopped: stopRequested });
    }
    return { chain, outcome: chain.at(-1) };
  };

  /** A hook ZCode reported as not run (see isLeftOutHook). One entry per hook; each further report of it only counts. */
  const noteSkippedHook = (payload) => {
    const stringOf = (value) => (typeof value === "string" && value ? value : null);
    const hook = {
      key: stringOf(payload.hookSource) ?? JSON.stringify([payload.hookEventName, payload.descriptor?.sourcePath, payload.hookIndex]),
      event: stringOf(payload.hookEventName) ?? "hook",
      source: stringOf(payload.descriptor?.sourcePath),
      matcher: stringOf(payload.matcher),
      reason: stringOf(payload.errorCode),
      count: 1,
    };
    const seen = turn.skippedHooks.find((entry) => entry.key === hook.key);
    if (seen) {
      seen.count += 1;
      return;
    }
    turn.skippedHooks.push(hook);
    onEvent("warning", { message: skippedHookNotice(hook) });
  };

  const onNotification = (method, params) => {
    if (method === "v4/telemetry/event") return telemetry.onNotification(params);
    if (method !== "session/event" || params?.sessionId !== sessionId) return;
    const payload = params.payload ?? {};
    // The events that announce a subagent's calls are also the ones that say which agent runs its session.
    if (payload.childSessionId && payload.agentType) telemetry.noteAgent(payload.childSessionId, payload.agentType);
    switch (params.type) {
      case "turn.started": {
        // Ours echoes the prompt's inputId. An event without one counts as ours only until our
        // turn is known to be over: after that it is a turn the agent started on its own.
        const own =
          payload.inputId === inputId || (payload.inputId === undefined && turn.turnId === undefined && !ownTurnEnded);
        if (payload.messageId) turn.parentMessageIds.add(payload.messageId);
        // Only the original input can prove the origin of a request that omits
        // turnId. Background follow-up controls remain fail-closed.
        if (own && payload.inputId === inputId) interaction?.begin(sessionId, params.turnId);
        if (!own) {
          follow.active = params.turnId;
          // A stop that landed before this turn was announced found no turn to stop. This is the
          // turn it was meant for, so it is asked to stop the moment the bridge hears of it.
          if (stopRequested) stopRunningTurn();
          onEvent("turn.started", { turnId: params.turnId, followUp: true });
          wake?.();
          return;
        }
        turn.turnId = params.turnId;
        turn.userMessageId = payload.messageId;
        onEvent("turn.started", { turnId: params.turnId });
        return;
      }
      case "model.streaming": {
        if (payload.kind === "text_delta" && payload.delta) {
          turn.text += payload.delta;
          onEvent("text.delta", { delta: payload.delta });
        } else if (payload.kind === "tool_call" && payload.toolCallId) {
          const tool = upsertTool(turn, payload.toolCallId);
          tool.tool = payload.toolName ?? tool.tool;
          tool.input = payload.input ?? tool.input;
        }
        return;
      }
      case "tool.updated": {
        if (!payload.toolCallId) return; // "batch" summaries carry toolCallIds[], not a call
        const tool = upsertTool(turn, payload.toolCallId);
        // A subagent's calls reach the session's stream as these events alone, and only this one
        // carries their input and which agent made them (measured on ZCode 0.18.4: the calls of a
        // poteto-worker came as `tool_subagent_<agent>_<call>` ids with `agentType`, and no
        // `model.streaming` event before them). The session's own calls come without an input
        // here; theirs is read from the stored messages afterwards.
        if (payload.kind === "scheduled") {
          tool.tool = payload.toolName ?? tool.tool;
          tool.input = payload.input ?? tool.input;
          tool.agentType = payload.agentType ?? null;
        } else if (payload.kind === "started") {
          tool.tool = payload.toolName ?? tool.tool;
          tool.startedAt = payload.startedAt;
          onEvent("tool.start", { toolCallId: payload.toolCallId, tool: tool.tool, agentType: tool.agentType ?? null });
        } else if (payload.kind === "result") {
          tool.tool = payload.toolName ?? tool.tool;
          tool.output = payload.result?.content ?? tool.output;
          tool.success = payload.result?.success;
          tool.durationMs = payload.result?.perf?.totalMs ?? payload.duration ?? tool.durationMs;
          onEvent("tool.end", {
            toolCallId: payload.toolCallId,
            tool: tool.tool,
            agentType: tool.agentType ?? null,
            success: tool.success,
            durationMs: tool.durationMs,
          });
        } else if (payload.kind === "error") {
          // A call that fails before it has a result ends here, with the error in `payload.error`
          // and no `result` (measured on ZCode 0.18.4: an Agent call whose subagent cannot start).
          // The error is all the call produced, so it is what the report shows for it.
          tool.tool = payload.toolName ?? tool.tool;
          tool.output = payload.error?.message ?? tool.output;
          tool.success = false;
          onEvent("tool.end", {
            toolCallId: payload.toolCallId,
            tool: tool.tool,
            agentType: tool.agentType ?? null,
            success: false,
            durationMs: tool.durationMs,
          });
        }
        return;
      }
      case "session.updated": {
        if (Array.isArray(payload.items)) turn.fileChangeItems = payload.items;
        else if (Array.isArray(payload.fileChanges?.items)) turn.fileChangeItems = payload.fileChanges.items;
        // Every hook run is reported in an event of this type too (measured on ZCode 4.2.0).
        if (isLeftOutHook(payload)) noteSkippedHook(payload);
        return;
      }
      case "session.titleUpdated": {
        if (payload.title) turn.title = payload.title;
        return;
      }
      case "turn.completed":
      case "turn.failed": {
        interaction?.end(params.turnId, params.type === "turn.failed" ? "turn-failed" : "turn-ended");
        const mine =
          (payload.inputId !== undefined && payload.inputId === inputId) ||
          (turn.turnId !== undefined && params.turnId === turn.turnId) ||
          (payload.inputId === undefined && turn.turnId === undefined);
        lastTurnEndedAt = Date.now();
        if (!mine) {
          follow.ends.push({ type: params.type, payload, turnId: params.turnId });
          follow.active = null;
          wake?.();
          return;
        }
        if (ownTurnEnded) return; // the same end announced twice
        ownTurnEnded = true;
        resolveEnd({ type: params.type, payload, turnId: params.turnId });
        return;
      }
      default:
    }
  };
  client.on("notification", onNotification);

  const onAbort = () => {
    interaction?.close("stopped");
    stopReason ??= "stopped";
    void requestStop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Once a stop is in flight, the agent going away ends the wait exactly like the grace timer.
  const onExit = (exit) => {
    interaction?.close("owner-lost");
    return stopRequested ? forceEnd() : agentGone(exit);
  };
  client.on("exit", onExit);

  try {
    if (signal?.aborted) {
      // The stop was asked for before the listener existed (Ctrl-C or `stop` while the session
      // was still opening), so it never fired. Nothing was sent, so there is no turn to stop.
      return shapeTurn({ turn, outcome: STOPPED_BEFORE_SEND, sessionId, inputId, cwd, stopReason: "stopped", telemetry });
    }
    await client.request("session/send", { sessionId, content: text, inputId });
    if (timeoutMs > 0) {
      timers.push(
        setTimeout(() => {
          interaction?.close("timeout");
          stopReason ??= "timeout";
          onEvent("timeout", { timeoutMs });
          void requestStop();
        }, timeoutMs),
      );
    }
    let outcome = await Promise.race([ended, forced, exited]);
    if (outcome.type === "agent-exit") {
      throw BridgeError.fromExit(outcome.exit, "ZCode agent exited before the turn ended");
    }
    if (stopReason && outcome.payload?.resultType === "success") {
      // The turn finished before the stop landed; report it as the success it was.
      stopReason = null;
    }
    // The run goes on only when the turn succeeded and nothing asked it to stop: a failed turn
    // has nothing to wait for, and a stop is the caller's last word on the task.
    const succeeded = outcome.type === "turn.completed" && outcome.payload?.resultType === "success";
    let chain = [outcome];
    if (succeeded && !stopRequested) ({ chain, outcome } = await drain(outcome));
    // Nothing is left to stop once the waiting is over, and the transcript read below can take a
    // while. With the listener and the timer armed until `finally`, a stop that landed in there
    // relabeled an ended turn (measured: a success came out as stopped, exit 5).
    signal?.removeEventListener("abort", onAbort);
    for (const timer of timers) clearTimeout(timer);
    // The event above ends the turn; give the agent a moment to settle, then read the
    // authoritative messages so tool inputs/outputs come from the store, not the stream.
    if (outcome.type !== "forced") {
      turn.messages = await client.request("session/messages", { sessionId }).catch((error) => {
        onEvent("messages.failed", { message: error.message });
        return null;
      });
    }
    return shapeTurn({ turn, outcome, chain, sessionId, inputId, cwd, stopReason, telemetry });
  } catch (error) {
    if (error.kind === "protocol" && error.code === -32010) {
      throw new BridgeError(`A prompt is already running in session ${sessionId}`, {
        kind: "busy",
        code: error.code,
      });
    }
    throw error;
  } finally {
    interaction?.close("turn-ended");
    signal?.removeEventListener("abort", onAbort);
    for (const timer of timers) clearTimeout(timer);
    client.off("notification", onNotification);
    client.off("exit", onExit);
  }
}

function upsertTool(turn, toolCallId) {
  let tool = turn.tools.get(toolCallId);
  if (!tool) {
    tool = { toolCallId, tool: undefined, input: undefined, output: undefined };
    turn.tools.set(toolCallId, tool);
  }
  return tool;
}

/** The report of a run stopped between two turns: the last answer, marked as not the whole task. */
const stoppedBetweenTurns = (previous) => ({
  type: "turn.completed",
  turnId: previous?.turnId ?? null,
  payload: { resultType: "cancelled", response: previous?.payload?.response ?? "" },
});

/** What a progress line says about a background job. */
const describeJob = (job) => ({
  taskKind: job.taskKind ?? "unknown",
  status: job.status ?? null,
  description: job.description ?? job.toolName ?? null,
});

/**
 * How much longer the agent may take to start a turn of its own, once no turn and no job is
 * running.
 *
 * "Nothing is running" does not yet mean "nothing more is coming": a finished job reports back
 * in a turn of its own, and a job that finished while a turn was running reports back in a turn
 * that starts once that turn is over. So the window counts from the last of two moments: the
 * latest turn's end, and the latest job's end. For a job that ended without a timestamp,
 * `unstamped` says when the run first saw it ended, and that moment counts.
 *
 * A run that never had background work (`jobs` empty and no turn but the prompt's own) has
 * nothing to wait for; the caller ends it without asking here.
 */
export function backgroundQuietMs({ jobs, unstamped = new Map(), lastTurnEndedAt = 0, now = Date.now(), quietMs = BACKGROUND_QUIET_MS }) {
  let latest = lastTurnEndedAt;
  for (const job of jobs) {
    if (!job || job.status === "running") continue;
    const stamped = new Date(job.completedAt).getTime();
    const finished = Number.isFinite(stamped) ? stamped : unstamped.get(job.taskId);
    if (finished !== undefined) latest = Math.max(latest, finished);
  }
  // Never longer than the window itself: a timestamp from a clock that runs ahead of ours
  // would otherwise stretch it.
  return Math.min(quietMs, Math.max(0, quietMs - (now - latest)));
}

/** Sums what every turn in the chain reported; a field nobody reported stays null. */
function sumUsage(ends) {
  const sum = {};
  for (const [field, pick] of Object.entries({
    modelRequestCount: (usage, payload) => usage.modelRequestCount,
    inputTokens: (usage) => usage.inputTokens,
    outputTokens: (usage) => usage.outputTokens,
    cacheReadTokens: (usage) => usage.cacheReadTokens,
    cacheWriteTokens: (usage) => usage.cacheWriteTokens,
    totalTokens: (usage, payload) => usage.totalTokens ?? payload.tokenCount,
  })) {
    const values = ends
      .map((end) => pick(end.payload?.usage ?? {}, end.payload ?? {}))
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    sum[field] = values.length ? values.reduce((total, value) => total + value, 0) : null;
  }
  return sum;
}

/** Sum of what the turns reported, or null when none of them said. */
function sumDuration(ends) {
  const values = ends.map((end) => end.payload?.duration).filter((value) => typeof value === "number" && Number.isFinite(value));
  return values.length ? values.reduce((total, value) => total + value, 0) : null;
}

/** Short human-readable label for a tool call (file path, command, …). */
export function toolTitle(tool, input, cwd) {
  if (tool) return tool;
  if (!input || typeof input !== "object") return "";
  const path = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof path === "string") {
    const shown = cwd ? relative(cwd, path) || path : path;
    return shown.startsWith("..") ? path : shown;
  }
  if (typeof input.command === "string") return input.command.replace(/\s+/g, " ").slice(0, 120);
  if (typeof input.pattern === "string") return input.pattern;
  if (typeof input.url === "string") return input.url;
  if (typeof input.query === "string") return input.query.slice(0, 120);
  const text = JSON.stringify(input);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function truncate(text, maxChars) {
  if (typeof text !== "string") return text;
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars; full output is in the ZCode session]` : text;
}

/**
 * Merges live events with the stored messages into the result document. `chain` holds the end
 * event of every turn the run waited for; `outcome` is its last one.
 */
export function shapeTurn({
  turn, outcome, chain, sessionId, inputId, cwd, stopReason, telemetry, maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
}) {
  const ends = chain ?? [outcome];
  const payload = outcome?.payload ?? {};
  const interrupted = outcome?.type === "forced";
  const failed = outcome?.type === "turn.failed";
  const resultType = interrupted ? "interrupted" : failed ? "failed" : (payload.resultType ?? "success");
  const error = interrupted
    ? { message: "The turn did not end after a stop request; zcode-bridge stopped waiting.", code: null, turnPhase: null }
    : failed
      ? {
          message: payload.error?.message ?? "The turn failed without an error message",
          code: payload.error?.code ?? null,
          turnPhase: payload.turnPhase ?? null,
        }
      : null;

  // Stored messages are authoritative for tool input/output. Only assistant messages that
  // answer one of this run's user messages are considered: the prompt's own, and those of the
  // follow-up turns the agent started.
  const parents = turn.parentMessageIds ?? new Set(turn.userMessageId ? [turn.userMessageId] : []);
  if (Array.isArray(turn.messages?.messages)) {
    for (const message of turn.messages.messages) {
      if (message.info?.role !== "assistant") continue;
      if (parents.size && message.info.parentMessageId && !parents.has(message.info.parentMessageId)) continue;
      for (const part of message.parts ?? []) {
        if (part.type !== "tool" || !part.callId) continue;
        const tool = upsertTool(turn, part.callId);
        const state = part.state ?? {};
        tool.tool ??= typeof part.tool === "string" ? part.tool : undefined;
        if (state.input !== undefined) tool.input = state.input;
        if (state.output !== undefined) tool.output = state.output;
        // A call that failed has no output in the store; its error is kept as a string.
        else if (state.error !== undefined && state.error !== null) {
          tool.output = typeof state.error === "string" ? state.error : (state.error.message ?? tool.output);
        }
        if (state.status !== undefined) tool.status = state.status;
        // The store's title is often just the tool name; a path or command says more.
        if (state.title && state.title !== part.tool) tool.title = state.title;
        if (state.startedAt && state.completedAt) tool.durationMs = state.completedAt - state.startedAt;
      }
    }
  }

  const toolCalls = [...turn.tools.values()].map((tool) => ({
    toolCallId: tool.toolCallId,
    tool: tool.tool ?? "unknown",
    title: tool.title || toolTitle(null, tool.input, cwd),
    input: tool.input ?? null,
    output: truncate(
      typeof tool.output === "string" ? tool.output : tool.output === undefined ? null : JSON.stringify(tool.output),
      maxOutputChars,
    ),
    status: tool.status ?? (tool.success === undefined ? "unknown" : tool.success ? "completed" : "error"),
    durationMs: tool.durationMs ?? null,
    // The agent that made the call when it was not the session's own: a subagent's type.
    agentType: tool.agentType ?? null,
  }));

  return {
    ok: resultType === "success" && !stopReason,
    resultType,
    stopReason, // null | "timeout" | "stopped"
    response: typeof payload.response === "string" ? payload.response : turn.text,
    error,
    sessionId,
    inputId,
    turnId: outcome?.turnId ?? turn.turnId ?? null,
    title: turn.title,
    // Over every turn of the run, so a run that waited for background work counts as a whole.
    turnCount: ends.length,
    durationMs: sumDuration(ends),
    usage: sumUsage(ends),
    // What the subagents' own sessions used, as far as ZCode's telemetry reported it: null when
    // there was none or none was reported.
    subagentUsage: telemetry?.subagentUsage() ?? null,
    toolCalls,
    fileChanges: (turn.fileChangeItems ?? []).map((item) => ({
      path: item.path ?? null,
      additions: item.additions ?? 0,
      deletions: item.deletions ?? 0,
      toolNames: item.toolNames ?? [],
    })),
    // Raw stored messages, for the transcript; not part of the public result.
    messages: turn.messages ?? null,
    // Model requests ZCode retried, for executeTask's warnings; not part of the public result either.
    modelRetries: telemetry?.retries ?? [],
    // Hooks that were not run, for executeTask's warnings; not part of the public result either.
    skippedHooks: turn.skippedHooks ?? [],
  };
}

/**
 * Whether a hook report says the hook was not run at all, as a project's hooks are not while
 * nobody has trusted the declaration they come from. ZCode says "blocked" for that and for a hook
 * that did run and stopped the tool call, so the reason code is what tells them apart: only the
 * first comes with one, and it starts with "workspace_hook" (read from ZCode 4.2.0's source;
 * measured for workspace_hooks_pending_trust).
 */
function isLeftOutHook(payload) {
  return typeof payload.hookEventName === "string" && payload.outcome === "blocked" && String(payload.errorCode ?? "").startsWith("workspace_hook");
}

/** `SessionStart (startup)`: a hook's event and what it was set to match. */
export function hookName(hook) {
  return hook.matcher ? `${hook.event} (${hook.matcher})` : hook.event;
}

/** Said once per hook while the run goes on; the result's warning sums them up. */
export function skippedHookNotice(hook) {
  const where = hook.source ? ` declared in ${hook.source}` : "";
  return `ZCode did not run the ${hookName(hook)} hook${where}${hook.reason ? ` (${hook.reason})` : ""}.`;
}

/** Read-only transcript of a session: user prompts, assistant text and tool calls in order. */
export function transcriptFromMessages(result, { cwd, maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS } = {}) {
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  const transcript = [];
  for (const message of messages) {
    const info = message.info ?? {};
    const origin = info.semantics?.origin;
    if (info.role === "user") {
      // Synthetic context messages (environment, skills, date…) are not user prompts.
      if (origin && origin !== "real_user") continue;
      const text = (message.parts ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
      transcript.push({ role: "user", messageId: info.messageId ?? null, text });
      continue;
    }
    if (info.role !== "assistant") continue;
    const text = (message.parts ?? [])
      .filter((part) => part.type === "text" && part.text)
      .map((part) => part.text)
      .join("\n");
    const toolCalls = (message.parts ?? [])
      .filter((part) => part.type === "tool")
      .map((part) => ({
        toolCallId: part.callId ?? null,
        tool: typeof part.tool === "string" ? part.tool : null,
        title:
          (part.state?.title && part.state.title !== part.tool ? part.state.title : null) ||
          toolTitle(null, part.state?.input, cwd),
        input: part.state?.input ?? null,
        output: truncate(typeof part.state?.output === "string" ? part.state?.output : null, maxOutputChars),
        status: part.state?.status ?? null,
      }));
    if (text || toolCalls.length) {
      transcript.push({ role: "assistant", messageId: info.messageId ?? null, text, toolCalls });
    }
  }
  return transcript;
}

export async function readMessages(client, sessionId) {
  return client.request("session/messages", { sessionId });
}

export async function listSessions(client, { workspace, limit = 50 } = {}) {
  const result = await client.request("session/list", {
    ...(workspace ? { workspace: workspaceRef(workspace) } : {}),
    limit,
  });
  return (result.sessions ?? []).map((session) => ({
    sessionId: session.sessionId,
    title: session.title ?? null,
    status: session.status ?? null,
    mode: session.mode ?? null,
    createdAt: session.createdAt ?? null,
    updatedAt: session.updatedAt ?? null,
    workspacePath: session.workspace?.workspacePath ?? null,
  }));
}
