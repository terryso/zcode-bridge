// Library entry point for programmatic use from Node (>= 20).
//
//   import { runTask } from "zcode-bridge";
//   const result = await runTask({ text: "Summarize the failing tests", cwd: "/path/to/repo" });
//   console.log(result.response);
//
// The CLI in src/cli.js is a thin wrapper around the same functions.

// `export … from` below does not bind the name in this module, and runTask calls it.
import { executeTask } from "./bridge.js";

export { BridgeError, ZCodeClient, LineSplitter } from "./protocol.js";
export {
  changeMcpTrust,
  environmentProblems,
  executeTask,
  fetchMcpStatus,
  fetchSessions,
  probeAgent,
  startAgent,
} from "./bridge.js";
export { openSession, runTurn, parseModelSelection, preferredReasoningLevel, backgroundQuietMs, workspaceRef, MODES } from "./session.js";
export { CODING_PLAN_PAIRS, loadAccountModels } from "./account.js";
export { inspectEnvironment, resolveAgentCommand, resolveProviderConfig } from "./env.js";
export { loadMcpServers, inspectMcpServers, setWorkspaceMcpTrust } from "./mcp.js";
export { RESULT_SCHEMA, EXIT, classifyOutcome, errorDocument } from "./result.js";
export { RunStore, bridgeHome } from "./runs.js";

/**
 * Runs one task in a new or existing ZCode session and resolves with the result document
 * (README › Result document). Rejects with a BridgeError for usage/environment problems;
 * a failed turn resolves normally with `ok: false`.
 *
 * The run covers every turn the prompt causes. Work the agent leaves in the background (a
 * subagent, a background shell) is reported back in turns the agent starts on its own; the
 * bridge waits for them, so `response` is the agent's last answer and `turnCount` says how
 * many turns it took.
 *
 * @param object.text         Task prompt.
 * @param object.cwd          Workspace directory (default: process.cwd()).
 * @param object.sessionId    Continue this session instead of creating a new one.
 * @param object.mode         plan | build | edit | yolo | guarded. New sessions default to
 *                            guarded: nothing stops, but every command ZCode flags as dangerous
 *                            is on record in `permissions` and `warnings`.
 *                            Only pass it for a continued session if the mode should change.
 * @param object.model        "providerId/modelId[$reasoningLevel]". A model that comes without
 *                            a level gets one: "high" for GLM-5.4, ZCode's own default for other
 *                            models. Honored on a continued session too.
 * @param object.thoughtLevel Reasoning level for the run's model; wins over a level in `model`.
 * @param object.permissionPolicy  "allow" | "deny" for permission prompts (default: allow).
 * @param object.permissionConfig  Versioned JSON policy object (exclusive with permissionPolicy/onPermission).
 * @param object.onPermission async ({toolName, input, ...}) => "allow" | "deny" — relay prompts to a human.
 * @param object.onUserInput  async ({prompt, questions}) => userInput response — relay AskUserQuestion.
 * @param object.mcpConfig    Extra MCP servers file; includeUserMcp / includeWorkspaceMcp narrow the rest.
 * @param object.trustWorkspaceMcp  true to trust the MCP servers the workspace declares (default: never).
 * @param object.accountModels      false to keep `account:<plan>/<model>` ids unavailable. By
 *                            default the bridge delivers the account state to the agent and
 *                            answers its credential requests (src/account.js).
 * @param object.credential  "auto" (default) | "login" | "api-key" — which quota the requests of
 *                            account-plan models spend: the personal account's, then the coding
 *                            plan API key's when the first is out of quota or cannot be used.
 * @param object.timeoutMs    Stop the task after this many milliseconds (0 = no limit).
 * @param object.signal       AbortSignal; aborting stops the task gracefully. An abort that lands
 *                            after the turn has ended changes nothing: the result is the turn's own.
 * @param object.onEvent      (type, data) => void — progress events (tool.start, tool.end, text.delta, …).
 */
export async function runTask(object, options) {
  return executeTask(
    {
      permissionPolicy: object.permissionConfig === undefined ? "allow" : undefined,
      ...object,
      mode: object.mode ?? (object.sessionId ? undefined : "guarded"),
    },
    options,
  );
}
