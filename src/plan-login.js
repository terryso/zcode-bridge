// The request credential of the personal account: a short-lived Project Access Token.
//
// Every model request an agent makes on `account:bigmodel-individual-coding-plan` needs one, and
// the desktop app mints it per request from the login token of the signed-in account. ZCode keeps
// that token in the store it shares with its own CLI, `~/.zcode/v2/credentials.json`, sealed with
// a key that lives in the macOS Keychain. An agent started as `zcode app-server` owns no account
// and asks its host for the credential of each request, so the bridge has to mint it there.
//
// Ported from ZCode's source (zai-org/ZCode@82a618d, the source of the installed 0.18.4); nothing
// here was invented:
//   store and sealing     packages/shared/src/credential-security/systemCredentialCipher.ts
//   login material        packages/services/src/oauth/repo/oauthCredentialRepo.ts, materialFromSnapshot
//   token protocol        packages/shared/src/project-access-token-client.ts, project-access-token.ts
//
// Two things ZCode does are left out on purpose. The bridge never writes the store. And when it
// cannot find the account's `zcode-api-key` it reports that, where a login would create one:
// creating a key is a change to the user's account, made by a program nobody is watching.
//
// Three secrets pass through here — the sealing key, the login token and the token it is exchanged
// for — and none of them may reach a result, an event, a log or a wire dump (AGENTS.md). Every
// error carries a fixed code and nothing else: upstream responses can hold credentials too.

import { createDecipheriv, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** What the Keychain calls the entry that holds the sealing key. */
export const KEYCHAIN_SERVICE = "ZCode Credential Encryption";
const SECURITY = "/usr/bin/security";
/**
 * How long the Keychain may take. The first time a program that is not ZCode asks for the key,
 * macOS shows a dialog and waits for a person, and the agent gives up on a credential request
 * after 180 s (PROVIDER_RUNTIME_HEADERS_TIMEOUT_MS in the agent's source). Past this the run goes
 * on with its next credential source instead of hanging.
 */
const KEYCHAIN_WAIT_MS = 120_000;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, no padding
const IV_BYTES = 12;
const TAG_BYTES = 16;
/**
 * How ZCode seals a value (systemCredentialCipher.ts, `encrypt`):
 *   enc:v2:<source>:<fingerprint>:<iv>.<tag>.<ciphertext>
 * The fingerprint is the first 24 hex characters of the sealing key's SHA-256, so a value can
 * tell which key sealed it. Measured in the real store on 2026-12-10: every one of its twelve
 * values has this shape — the first port left the fingerprint out, read it as part of the IV,
 * and declared the store unreadable.
 */
const SEALED = /^enc:v2:(os|env):([a-f0-9]{24}):(.+)$/;
const ANY_SEALED = "enc:";

/** ZCode's management API for BigModel accounts. */
export const BIGMODEL_ORIGIN = "https://bigmodel.cn";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const TOKEN_ISSUE_ATTEMPTS = 2;
const SUCCESS_CODES = [200, 0, "200", "0"];
/** The key record a login creates in the account, and the names it prefers when it picks a project. */
export const PLAN_KEY_NAME = "zcode-api-key";
const DEFAULT_ORGANIZATION_NAME = "默认机构";
const DEFAULT_PROJECT_NAME = "默认项目";
/** A refresh starts this long before a token expires, less up to a minute of jitter. */
const REFRESH_LEAD_MS = 120_000;
const REFRESH_JITTER_MS = 60_000;
const REFRESH_RETRY_BACKOFF_MS = 5_000;
const MIN_RATE_LIMIT_RETRY_DELAY_MS = 250;
const MAX_RATE_LIMIT_RETRY_DELAY_MS = 1_000;

/** A failure with one of ZCode's own fixed codes, so that its logs and ours can be compared. */
export class PlanLoginError extends Error {
  constructor(code) {
    super(code);
    this.name = "PlanLoginError";
    this.code = code;
  }
}

/** A request that got no usable HTTP answer: the kind and the status, never the body. */
export class PlanRequestError extends Error {
  constructor(failure) {
    super("plan_token_request_failed");
    this.name = "PlanRequestError";
    this.failure = failure;
  }
}

/** ZCode's shared credential store, resolved the way `resolveSharedZCodeCredentialsPath` does. */
export function credentialsFile({ env = process.env, home = homedir() } = {}) {
  return join(resolve(env.ZCODE_DATA_BASE_DIR?.trim() || home), ".zcode", "v2", "credentials.json");
}

/** The Keychain entry is named for the store's absolute path. */
export function keychainAccount(file) {
  return createHash("sha256").update(resolve(file)).digest("hex");
}

const runSecurity = (args, { timeoutMs, signal, command = SECURITY } = {}) =>
  new Promise((settle, reject) => {
    let cancel = () => {};
    const child = execFile(command, args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout) => {
      signal?.removeEventListener("abort", cancel);
      // Judged by the signal, not by how the tool ended: one that exits cleanly on SIGTERM is
      // no answer either.
      if (signal?.aborted) {
        reject(Object.assign(new Error("security failed"), { cancelled: true, killed: Boolean(error?.killed) }));
        return;
      }
      if (error) {
        reject(
          Object.assign(new Error("security failed"), {
            code: error.code ?? null,
            killed: Boolean(error.killed),
            stderr: String(error.stderr ?? ""),
          }),
        );
        return;
      }
      settle(stdout);
    });
    // The agent is gone, so nobody waits for the key any more: the tool is ended, and with it the
    // question it put before the user.
    cancel = () => child.kill();
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
  });

/** What went wrong at the Keychain, from the tool's exit code and message. Neither is a secret. */
function keychainReason(error) {
  if (error.cancelled) return "keychain-cancelled";
  const text = String(error.stderr ?? "");
  if (error.code === 44 || /could not be found/i.test(text)) return "keychain-not-found";
  if (error.killed) return "keychain-timeout";
  if (/User interaction is not allowed|not been granted|authoriz|denied/i.test(text)) return "keychain-denied";
  return "keychain-unavailable";
}

/**
 * Reads the key that seals ZCode's credential store.
 *
 * macOS asks the user before it hands this key to a program that is not ZCode. That question is
 * the user's to answer ("Always Allow" is what makes later runs unattended), which is why the
 * decision to come here at all is recorded in AGENTS.md.
 *
 * Returns `{key, reason}`; exactly one of them is set. The key is in memory only. `signal` is
 * aborted once the agent is gone (src/bridge.js): the tool is ended then, and the reason is
 * `keychain-cancelled` — without it a run stopped while the question is still open would keep its
 * process alive until somebody answers it.
 */
export async function readSealingKey(file, { run = runSecurity, signal, command } = {}) {
  if (signal?.aborted) return { key: null, reason: "keychain-cancelled" };
  let stdout;
  try {
    stdout = await run(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(file), "-w"], {
      timeoutMs: KEYCHAIN_WAIT_MS,
      ...(signal ? { signal } : {}),
      ...(command ? { command } : {}),
    });
  } catch (error) {
    return { key: null, reason: keychainReason(error) };
  }
  const secret = String(stdout).trim();
  const key = KEY_PATTERN.test(secret) ? Buffer.from(secret, "base64url") : null;
  // A wrong key cannot be told from a damaged store (GCM), so one that is not even shaped like a
  // key is reported here rather than tried on the store.
  return key?.length === 32 ? { key, reason: null } : { key: null, reason: "keychain-malformed" };
}

/**
 * Whether the Keychain has an entry for this store, read without asking for the key: `doctor`
 * uses it to say whether the first run will meet a dialog. null when the tool could not say.
 */
export async function keychainItemExists(file, { platform = process.platform, run = runSecurity } = {}) {
  if (platform !== "darwin") return null;
  try {
    await run(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(file)]);
    return true;
  } catch (error) {
    return error.code === 44 || /could not be found/i.test(String(error.stderr ?? "")) ? false : null;
  }
}

/** ZCode's `keyFingerprint`: what a sealed value says about the key that sealed it. */
const keyFingerprint = (key) => createHash("sha256").update(key).digest("hex").slice(0, 24);

/** ZCode's `open`, after its two checks of the key: AES-256-GCM under the Keychain's key. */
function unseal(sealed, key) {
  const invalid = () => new PlanLoginError("store-unreadable");
  const parts = SEALED.exec(sealed);
  if (!parts) throw invalid();
  if (parts[1] !== "os") throw new PlanLoginError("store-key-source");
  // Sealed with another key than the one the Keychain gave: the entry was recreated, or the store
  // came from another machine. ZCode keeps this apart from a damaged value, and so does the bridge:
  // here it is the key that changed, not the store's values.
  if (keyFingerprint(key) !== parts[2]) throw new PlanLoginError("store-key-mismatch");
  const [iv, tag, bytes] = parts[3].split(".").map((part) => Buffer.from(part, "base64url"));
  if (parts[3].split(".").length !== 3 || !iv || !tag || !bytes || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw invalid();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8");
  } catch {
    throw invalid();
  }
}

const isZaiProvider = (provider) => provider === "zai" || provider === "zai_cn";

/**
 * ZCode's `profileFromSnapshot`: the signed-in account's profile, or null when the store has
 * none it can use. A profile counts with an id, a username and a display name; one stored as the
 * Z.ai backend's `data.user` has its id mapped back from `user_id`.
 */
function profileOf(store, open, provider) {
  const text = store[`oauth:${provider}:user_info`];
  if (typeof text !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(open(text));
  } catch {
    // A profile that cannot be read leaves the account without a usable identity.
    return null;
  }
  const record = Boolean(parsed) && typeof parsed === "object" ? parsed : null;
  if (!record) return null;
  if (typeof record.id === "string" && typeof record.username === "string" && typeof record.displayName === "string") {
    return { id: record.id };
  }
  if (isZaiProvider(provider)) {
    const id = typeof record.user_id === "string" ? record.user_id : "unknown";
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const email = typeof record.email === "string" ? record.email : "";
    if (!name && !email && id === "unknown") return null;
    return { id };
  }
  return null;
}

/**
 * The login material for the BigModel family, or null when this store has none.
 *
 * Two logins reach it (ZCode's `materialFromSnapshot`): an account that signed in with BigModel
 * directly, and one that signed in with Z.ai and has a BigModel account linked to it. The linked
 * one wins when both are there, as in the desktop app. `open` unseals one value of the store.
 */
export function loginMaterial(store, open) {
  const read = (name) => {
    const value = store[name];
    return typeof value === "string" ? open(value) : null;
  };
  const provider = read("oauth:active_provider");
  if (!provider?.trim()) return null;
  const accessToken = read(`oauth:${provider}:access_token`);
  if (!accessToken?.trim()) return null;
  const profile = profileOf(store, open, provider);
  if (!profile) return null;
  let linked;
  try {
    // A link counts only when it was made for the account that is signed in now.
    const raw = JSON.parse(read("oauth:linked_bigmodel") ?? "null");
    if (
      typeof raw?.userId === "string" &&
      raw.userId === profile.id &&
      typeof raw?.customerId === "string" &&
      raw.customerId.trim() &&
      typeof raw?.accessToken === "string" &&
      raw.accessToken.trim()
    ) {
      linked = { customerId: raw.customerId, accessToken: raw.accessToken };
    }
  } catch {
    // An unreadable link is not evidence about the main login.
  }
  if (provider !== "bigmodel" && !linked) return null;
  return {
    accountIdentity: linked?.customerId ?? profile.id,
    loginToken: linked?.accessToken ?? accessToken,
  };
}

/**
 * Reads the login material out of ZCode's store. Throws a PlanLoginError with a fixed code:
 * `store-unreadable` (not JSON, or a value not sealed as the store above or damaged),
 * `store-key-mismatch` (sealed with another key than the one the Keychain gave),
 * `store-key-source` (sealed by a file key or an older cipher: another kind of ZCode
 * installation), `not-logged-in`.
 */
export function readLogin(file, key, { readFile = readFileSync } = {}) {
  let store;
  try {
    store = JSON.parse(readFile(file, "utf8"));
  } catch {
    throw new PlanLoginError("store-unreadable");
  }
  if (!store || typeof store !== "object" || Array.isArray(store)) throw new PlanLoginError("store-unreadable");
  const open = (value) => {
    if (/^enc:v2:/.test(value)) return unseal(value, key);
    // Sealed by a file key (a server's own store) or by an older cipher: not this bridge's to open.
    if (value.startsWith(ANY_SEALED)) throw new PlanLoginError("store-key-source");
    return value;
  };
  const material = loginMaterial(store, open);
  if (!material) throw new PlanLoginError("not-logged-in");
  return material;
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function readData(raw) {
  if (!isRecord(raw) || !SUCCESS_CODES.includes(raw.code)) throw new PlanLoginError("project_token_invalid_response");
  return raw.data;
}

/** The personal organizations and projects a key may live in; team projects are left out. */
function personalProjects(customer) {
  if (!isRecord(customer) || (customer.organizations !== undefined && !Array.isArray(customer.organizations))) {
    throw new PlanLoginError("project_token_invalid_response");
  }
  return (Array.isArray(customer.organizations) ? customer.organizations : [])
    .map((organization) => ({
      organizationId: organization?.organizationId,
      organizationName: organization?.organizationName,
      // A team plan's project comes back next to the personal ones; a personal key is not looked up there.
      projects: (Array.isArray(organization?.projects) ? organization.projects : []).filter(
        (project) => isRecord(project) && typeof project.projectId === "string" && String(project.projectType ?? "").trim() !== "2",
      ),
    }))
    .filter((organization) => typeof organization.organizationId === "string" && organization.projects.length > 0);
}

const keyListUrl = (origin, location) =>
  `${origin}/api/biz/v1/organization/${encodeURIComponent(location.organizationId)}/projects/${encodeURIComponent(location.projectId)}/api_keys`;

/** `Retry-After` in milliseconds; only the amount is kept, never the header's text. */
function retryAfterMs(value, now = Date.now()) {
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1000;
  const stamp = Date.parse(text);
  return Number.isFinite(stamp) ? Math.max(0, stamp - now) : undefined;
}

/**
 * ZCode's HTTP calls as the bridge makes them: 15 s, at most 64 KB, and failures that say their
 * kind and status only. A 404 comes back as `{code: 404}`, the way ZCode's client expects it.
 */
export async function fetchJson(url, init) {
  let response;
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new PlanRequestError({ kind: /timeout|abort/i.test(error?.name ?? "") ? "timeout" : "network" });
  }
  if (response.status === 404) return { code: 404 };
  if (response.status === 429 || response.status >= 500) {
    const retryAfter = response.headers.get("retry-after");
    throw new PlanRequestError({
      kind: "http",
      status: response.status,
      ...(retryAfter ? { retryAfterMs: retryAfterMs(retryAfter) } : {}),
    });
  }
  if (response.status < 200 || response.status >= 300) throw new PlanRequestError({ kind: "http", status: response.status });
  try {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new Error("too large");
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new PlanLoginError("project_token_invalid_response");
  }
}

/** What an access-token answer must look like (ZCode's `responseSchema`; a missing `enable` is true). */
function tokenFrom(raw, startedAt, now) {
  const data = readData(raw);
  const enable = isRecord(data) ? (data.enable ?? true) : undefined;
  if (enable === false) throw new PlanLoginError("project_token_disabled");
  const token = isRecord(data) && typeof data.accessToken === "string" ? data.accessToken.trim() : "";
  const lifetime = isRecord(data) ? data.expiresIn : undefined;
  const expiresAt = isRecord(data) ? data.expiresAt : undefined;
  if (
    enable !== true ||
    !token ||
    data.tokenType !== "Bearer" ||
    typeof lifetime !== "number" ||
    !Number.isFinite(lifetime) ||
    lifetime <= 0 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new PlanLoginError("project_token_invalid_response");
  }
  // The lifetime counts from when the request went out, not from the server's clock: a machine
  // whose clock runs ahead would otherwise throw every new token away as expired (ZCode ZCT-2124785841883095040).
  const local = startedAt + lifetime * 1000;
  if (local <= now()) throw new PlanLoginError("project_token_invalid_response");
  return { token, expiresAt: local };
}

const fingerprintOf = (token) => createHash("sha256").update(token).digest("hex");

/**
 * ZCode's `ProjectAccessTokenTransientError`: no answer, a 429 or a 5xx. Only these let a run keep
 * a token it already has; an authentication refusal (401, 403) has to fail (project-access-token.ts).
 */
const isTransient = (error) => {
  if (!(error instanceof PlanRequestError)) return false;
  const failure = error.failure;
  return (
    failure.kind === "network" ||
    failure.kind === "timeout" ||
    (failure.kind === "http" && (failure.status === 429 || (failure.status >= 500 && failure.status < 600)))
  );
};

/** ZCode's code for a request that failed (`projectAccessTokenRequestFailureCode`). */
function failureCode(error) {
  const failure = error instanceof PlanRequestError ? error.failure : undefined;
  if (failure?.kind === "network") return "project_token_network_error";
  if (failure?.kind === "timeout") return "project_token_timeout";
  if (failure?.kind === "http" && Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599) {
    return `project_token_http_${failure.status}`;
  }
  return "project_token_request_failed";
}

/**
 * Where the bridge remembers the account's organization, project and key id between runs, so the
 * next run saves two lookups. They are identifiers, not credentials, and a stale record only costs
 * the lookups: a 404 throws it away. A file that cannot be read or written is no error either.
 */
export function createLocationCache(file) {
  return {
    load(accountId) {
      try {
        const record = JSON.parse(readFileSync(file, "utf8"));
        return record?.accountId === accountId ? (validLocation(record.location) ?? null) : null;
      } catch {
        return null;
      }
    },
    save(accountId, location) {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ accountId, location }), { mode: 0o600 });
        renameSync(temporary, file);
      } catch {
        // Only the optimization is lost.
      }
    },
    delete() {
      try {
        rmSync(file, { force: true });
      } catch {
        // Nothing to throw away.
      }
    },
  };
}

const validLocation = (value) =>
  isRecord(value) && ["organizationId", "projectId", "apiKeyId"].every((field) => typeof value[field] === "string" && value[field].trim())
    ? { organizationId: value.organizationId, projectId: value.projectId, apiKeyId: value.apiKeyId }
    : null;

/** The key record is gone: the lookup has to be made again before a token can be issued. */
class KeyRecordGone extends PlanLoginError {
  constructor() {
    super("plan_key_gone");
  }
}

/**
 * Mints the personal account's request token, with ZCode's caching: one token at a time while it
 * is fresh, a refresh from two minutes before it expires, one request for concurrent callers, and
 * a token the server rejected (it comes back as a fingerprint) dropped before a new one is asked.
 *
 * `request(url, init)` returns parsed JSON and throws PlanRequestError; `location` is what
 * `createLocationCache` returns; `clientVersion` is what the server is told, as the desktop app
 * tells it. `resolve` returns `{token, apiKeyId, organizationId, projectId}` or throws a
 * PlanLoginError whose code says why.
 */
export function createPlanTokenClient({
  request = fetchJson,
  location = createLocationCache(join(homedir(), ".zcode-bridge", "plan-key-location.json")),
  clientVersion = "4.2.0",
  origin = BIGMODEL_ORIGIN,
  now = Date.now,
  random = Math.random,
} = {}) {
  let session = null; // the login everything cached below belongs to

  /** One call to the management API; a failure says its kind and status only. */
  const call = async (loginToken, url, init) => {
    try {
      return await request(url, init);
    } catch (error) {
      if (error instanceof PlanRequestError || error instanceof PlanLoginError) throw error;
      throw new PlanRequestError({ kind: "network" });
    }
  };

  const findLocation = async (loginToken) => {
    // Sent the way ZCode's client sends them (project-access-token-client.ts): the customer and
    // key-list calls carry the bare token, only issuing a token uses "Bearer". Which of the two
    // the server would accept was not measured.
    const headers = { Authorization: loginToken, "Content-Type": "application/json" };
    const customer = readData(await call(loginToken, `${origin}/api/biz/customer/getCustomerInfo`, { method: "GET", headers }));
    const organizations = personalProjects(customer);
    const organization =
      organizations.find((entry) => String(entry.organizationName ?? "").includes(DEFAULT_ORGANIZATION_NAME)) ?? organizations[0];
    const project =
      organization?.projects.find((entry) => String(entry.projectName ?? "").includes(DEFAULT_PROJECT_NAME)) ??
      organization?.projects[0];
    if (!organization || !project) throw new PlanLoginError("project_token_project_unavailable");
    const found = { organizationId: organization.organizationId, projectId: project.projectId };
    const list = readData(await call(loginToken, keyListUrl(origin, found), { method: "GET", headers }));
    if (!Array.isArray(list)) throw new PlanLoginError("project_token_invalid_response");
    const record = list.find((entry) => isRecord(entry) && entry.name === PLAN_KEY_NAME);
    const apiKeyId = typeof record?.apiKey === "string" ? record.apiKey.trim() : "";
    // Not found is reported, never repaired by creating the key (see the top of this file).
    if (!apiKeyId) throw new PlanLoginError("plan_key_missing");
    return { ...found, apiKeyId };
  };

  const issue = async (loginToken, keyLocation, hasValidFallback) => {
    const headers = { Authorization: `Bearer ${loginToken}`, "Content-Type": "application/json" };
    const url = `${keyListUrl(origin, keyLocation)}/${encodeURIComponent(keyLocation.apiKeyId)}/access_tokens`;
    const body = JSON.stringify({ clientType: "zcode", clientVersion });
    for (let attempt = 1; ; attempt += 1) {
      try {
        const raw = await call(loginToken, url, { method: "POST", headers, body });
        if (isRecord(raw) && raw.code === 404) throw new KeyRecordGone();
        return raw;
      } catch (error) {
        if (!(error instanceof PlanRequestError)) throw error;
        const failure = error.failure;
        // A token that is still good is not worth a second attempt, and a "Retry-After" longer
        // than a second is left to the caller rather than waited out.
        if (attempt >= TOKEN_ISSUE_ATTEMPTS || !isTransient(error) || hasValidFallback()) throw error;
        if (failure.kind === "http" && failure.status === 429) {
          if ((failure.retryAfterMs ?? 0) > MAX_RATE_LIMIT_RETRY_DELAY_MS) throw error;
          const minimum = Math.max(MIN_RATE_LIMIT_RETRY_DELAY_MS, failure.retryAfterMs ?? 0);
          const delay = minimum + Math.floor((MAX_RATE_LIMIT_RETRY_DELAY_MS - minimum) * Math.max(0, Math.min(1, random())));
          await new Promise((settle) => setTimeout(settle, delay));
        }
      }
    }
  };

  return {
    clear() {
      session = null;
    },
    async resolve({ loginToken, accountId, rejectedFingerprint } = {}) {
      const token = String(loginToken ?? "").trim().replace(/^Bearer\s+/i, "");
      const account = String(accountId ?? "").trim();
      if (!token || !account) throw new PlanLoginError("project_token_login_required");
      // Another login (a new sign-in) starts with nothing cached from the one before.
      if (!session || session.loginToken !== token || session.accountId !== account) {
        session = { loginToken: token, accountId: account, finding: null, entry: null };
      }
      const current = session;
      try {
        // The key record may be gone (404): the account is then looked up once more before this fails.
        for (let round = 1; ; round += 1) {
          try {
            const keyLocation = await locate(current, token, account);
            const value = await mintedToken(current, keyLocation, token, rejectedFingerprint);
            return { token: value.token, ...keyLocation };
          } catch (error) {
            if (error instanceof KeyRecordGone && round === 1) {
              // Only an explicit "not found" throws the key's location away (ZCode: "仅明确不存在才
              // 废弃 ID"). ZCode then fails with project_token_invalid_response and looks the account up
              // on its next request; the bridge, which has no next request to count on, does both here.
              current.location = null;
              current.finding = null;
              current.entry = null;
              location.delete();
              continue;
            }
            throw error;
          }
        }
      } catch (error) {
        if (current !== session) throw new PlanLoginError("project_token_scope_invalidated");
        if (error instanceof PlanLoginError) throw error;
        throw new PlanLoginError(failureCode(error));
      }
    },
  };

  /** Where the account's key lives: looked up once per run, and remembered in `location`. */
  async function locate(current, loginToken, accountId) {
    if (current.location) return current.location;
    const saved = location.load(accountId);
    if (saved) {
      current.location = saved;
      return saved;
    }
    if (!current.finding) {
      const pending = findLocation(loginToken).then(
        (found) => {
          if (current !== session) throw new PlanLoginError("project_token_scope_invalidated");
          current.location = found;
          location.save(accountId, found);
          return found;
        },
        (error) => {
          // A lookup that failed is not cached: the next request tries again.
          if (current.finding === pending) current.finding = null;
          throw error;
        },
      );
      current.finding = pending;
    }
    return current.finding;
  }

  async function mintedToken(current, keyLocation, loginToken, rejectedFingerprint) {
    let entry = current.entry;
    // Only the token the server rejected is dropped; a late rejection of an older one changes nothing.
    if (rejectedFingerprint && entry?.fingerprint === rejectedFingerprint) {
      entry.value = undefined;
      entry.refreshAt = undefined;
    }
    if (entry?.pending) return entry.pending;
    if (entry?.value && now() < Math.min(entry.refreshAt, entry.value.expiresAt)) return entry.value;
    entry ??= {};
    current.entry = entry;
    const startedAt = now();
    const pending = Promise.resolve()
      .then(() =>
        issue(
          loginToken,
          keyLocation,
          () => current.entry === entry && Boolean(entry.value) && now() < entry.value.expiresAt,
        ),
      )
      .then((raw) => {
        const minted = tokenFrom(raw, startedAt, now);
        if (current.entry !== entry) throw new PlanLoginError("project_token_scope_invalidated");
        entry.fingerprint = fingerprintOf(minted.token);
        entry.value = minted;
        entry.refreshAt = minted.expiresAt - REFRESH_LEAD_MS - Math.max(0, Math.min(1, random())) * REFRESH_JITTER_MS;
        return minted;
      })
      .catch((error) => {
        if (current.entry !== entry) throw new PlanLoginError("project_token_scope_invalidated");
        // A blip while a token is still good keeps that token and tries again in five seconds.
        // A refusal (401, 403) or a malformed answer fails: those are not made better by waiting.
        if (isTransient(error) && entry.value && now() < entry.value.expiresAt) {
          entry.refreshAt = Math.min(now() + REFRESH_RETRY_BACKOFF_MS, entry.value.expiresAt);
          return entry.value;
        }
        current.entry = null;
        throw error;
      })
      .finally(() => {
        if (entry.pending === pending) entry.pending = undefined;
      });
    entry.pending = pending;
    return pending;
  }
}
