// Account-plan models in an app-server agent: `account:<plan>/<model>`.
//
// An agent started as `zcode app-server` owns no account: its account overlay begins empty, so
// `account:` models are missing, and a subagent whose definition names one fails to start with
// "Account connection unavailable". The desktop app fills the overlay in from its own login, in
// two steps (docs/protocol.md, "账号是怎么交给 agent 的"):
//
//   1. provider/updateAccountConfig                which plans exist and which one is current — no secrets
//   2. interaction/requestProviderRuntimeHeaders   the credential for one model request
//
// The bridge takes both steps. The credential of the second comes from the run's credential
// sources, tried in this order (createCredentialPool):
//
//   login     the personal account: a short-lived token minted from the login ZCode stored when
//             the user signed in (src/plan-login.js). This is the quota the desktop app spends.
//   api-key   the coding plan API key of the `bigmodel-api` provider config, which has a quota
//             of its own (measured 2026-12-10: the key was refused with 1308 while the desktop
//             app went on answering).
//
// A source that cannot be made ready, or whose quota ZCode refuses with error 1308, is left for
// the next one; what was switched, and why, ends up in the result's `warnings`.
//
// Measured on ZCode 0.18.4 (docs/protocol.md, "让 `account:` 可用"): after the two steps a
// `poteto-worker` whose model is `account:bigmodel-individual-coding-plan/GLM-5.3-Flash` starts
// and completes, and a session created afterwards offers the three `account:` ids next to the
// three `bigmodel-api/` ones. A new session then also defaults to the `account:` provider, because
// ZCode lists that family first and nothing else in the personal config says otherwise.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isFile } from "./env.js";
import {
  PlanLoginError,
  createLocationCache,
  createPlanTokenClient,
  credentialsFile,
  readLogin,
  readSealingKey,
} from "./plan-login.js";
import { exhaustedUntil, markExhausted, quotaResetTime, readQuotaState } from "./quota.js";
import { bridgeHome } from "./runs.js";

/**
 * The one pair that was measured. `bigmodel-api` is the API-key route to BigModel's individual
 * coding plan; `account:bigmodel-individual-coding-plan` is the same plan as ZCode's builtin
 * account provider (both `anthropic-messages` at `https://open.bigmodel.cn/api/anthropic`).
 * The idle plan, the highspeed card, team plans and z.ai accounts are not covered: they sit on
 * other endpoints, and whether this key opens them was not tried.
 */
export const CODING_PLAN_PAIRS = [
  {
    keyProvider: "bigmodel-api",
    accountProvider: "account:bigmodel-individual-coding-plan",
    family: "bigmodel",
    mode: "individual-coding-plan",
  },
];

/** What `--credential` accepts: both sources in order, or one of them alone. */
export const CREDENTIAL_CHOICES = ["auto", "login", "api-key"];

/** The sources of a run, in the order `auto` tries them. */
export const CREDENTIAL_SOURCES = {
  login: { label: "the personal account", quota: "the personal account's quota" },
  "api-key": { label: "the coding plan API key", quota: "the API key's quota" },
};

const orderFor = (choice) => (choice === "auto" ? Object.keys(CREDENTIAL_SOURCES) : [choice]);

/** The rules in ZCode's personal provider config; an unreadable file counts as none. */
function personalProviderRules(personalFile) {
  if (!personalFile || !isFile(personalFile)) return [];
  try {
    const rules = JSON.parse(readFileSync(personalFile, "utf8"))?.config?.providerConfigRules?.providerRules;
    return Array.isArray(rules) ? rules : [];
  } catch {
    return [];
  }
}

/**
 * What the bridge needs to make `account:` models available, or null when it has nothing to
 * answer a credential request with. It has something when ZCode stored a coding plan API key
 * (`apiKey`) or a login in the store it shares with its CLI (`credentialsFile`); neither has to
 * be usable for the other to be tried. No secret leaves this object except in answers to the
 * agent's own credential requests.
 */
export function loadAccountModels({ personal, builtin, env = process.env, home = homedir() }) {
  const pair = CODING_PLAN_PAIRS[0];
  if (!builtin || !isFile(builtin)) return null;
  const access = personalProviderRules(personal).find((entry) => entry?.providerId === pair.keyProvider)?.config?.access;
  const apiKey =
    access?.type === "zhipu-coding-plan-api-key" && typeof access.apiKey === "string" && access.apiKey.trim()
      ? access.apiKey.trim()
      : null;
  const file = credentialsFile({ env, home });
  const hasLogin = isFile(file);
  if (!apiKey && !hasLogin) return null;
  return { ...pair, builtin, apiKey, credentialsFile: hasLogin ? file : null };
}

/**
 * The account state the bridge pushes: the individual coding plan, entitled and current.
 *
 * `basedOnZCodeBuiltinRevision` has to be the agent's own revision of its built-in provider
 * layer, `zcode-builtin:<revision>:<sha256 of the active file's absolute path>`. A managed agent
 * takes the file the host handed it as the active one. A wrong value is not an error: the agent
 * answers "received" and keeps serving its previous provider list (registry-service.ts), which is
 * why the caller checks the session's model list afterwards instead of trusting the reply.
 */
export function accountConfigParams(account, { revision = `zcode-bridge/${Date.now()}` } = {}) {
  const builtinFile = resolve(account.builtin);
  const builtinRevision = JSON.parse(readFileSync(builtinFile, "utf8"))?.revision;
  if (builtinRevision === undefined || builtinRevision === null || String(builtinRevision).trim() === "") {
    throw new Error(`no revision in ${builtinFile}`);
  }
  const sourceKey = createHash("sha256").update(builtinFile).digest("hex");
  return {
    revision,
    basedOnZCodeBuiltinRevision: `zcode-builtin:${builtinRevision}:${sourceKey}`,
    providers: {
      [account.accountProvider]: { access: { type: "zhipu-account", entitled: true } },
    },
    states: {
      [account.accountProvider]: { availability: "available", entitled: true, current: true },
    },
  };
}

const planError = (error) =>
  error instanceof PlanLoginError ? error : new PlanLoginError("project_token_request_failed");

/** What a request is answered once the agent is gone and its Keychain question was taken back. */
const CANCELLED_ANSWER = Object.freeze({
  headersApplied: false,
  errorMessage: "zcode-bridge stopped waiting for the Keychain: the run is over",
});

/** Why a source could not be made ready, in words. The code itself is in `doctor`'s and the event's reach. */
const REASONS = {
  "keychain-not-found": "the macOS Keychain has no key for ZCode's credential store",
  "keychain-denied": "macOS did not let zcode-bridge read the key that seals ZCode's credential store",
  "keychain-timeout": "the Keychain question was not answered in time",
  "keychain-cancelled": "the run ended before the Keychain answered",
  "keychain-unavailable": "the macOS Keychain could not be read",
  "keychain-malformed": "the Keychain's entry for ZCode's credential store is not a key",
  "store-unreadable": "ZCode's credential store could not be opened",
  "store-key-mismatch": "the key in the macOS Keychain is not the one that sealed ZCode's credential store",
  "store-key-source": "ZCode's credential store is sealed in a way zcode-bridge does not open",
  "not-logged-in": "ZCode has no signed-in account for BigModel",
  plan_key_missing: "the account has no key named zcode-api-key, which the desktop app creates when it signs in",
  plan_key_gone: "the account's zcode-api-key disappeared while the run was on",
  project_token_disabled: "the account's plan does not allow this",
  project_token_project_unavailable: "the account has no personal organization or project",
  project_token_network_error: "BigModel could not be reached",
  project_token_timeout: "BigModel did not answer in time",
  project_token_request_failed: "BigModel gave an answer that could not be used",
  project_token_invalid_response: "BigModel gave an answer that could not be read",
  no_credential_source: "no credential is configured",
};

/** `project_token_http_401` and its kind: the status is all the code carries, and it is no secret. */
export function credentialReason(reason) {
  if (REASONS[reason]) return REASONS[reason];
  const status = /^project_token_http_(\d+)$/.exec(String(reason ?? ""));
  if (status) {
    return status[1] === "401" || status[1] === "403"
      ? `BigModel refused the login token (HTTP ${status[1]}); sign in again in the ZCode desktop app`
      : `BigModel answered with HTTP ${status[1]}`;
  }
  return "it could not be made ready";
}

/** `2026-12-10 15:45`, in the machine's own time zone. */
export function credentialClock(at) {
  const pad = (value) => String(value).padStart(2, "0");
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "the personal account" / "the coding plan API key". */
export const credentialLabel = (name) => CREDENTIAL_SOURCES[name]?.label ?? name;

/**
 * Answers `interaction/requestProviderRuntimeHeaders` from the run's credential sources.
 *
 * Only the plan the bridge enabled is answered, and only for the individual coding plan: a
 * request for any other plan or provider gets the protocol's "no credential" answer, so the model
 * call fails where ZCode expects it to. For the plan itself a source that cannot be made ready
 * (the Keychain says no, nobody is signed in, BigModel does not answer) is skipped for the rest
 * of the run. A credential is in the returned object only; what is recorded about a request
 * never includes it.
 *
 * `credential` is `--credential` (default `auto`). `home` is the bridge's own directory, where
 * the quota state and the key location are kept. `io` replaces the Keychain, the HTTP calls and
 * the clock, for the tests; `io.signal` is the one the bridge aborts once the agent is gone,
 * which ends a Keychain question still waiting for a person.
 */
export function createCredentialPool(account, {
  credential = "auto", onEvent = () => {}, env = process.env, home = bridgeHome(env), appVersion, io = {},
} = {}) {
  const now = io.now ?? Date.now;
  const available = (name) => (name === "login" ? Boolean(account.credentialsFile) : Boolean(account.apiKey));
  const missing = orderFor(credential).filter((name) => !available(name));
  const order = orderFor(credential).filter(available);
  const record = { answered: 0, refused: 0 };

  const state = readQuotaState(home);
  let index = order.findIndex((name) => !exhaustedUntil(state, name, now()));
  // Everything is said to be out of quota: the first source gets to say so itself, in case the
  // file is stale.
  if (index < 0) index = 0;
  const startedOn = order[index] ?? null;
  const skipped = order
    .slice(0, Math.max(index, 0))
    .map((name) => ({ source: name, until: exhaustedUntil(state, name, now()) }));
  // Said at the start, like a switch: otherwise a run that quietly spends another quota than the
  // default says so only in its result.
  for (const skip of skipped) {
    onEvent("quota", { phase: "skipped", source: skip.source, until: skip.until, to: startedOn, at: now() });
  }
  const handled = new Set(); // sources whose quota failure this run already acted on
  const failed = new Set(); // sources that could not be made ready in this run
  const tried = new Set(); // sources this run asked, or tried to ask
  const used = new Set(); // sources that answered, in order of their first answer
  const failures = []; // {source, reason, next} of the sources that could not be made ready
  const switches = []; // {from, source, to, code, until, at}
  const bySession = new Map(); // which source answered a session's latest request
  const current = () => order[index] ?? null;

  // ---- the personal account ---------------------------------------------------------------------------
  let login = null;
  let loginFailure = null;
  const loadLogin = async () => {
    if (login) return login;
    if (loginFailure) throw loginFailure;
    try {
      const sealed = await (io.readSealingKey ?? readSealingKey)(account.credentialsFile, { signal: io.signal });
      if (!sealed.key) throw new PlanLoginError(sealed.reason);
      const material = readLogin(account.credentialsFile, sealed.key, io);
      const client = createPlanTokenClient({
        ...(io.request ? { request: io.request } : {}),
        location: io.location ?? createLocationCache(join(home, "plan-key-location.json")),
        clientVersion: appVersion,
        ...(io.now ? { now } : {}),
        ...(io.random ? { random: io.random } : {}),
      });
      login = { material, client };
      return login;
    } catch (error) {
      // One attempt per run: a Keychain question is not something to put before the user twice.
      loginFailure = planError(error);
      throw loginFailure;
    }
  };

  const prepare = async (name, params) => {
    if (name === "api-key") return { apiKey: account.apiKey };
    const loaded = await loadLogin();
    const value = await loaded.client.resolve({
      loginToken: loaded.material.loginToken,
      accountId: loaded.material.accountIdentity,
      rejectedFingerprint: typeof params.rejectedProjectTokenFingerprint === "string" ? params.rejectedProjectTokenFingerprint : undefined,
    });
    // `apiKeyId` is what the desktop app sends with a minted token; the key itself has none.
    return { apiKey: value.token, apiKeyId: value.apiKeyId };
  };

  /** The next source after the current one that this run has not tried and that is not said to be out of quota. */
  const nextSource = () => {
    const latest = readQuotaState(home); // another run may have found a source out since this one started
    for (let step = 1; step < order.length; step += 1) {
      const at = (index + step) % order.length;
      if (!tried.has(order[at]) && !exhaustedUntil(latest, order[at], now())) return at;
    }
    return -1;
  };

  let pending = null; // one attempt to be ready for every request that arrives at the same time
  const ready = (params) => {
    pending ??= (async () => {
      for (;;) {
        const name = current();
        if (!name) throw new PlanLoginError(failures.at(-1)?.reason ?? "no_credential_source");
        tried.add(name);
        try {
          return await prepare(name, params);
        } catch (error) {
          const reason = planError(error).code;
          // The agent is gone and the Keychain question was taken back: nothing is left to switch
          // for, and nothing of it belongs in the result of a run that is over.
          if (reason === "keychain-cancelled") throw error;
          const at = nextSource();
          // Reported once per source: every later request meets the same failure.
          if (!failed.has(name)) {
            failed.add(name);
            failures.push({ source: name, reason, next: at < 0 ? null : order[at] });
            onEvent("account", { source: name, failed: true, reason, next: at < 0 ? null : order[at] });
          }
          if (at < 0) throw new PlanLoginError(reason);
          index = at;
        }
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };

  return {
    record,
    /** The source that answers now; null when there is none. */
    current,
    /** The source that answered a session's latest request. */
    sourceOf: (sessionId) => (sessionId ? (bySession.get(sessionId) ?? null) : null) ?? current(),
    /** How many times the run changed source. */
    switchCount: () => switches.length,

    /** The answer to one credential request. Never throws: a missing credential is the answer. */
    async answer(params = {}) {
      const access = params.accountAccess;
      if (params.providerId !== account.accountProvider || access?.accountType !== account.family || access.mode !== account.mode) {
        record.refused += 1;
        if (record.refused === 1) {
          onEvent("account", { answered: false, providerId: params.providerId ?? null, mode: access?.mode ?? null });
        }
        return {
          headersApplied: false,
          errorMessage: `zcode-bridge has no credential for ${params.providerId ?? "this provider"} (${access?.mode ?? "no account access"})`,
        };
      }
      try {
        const requestAuth = await ready(params);
        record.answered += 1;
        const name = current();
        used.add(name);
        if (typeof params.sessionId === "string") bySession.set(params.sessionId, name);
        if (record.answered === 1) onEvent("account", { answered: true, providerId: account.accountProvider, source: name });
        return { headersApplied: true, requestAuth };
      } catch (error) {
        const reason = planError(error).code;
        if (reason === "keychain-cancelled") return CANCELLED_ANSWER;
        record.refused += 1;
        onEvent("account", { answered: false, providerId: account.accountProvider, mode: account.mode, reason });
        const why = failures.map((failure) => `${failure.source}: ${failure.reason}`).join("; ");
        return {
          headersApplied: false,
          errorMessage: `zcode-bridge has no credential for ${account.accountProvider} (${why || reason})`,
        };
      }
    },

    /**
     * ZCode refused a request with the quota error: the source that made it is written down as
     * out of quota until the reset time, and the run moves to its next source. Returns the switch,
     * or null when there is none left to move to. Called again for the same refusal, it only
     * returns null the second time.
     */
    exhausted({ source, code, until, message, agentType } = {}) {
      const failed = order.includes(source) ? source : current();
      // The same refusal reaches the bridge twice — in the telemetry as soon as the request
      // fails, and again when the turn ends — and is acted on once. A source that is no longer
      // current has been left behind already, by a subagent's refusal or an earlier turn.
      if (!failed || current() !== failed || handled.has(failed)) return null;
      handled.add(failed);
      const resetAt = until ?? quotaResetTime(message, now());
      markExhausted(home, failed, { until: resetAt, code, now: now() });
      const note = {
        from: current(),
        source: failed,
        code: String(code ?? ""),
        until: resetAt,
        at: now(),
        // The agent whose request was refused when it was not the session's own.
        ...(agentType ? { agentType } : {}),
      };
      const at = nextSource();
      if (at < 0) {
        onEvent("quota", { phase: "exhausted", ...note, to: null });
        return null;
      }
      index = at;
      const switched = { ...note, to: current() };
      switches.push(switched);
      onEvent("quota", { phase: "switched", ...switched });
      return switched;
    },

    /** What the result should say about the run's credentials. No credential is in it. */
    report() {
      return {
        sources: [...used],
        choice: credential,
        // What `--credential` asked for and this machine lacks; empty unless nothing is left.
        missing: [...missing],
        order: [...order],
        startedOn,
        skipped,
        failures: failures.map(({ source: name, reason, next }) => ({ source: name, reason, next })),
        switches: switches.map(({ from, source: failed, to, code, until }) => ({
          from,
          source: failed,
          to,
          code,
          until,
          // False when the run ended before a request was made on the source that took over.
          used: used.has(to),
        })),
        active: current(),
        out: order
          .map((name) => ({ source: name, until: exhaustedUntil(readQuotaState(home), name, now()) }))
          .filter((entry) => entry.until > 0),
      };
    },
  };
}

/** `The personal account`: a label as it starts a sentence (labels are written for the middle of one). */
const asSentenceStart = (label) => label.replace(/^the/, "The");

/**
 * The `warnings` entries that explain which credential a run spent and why it changed. One per
 * thing that did not go the default way; a run that used the personal account throughout has none.
 */
export function credentialWarnings(report) {
  if (!report) return [];
  const warnings = [];
  if (report.order?.length === 0) {
    const lacks = report.missing.map((name) => (name === "login" ? "no ZCode login" : "no coding plan API key in ZCode's config"));
    warnings.push(
      `zcode-bridge had no credential for this run: --credential ${report.choice} was asked for, and this machine has ${lacks.join(" and ")}. ` +
        "Every model request on the account's models fails for it.",
    );
  }
  for (const skip of report.skipped ?? []) {
    warnings.push(
      `This run did not start on ${credentialLabel(skip.source)}: an earlier run found its quota exhausted until ${credentialClock(skip.until)}, ` +
        `so it used ${credentialLabel(report.startedOn)} instead.`,
    );
  }
  for (const failure of report.failures ?? []) {
    const why = `${asSentenceStart(credentialLabel(failure.source))} could not be used (${credentialReason(failure.reason)})`;
    warnings.push(failure.next ? `${why}, so the run went on with ${credentialLabel(failure.next)}.` : `${why}, and no other credential was left for the run.`);
  }
  for (const change of report.switches ?? []) {
    const what = `${CREDENTIAL_SOURCES[change.source]?.quota ?? change.source} is exhausted until ${credentialClock(change.until)}`;
    warnings.push(
      `ZCode refused a model request with error ${change.code}: ${what}. ` +
        (change.used ? `The run went on with ${credentialLabel(change.to)}.` : `The run ended before a request was made on ${credentialLabel(change.to)}.`),
    );
  }
  // Only when the run failed on quota and nothing it was allowed to use is left. Some sources out
  // and the run over for another reason is already said by the entries above.
  if (report.failed && report.out?.length >= Math.max(report.order?.length ?? 0, 1)) {
    if (report.order?.length > 1) {
      const list = report.out.map((entry) => `${credentialLabel(entry.source)} until ${credentialClock(entry.until)}`).join(", ");
      warnings.push(`Every credential is out of quota: ${list}. A run started before then fails the same way.`);
    } else {
      const [only] = report.out;
      warnings.push(
        `${asSentenceStart(CREDENTIAL_SOURCES[only.source]?.quota ?? only.source)} is exhausted until ${credentialClock(only.until)}, ` +
          `and this run was asked for no other credential (--credential ${report.choice}).`,
      );
    }
  }
  return warnings;
}

/** The `account:` model ids a session offers, as `providerId/modelId`. */
export function accountModelsOffered(available, account) {
  return (available ?? [])
    .map((entry) => entry?.ref)
    .filter((ref) => ref?.providerId === account.accountProvider && ref.modelId)
    .map((ref) => `${ref.providerId}/${ref.modelId}`);
}

/**
 * Pushes the account state before a session opens. Nothing is thrown: a ZCode that does not
 * take it leaves the bridge where it was (no `account:` models), which `accountModelsNotice`
 * reports once the session says what it offers.
 */
export async function enableAccountModels(client, account, { onEvent = () => {} } = {}) {
  try {
    const result = await client.request("provider/updateAccountConfig", accountConfigParams(account));
    onEvent("account", { pushed: true, status: result?.status ?? null });
    return result;
  } catch (error) {
    onEvent("account", { pushed: false, message: error.message });
    return null;
  }
}

/** The warning for a run whose session does not offer the `account:` models the bridge pushed. */
export function accountModelsNotice(account, available, pushed) {
  const offered = accountModelsOffered(available, account);
  if (offered.length) return null;
  return (
    `ZCode does not offer the ${account.accountProvider} models in this session, so a subagent whose model is written as ` +
    `${account.accountProvider}/<model> cannot start ("Account connection unavailable"). ` +
    (pushed
      ? "ZCode acknowledged the account configuration but did not apply it; its format may have changed in this ZCode version. "
      : "The account configuration could not be delivered. ") +
    `Writing the model as ${account.keyProvider}/<model> works either way.`
  );
}
