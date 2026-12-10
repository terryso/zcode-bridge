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
// The bridge takes both steps with what ZCode has already stored on disk, and nothing else. The
// personal coding plan and the `bigmodel-api` provider share one endpoint and one key
// (`~/.zcode/v2/provider_config.json`, written by the desktop app). The login state itself — the
// OAuth tokens, and the short-lived project token the desktop app mints from them — is never read.
//
// Measured on ZCode 0.18.4 (docs/protocol.md, "让 `account:` 可用"): after the two steps a
// `poteto-worker` whose model is `account:bigmodel-individual-coding-plan/GLM-5.3-Flash` starts
// and completes, and a session created afterwards offers the three `account:` ids next to the
// three `bigmodel-api/` ones. A new session then also defaults to the `account:` provider, because
// ZCode lists that family first and nothing else in the personal config says otherwise.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isFile } from "./env.js";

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
 * What the bridge needs to make `account:` models available, or null when ZCode has no coding
 * plan key stored (a machine that only ever signed in by OAuth). The key never leaves this
 * object except in answers to the agent's own credential requests.
 */
export function loadAccountModels({ personal, builtin }) {
  const pair = CODING_PLAN_PAIRS[0];
  const rule = personalProviderRules(personal).find((entry) => entry?.providerId === pair.keyProvider);
  const access = rule?.config?.access;
  if (access?.type !== "zhipu-coding-plan-api-key" || typeof access.apiKey !== "string" || !access.apiKey.trim()) return null;
  if (!builtin || !isFile(builtin)) return null;
  return { ...pair, apiKey: access.apiKey.trim(), builtin };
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

/**
 * Answer to `interaction/requestProviderRuntimeHeaders`. Only the plan the bridge enabled is
 * answered, and only for the individual coding plan: a request for any other plan or provider
 * gets the protocol's "no credential" answer, so the model call fails where ZCode expects it to.
 * The key is in the returned object only; what is recorded about a request never includes it.
 */
export function createRuntimeHeadersHandler(account, { onEvent = () => {} } = {}) {
  const record = { answered: 0, refused: 0 };
  return (params = {}) => {
    const access = params.accountAccess;
    const ours = params.providerId === account.accountProvider;
    if (!ours || access?.accountType !== account.family || access.mode !== account.mode) {
      record.refused += 1;
      if (record.refused === 1) {
        onEvent("account", { answered: false, providerId: params.providerId ?? null, mode: access?.mode ?? null });
      }
      return {
        headersApplied: false,
        errorMessage: `zcode-bridge has no credential for ${params.providerId ?? "this provider"} (${access?.mode ?? "no account access"})`,
      };
    }
    record.answered += 1;
    if (record.answered === 1) onEvent("account", { answered: true, providerId: account.accountProvider });
    return { headersApplied: true, requestAuth: { apiKey: account.apiKey } };
  };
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
