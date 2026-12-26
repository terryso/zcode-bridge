// Mirrors the ZCode desktop app's own settings so that bridge-launched sessions behave like
// sessions started from the desktop UI. Source of truth for the mapping:
// packages/services/src/node.ts (resolveSessionRuntimePreferences) in zai-org/ZCode.

import { readFileSync } from "node:fs";
import { isFile } from "./env.js";

const TOOL_SEARCH_MODES = ["auto", "native", "local", "off"];

/** The desktop app's persisted settings (`<~/.zcode>/v2/setting.json`), or null when absent. */
export function readDesktopSettings(settingsFile) {
  if (!isFile(settingsFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Answer to the agent's `session/requestRuntimePreferences` reverse request.
 * The schema is strict: only these keys may be present.
 */
export function runtimePreferences(settings, { memoryEnabled, nativeSearchEnhancementsEnabled, interactive } = {}) {
  const s = settings ?? {};
  return {
    askUserQuestionAutoResolutionEnabled: interactive ? false : s.askUserQuestionAutoResolutionEnabled !== false,
    nativeSearchEnhancementsEnabled:
      nativeSearchEnhancementsEnabled ?? (s.nativeSearchEnhancementsEnabled !== false),
    toolSearchMode: TOOL_SEARCH_MODES.includes(s.toolSearchMode) ? s.toolSearchMode : "off",
    totalTokensReminderEnabled: s.totalTokensReminderEnabled === true,
    agentAlwaysBackgroundEnabled: s.agentAlwaysBackgroundEnabled !== false,
    memoryEnabled: memoryEnabled ?? s.memoryEnabled === true,
    modelContextBudgetStrategy: "preflight-v1",
  };
}

/** Answer to `session/readReplyLanguage`: the desktop "回复语言" free-text setting, or null. */
export function replyLanguage(settings) {
  const value = settings?.replyLanguage;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 256) : null;
}
