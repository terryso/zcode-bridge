// Which of a run's credential sources are out of quota, and until when.
//
// ZCode answers a model request whose plan quota is used up with error 1308 and the time the
// window resets ("已达到 5 小时的使用上限。您的限额将在 2026-12-10 15:45:00 重置", measured on
// ZCode 0.18.4 with a BigModel account). The bridge writes that down, so that the next run inside
// the window starts on another source instead of failing first. One failed turn costs little; in a
// run with several subagents, each of them would fail before the run got to the switch.
//
// The file names sources and times and nothing else.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const QUOTA_FILE = "quota.json";
/** How long a source counts as out of quota when ZCode's message names no reset time. */
const DEFAULT_EXHAUSTED_MS = 15 * 60_000;
const RESET_TIME = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;

export const quotaFile = (home) => join(home, QUOTA_FILE);

/** The remembered state: `{<source>: {exhaustedUntil, code, at}}`. Unreadable counts as empty. */
export function readQuotaState(home) {
  try {
    const state = JSON.parse(readFileSync(quotaFile(home), "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : {};
  } catch {
    return {};
  }
}

/** When the source's quota is back; 0 when nothing says it is out. */
export function exhaustedUntil(state, source, now = Date.now()) {
  const until = Date.parse(state?.[source]?.exhaustedUntil ?? "");
  return Number.isFinite(until) && until > now ? until : 0;
}

/**
 * The reset time out of ZCode's message. BigModel gives it in Beijing time whatever the machine's
 * zone is set to, so it is read as that. A time that cannot be read, or that already lies in the
 * past (a message in some other zone), counts as a quarter of an hour from now.
 */
export function quotaResetTime(message, now = Date.now()) {
  const match = RESET_TIME.exec(String(message ?? ""));
  if (!match) return now + DEFAULT_EXHAUSTED_MS;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const until = Date.UTC(year, month - 1, day, hour - 8, minute, second);
  return Number.isFinite(until) && until > now ? until : now + DEFAULT_EXHAUSTED_MS;
}

/** Remembers that `source` is out of quota until `until`. Never throws: it is an optimization. */
export function markExhausted(home, source, { until, code, now = Date.now() }) {
  try {
    mkdirSync(dirname(quotaFile(home)), { recursive: true, mode: 0o700 });
    const state = readQuotaState(home);
    for (const [name, entry] of Object.entries(state)) {
      if (!(Date.parse(entry?.exhaustedUntil) > now)) delete state[name];
    }
    state[source] = { exhaustedUntil: new Date(until).toISOString(), code: String(code ?? ""), at: new Date(now).toISOString() };
    const temporary = `${quotaFile(home)}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(temporary, quotaFile(home));
  } catch {
    // The next run then pays one failed turn before it switches, as it would without the file.
  }
  return until;
}
