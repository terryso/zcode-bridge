// The personal account's credential on its own: reading the login out of ZCode's store, the
// Keychain, the token protocol, the note of which credential is out of quota, and the choice
// between the two credentials. No agent and no model here: the Keychain and BigModel's API are
// stand-ins.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_KEY, LOGIN_TOKEN, OTHER_KEY, PAT, SIGNED_IN, STORE_KEY as KEY, filesUnder, localClock, seal, writeStore } from "../fixtures/login-store.mjs";
import {
  BIGMODEL_ORIGIN,
  KEYCHAIN_SERVICE,
  PlanLoginError,
  PlanRequestError,
  createLocationCache,
  createPlanTokenClient,
  credentialsFile,
  fetchJson,
  keychainItemExists,
  loginMaterial,
  readLogin,
  readSealingKey,
} from "../../src/plan-login.js";
import { exhaustedUntil, markExhausted, quotaFile, quotaResetTime, readQuotaState } from "../../src/quota.js";
import { createCredentialPool, credentialReason, credentialWarnings, loadAccountModels } from "../../src/account.js";

const OTHER_PAT = "short-lived-project-access-token-001";
const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 10, 7, 0, 0); // 15:00 in Beijing
const RESET = Date.UTC(2026, 11, 10, 7, 45, 0); // 15:45 in Beijing
/** ZCode's message for a used-up 5-hour quota, as captured from ZCode 0.18.4 on 2026-12-10. */
const QUOTA_MESSAGE = "[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-10 15:45:00 重置。][202612101520375fdacd98d72945ec]";

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "zcode-bridge-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A ZCode store with the given values, sealed with `key`. */
const store = (t, values, key) => writeStore(scratch(t), values, key);

const minted = (accessToken) => ({ code: 200, data: { accessToken, tokenType: "Bearer", expiresIn: 3600, expiresAt: NOW + 3_600_000 } });
const zcodeKey = (apiKey) => ({ name: "zcode-api-key", apiKey });

/**
 * BigModel's management API. `customer`, `keys` and `token` replace one of its three answers; a
 * function gets the number of calls made to that endpoint so far, this one included.
 */
function bigmodel({ customer, keys, token, onCall } = {}) {
  const calls = [];
  const pick = (choice, suffix, fallback) => {
    const value = typeof choice === "function" ? choice(calls.filter((call) => call.url.endsWith(suffix)).length) : choice;
    return value === undefined ? fallback : value;
  };
  const request = async (url, init = {}) => {
    const call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    await onCall?.(call, calls.length);
    let answer;
    if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
      answer = pick(customer, "/getCustomerInfo", {
        code: 200,
        data: { organizations: [{ organizationId: "org-1", organizationName: "默认机构", projects: [{ projectId: "proj-1", projectName: "默认项目" }] }] },
      });
    } else if (url.endsWith("/api_keys")) {
      answer = pick(keys, "/api_keys", { code: 200, data: [{ name: "another-key", apiKey: "id-other" }, zcodeKey("id-1")] });
    } else if (url.endsWith("/access_tokens")) {
      answer = pick(token, "/access_tokens", minted(PAT));
    } else {
      throw new Error(`unexpected request ${url}`);
    }
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return {
    request,
    calls,
    mints: () => calls.filter((call) => call.url.endsWith("/access_tokens")).length,
    methods: () => calls.map((call) => call.method).join(","),
  };
}

const CUSTOMER_URL = `${BIGMODEL_ORIGIN}/api/biz/customer/getCustomerInfo`;
const KEYS_URL = `${BIGMODEL_ORIGIN}/api/biz/v1/organization/org-1/projects/proj-1/api_keys`;
/** A location store that remembers nothing. */
const NO_LOCATION = { load: () => null, save() {}, delete() {} };

// ---- the store ------------------------------------------------------------------------------------

test("a sealed value has the shape the real store's values have, and names the key that sealed it", () => {
  // Measured in a real store on 2026-12-10: enc:v2:os, then 24 hex characters, then 16, 22 and
  // however many characters in base64url.
  const sealed = seal(LOGIN_TOKEN, KEY);
  assert.match(sealed, /^enc:v2:os:[a-f0-9]{24}:[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
  assert.equal(sealed.slice(10, 34), createHash("sha256").update(KEY).digest("hex").slice(0, 24));
});

test("the login comes out of ZCode's sealed store: a BigModel sign-in, and a Z.ai sign-in with a BigModel account linked", (t) => {
  const direct = store(t, { ...SIGNED_IN, unrelated: seal("sealed with another key", OTHER_KEY) });
  assert.deepEqual(readLogin(direct, KEY), { accountIdentity: "user-1", loginToken: LOGIN_TOKEN }, "only the login's own values are opened");

  const linked = store(t, {
    "oauth:active_provider": "zai",
    "oauth:zai:access_token": "zai-token",
    "oauth:zai:user_info": JSON.stringify({ id: "user-2", username: "b", displayName: "B" }),
    "oauth:linked_bigmodel": JSON.stringify({ userId: "user-2", customerId: "cust-9", accessToken: "linked-login-token" }),
  });
  assert.deepEqual(readLogin(linked, KEY), { accountIdentity: "cust-9", loginToken: "linked-login-token" }, "BigModel is asked with the linked account, as the desktop app does");

  // A Z.ai profile is stored as the backend's data.user: its id is the user_id.
  const zaiCn = store(t, {
    "oauth:active_provider": "zai_cn",
    "oauth:zai_cn:access_token": "zai-token",
    "oauth:zai_cn:user_info": JSON.stringify({ user_id: "user-3", name: "C", email: "c@example.test" }),
    "oauth:linked_bigmodel": JSON.stringify({ userId: "user-3", customerId: "cust-3", accessToken: "linked-login-token" }),
  });
  assert.deepEqual(readLogin(zaiCn, KEY), { accountIdentity: "cust-3", loginToken: "linked-login-token" });

  // A link counts with both logins there too, but only for the account that is signed in now.
  const both = store(t, { ...SIGNED_IN, "oauth:linked_bigmodel": JSON.stringify({ userId: "user-1", customerId: "cust-1", accessToken: "linked-login-token" }) });
  assert.deepEqual(readLogin(both, KEY), { accountIdentity: "cust-1", loginToken: "linked-login-token" });

  // A link made for another account is left alone: the sign-in's own identity is what is used.
  const otherLink = store(t, { ...SIGNED_IN, "oauth:linked_bigmodel": JSON.stringify({ userId: "someone-else", customerId: "cust-8", accessToken: "another-login-token" }) });
  assert.deepEqual(readLogin(otherLink, KEY), { accountIdentity: "user-1", loginToken: LOGIN_TOKEN });

  // What is no login, by ZCode's own reading (profileFromSnapshot, tokenSetFromSnapshot): a Z.ai
  // sign-in whose link was made for another account or has no user, a profile without an id, a
  // username or a display name, a Z.ai profile with nothing usable in it, a provider without a
  // token, nothing.
  const plain = (value) => value;
  const zai = { "oauth:active_provider": "zai", "oauth:zai:access_token": "zai-token", "oauth:zai:user_info": '{"id":"user-2"}' };
  const zaiSignedIn = { ...zai, "oauth:zai:user_info": '{"id":"user-2","username":"b","displayName":"B"}' };
  for (const values of [
    { ...zaiSignedIn, "oauth:linked_bigmodel": '{"userId":"someone-else","customerId":"c","accessToken":"t"}' },
    { ...zaiSignedIn, "oauth:linked_bigmodel": '{"userId":2,"customerId":"c","accessToken":"t"}' },
    { ...zaiSignedIn },
    { ...zai, "oauth:zai:user_info": '{"id":"user-2","username":"b"}' },
    { ...zai, "oauth:zai:user_info": '{"user_id":7,"name":""}', "oauth:linked_bigmodel": '{"userId":"unknown","customerId":"c","accessToken":"t"}' },
    zai,
    { ...SIGNED_IN, "oauth:bigmodel:user_info": '{"username":"a"}' },
    { ...SIGNED_IN, "oauth:bigmodel:user_info": '{"username":"a","displayName":"A"}' },
    { ...SIGNED_IN, "oauth:bigmodel:user_info": '{"id":"user-1","username":"a"}' },
    { "oauth:active_provider": "bigmodel" },
    {},
  ]) {
    assert.equal(loginMaterial(values, plain), null, JSON.stringify(values));
  }
});

test("a store that cannot be read says so with a fixed code, and nothing else", (t) => {
  const file = store(t, { "oauth:active_provider": "bigmodel" });
  assert.throws(
    () => readLogin(file, OTHER_KEY),
    (error) => error.code === "store-key-mismatch" && error.message === "store-key-mismatch" && error.cause === undefined,
    "the Keychain's key is not the key that sealed it: every value names another key",
  );
  assert.throws(() => readLogin(file, KEY), { code: "not-logged-in" }, "signed in to nothing that reaches BigModel");

  // A value that lost its shape is unreadable, as a damaged one is — not a matter of the key.
  const damagedFile = store(t, SIGNED_IN);
  const record = JSON.parse(readFileSync(damagedFile, "utf8"));
  const sealed = record["oauth:active_provider"];
  assert.equal(sealed.slice(0, 10), "enc:v2:os:", "what the damaged values below start from");
  const rest = sealed.slice(34);
  for (const [name, value] of [
    ["no fingerprint, which is how the first port read the real store", `enc:v2:os:${rest}`],
    ["a fingerprint that is not one", `enc:v2:os:not-a-fingerprint:${rest}`],
    ["cut short", sealed.slice(0, -4)],
  ]) {
    writeFileSync(damagedFile, JSON.stringify({ ...record, "oauth:active_provider": value }));
    assert.throws(() => readLogin(damagedFile, KEY), { code: "store-unreadable" }, name);
  }

  const plain = join(scratch(t), "credentials.json");
  for (const content of ["{not json", "[]", "null"]) {
    writeFileSync(plain, content);
    assert.throws(() => readLogin(plain, KEY), { code: "store-unreadable" }, content);
  }
  // Sealed with a file key, as a ZCode on a headless server does (source env), or by the older
  // cipher: the Keychain's key is not what opens these, and the bridge does not try.
  const fileKeySealed = `enc:v2:env:${seal("bigmodel", OTHER_KEY).slice(10)}`;
  assert.match(fileKeySealed, /^enc:v2:env:[a-f0-9]{24}:/);
  for (const value of [fileKeySealed, "enc:v1:abc"]) {
    writeFileSync(plain, JSON.stringify({ "oauth:active_provider": value }));
    assert.throws(() => readLogin(plain, KEY), { code: "store-key-source" }, "sealed with a file key or by an older cipher: another kind of ZCode installation");
  }
  writeFileSync(plain, JSON.stringify({ ...SIGNED_IN, "oauth:bigmodel:access_token": "plain-token" }));
  assert.deepEqual(readLogin(plain, KEY), { accountIdentity: "user-1", loginToken: "plain-token" }, "a value that was never sealed is read as it is");
});

test("the store is where ZCode puts it: its data directory, which the bridge also hands the agent", () => {
  assert.equal(credentialsFile({ env: {}, home: "/users/me" }), join("/users/me", ".zcode", "v2", "credentials.json"));
  assert.equal(credentialsFile({ env: { ZCODE_DATA_BASE_DIR: " /data/zcode " }, home: "/users/me" }), join("/data/zcode", ".zcode", "v2", "credentials.json"));
});

// ---- the Keychain ---------------------------------------------------------------------------------

test("the Keychain entry is named for the store's path, and the key is read with macOS's own tool", async () => {
  const secret = randomBytes(32).toString("base64url");
  const runs = [];
  const file = "/Users/me/.zcode/v2/credentials.json";
  const sealed = await readSealingKey(file, {
    run: async (...args) => {
      runs.push(args);
      return `${secret}\n`;
    },
  });
  assert.deepEqual(sealed, { key: Buffer.from(secret, "base64url"), reason: null });
  assert.deepEqual(runs, [
    [["find-generic-password", "-s", "ZCode Credential Encryption", "-a", createHash("sha256").update(file).digest("hex"), "-w"], { timeoutMs: 120_000 }],
  ]);
  assert.equal(KEYCHAIN_SERVICE, "ZCode Credential Encryption");
});

test("what the Keychain refuses comes back as a reason, never as what it printed", async () => {
  const refusal = (fields) => Object.assign(new Error("security failed"), { stderr: "", ...fields });
  const cases = [
    [refusal({ code: 44 }), "keychain-not-found"],
    [refusal({ stderr: "security: The specified item could not be found in the keychain. " }), "keychain-not-found"],
    [refusal({ code: 36, stderr: "security: User interaction is not allowed.\n" }), "keychain-denied"],
    [refusal({ code: null, killed: true }), "keychain-timeout"],
    [refusal({ code: "ENOENT" }), "keychain-unavailable"],
  ];
  for (const [failure, reason] of cases) {
    assert.deepEqual(await readSealingKey("/nowhere/credentials.json", { run: async () => { throw failure; } }), { key: null, reason }, reason);
  }
  for (const printed of ["", "not-a-key", `${"k".repeat(42)}\n`, "k".repeat(44)]) {
    assert.deepEqual(await readSealingKey("/nowhere/credentials.json", { run: async () => printed }), { key: null, reason: "keychain-malformed" }, printed);
  }

  // The question `doctor` asks is whether the entry exists, not what it holds: no `-w`, so no dialog.
  const asked = [];
  const exists = (run) => keychainItemExists("/nowhere/credentials.json", { platform: "darwin", run });
  assert.equal(await exists(async (args) => { asked.push(args); return "keychain: /Library/Keychains/login.keychain-db\n"; }), true);
  assert.equal(asked[0].includes("-w"), false);
  assert.equal(await exists(async () => { throw refusal({ code: 44 }); }), false);
  assert.equal(await exists(async () => { throw refusal({ code: 1 }); }), null, "could not be told");
  assert.equal(await keychainItemExists("/nowhere/credentials.json", { platform: "linux", run: async () => { throw new Error("must not run"); } }), null, "no Keychain there");
});

test("a Keychain question still open when the run is over is taken back", { timeout: 10_000 }, async (t) => {
  // The tool gets the run's signal next to its time limit, and is ended when the run aborts it.
  const asked = [];
  const controller = new AbortController();
  const waiting = readSealingKey("/nowhere/credentials.json", {
    signal: controller.signal,
    run: (args, options) =>
      new Promise((settle, reject) => {
        asked.push(options);
        options.signal.addEventListener("abort", () => reject(Object.assign(new Error("security failed"), { cancelled: true })), { once: true });
      }),
  });
  await Promise.resolve();
  assert.deepEqual(asked, [{ timeoutMs: 120_000, signal: controller.signal }]);
  controller.abort();
  assert.deepEqual(await waiting, { key: null, reason: "keychain-cancelled" });

  // Asked for once the run is over: the Keychain is not bothered at all.
  const late = [];
  assert.deepEqual(
    await readSealingKey("/nowhere/credentials.json", { signal: controller.signal, run: async (...args) => { late.push(args); return "x"; } }),
    { key: null, reason: "keychain-cancelled" },
  );
  assert.deepEqual(late, []);

  // With the tool's own wiring: a stand-in for `security` that waits the way a dialog does, and
  // that exits cleanly — not by the signal — when it is ended.
  const standIn = join(scratch(t), "security-stand-in");
  writeFileSync(standIn, `#!${process.execPath}\nprocess.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const slow = new AbortController();
  const reading = readSealingKey("/nowhere/credentials.json", { signal: slow.signal, command: standIn });
  await new Promise((settle) => setTimeout(settle, 300));
  slow.abort();
  assert.deepEqual(await reading, { key: null, reason: "keychain-cancelled" });
});

// ---- the token protocol ---------------------------------------------------------------------------

/** A token client over a scratch location file, with a clock the test can move. */
function client(t, options = {}) {
  const api = bigmodel(options);
  const clock = { at: NOW };
  const file = join(scratch(t), "plan-key-location.json");
  const token = createPlanTokenClient({
    request: api.request,
    location: options.location ?? createLocationCache(file),
    clientVersion: "4.2.0",
    now: () => clock.at,
    random: () => 0,
  });
  return {
    api,
    token,
    file,
    advance: (ms) => (clock.at += ms),
    input: { loginToken: LOGIN_TOKEN, accountId: "user-1" },
  };
}
/** When a token minted at NOW, which lives an hour, is asked for again: two minutes before it expires. */
const REFRESH_AT = 58 * MINUTE;

test("a token is issued with the three calls the desktop app makes, and kept while it is fresh", async (t) => {
  const { api, token, file, advance, input } = client(t);
  const answers = await Promise.all([token.resolve(input), token.resolve(input), token.resolve(input)]);
  const expected = { token: PAT, apiKeyId: "id-1", organizationId: "org-1", projectId: "proj-1" };
  assert.deepEqual(answers, [expected, expected, expected]);
  assert.equal(api.calls.length, 3, "three requests at once are one lookup and one token");
  assert.deepEqual(
    api.calls.map((call) => [call.method, call.url, call.headers.Authorization]),
    [
      ["GET", CUSTOMER_URL, LOGIN_TOKEN],
      ["GET", KEYS_URL, LOGIN_TOKEN],
      ["POST", `${KEYS_URL}/id-1/access_tokens`, `Bearer ${LOGIN_TOKEN}`],
    ],
    'the lookups want the bare login token (with "Bearer" the server takes the login for dead); issuing wants "Bearer"',
  );
  assert.deepEqual([api.calls[2].body, Object.keys(api.calls[0].headers)], [{ clientType: "zcode", clientVersion: "4.2.0" }, ["Authorization", "Content-Type"]]);

  advance(REFRESH_AT - 1);
  assert.equal((await token.resolve(input)).token, PAT);
  assert.equal(api.calls.length, 3, "nothing is asked for again while the token is fresh");
  advance(1);
  assert.equal((await token.resolve({ ...input, loginToken: `Bearer ${LOGIN_TOKEN}` })).token, PAT, "a token written as a header value is the same login");
  assert.equal(api.methods(), "GET,GET,POST,POST", "then only the token: where the key lives is remembered");
  // What is on disk is the key's location, for its owner to read, and nothing of the login.
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { accountId: "user-1", location: { organizationId: "org-1", projectId: "proj-1", apiKeyId: "id-1" } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("where the key lives is remembered between runs, and for its account only", async (t) => {
  const first = client(t);
  await first.token.resolve(first.input);
  const later = client(t, { location: createLocationCache(first.file) });
  assert.equal((await later.token.resolve(later.input)).token, PAT);
  assert.equal(later.api.methods(), "POST", "a new process reads the location back");

  const another = client(t, { location: createLocationCache(first.file) });
  await another.token.resolve({ ...another.input, accountId: "user-2" });
  assert.equal(another.api.methods(), "GET,GET,POST", "the record of another account is not used");

  // A record that cannot be read, or lost its shape, only costs the lookups.
  for (const content of ["{broken", JSON.stringify({ accountId: "user-1", location: { organizationId: "org-1" } }), "null"]) {
    writeFileSync(first.file, content);
    const damaged = client(t, { location: createLocationCache(first.file) });
    assert.equal((await damaged.token.resolve(damaged.input)).token, PAT, content);
    assert.equal(damaged.api.methods(), "GET,GET,POST", content);
  }
});

test("a token the server rejected is dropped and replaced; a rejection of another token changes nothing", async (t) => {
  const { api, token, input } = client(t, { token: (mints) => minted(mints === 1 ? PAT : OTHER_PAT) });
  const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
  assert.equal((await token.resolve(input)).token, PAT);
  assert.equal((await token.resolve({ ...input, rejectedFingerprint: fingerprint("some other token") })).token, PAT);
  assert.equal(api.mints(), 1);
  assert.equal((await token.resolve({ ...input, rejectedFingerprint: fingerprint(PAT) })).token, OTHER_PAT);
  assert.equal(api.methods(), "GET,GET,POST,POST");
  assert.equal((await token.resolve(input)).token, OTHER_PAT, "and the new one is kept");
});

test("the project is picked as the desktop app picks it, and a missing key is reported, never created", async () => {
  const project = (projectId, projectName, projectType) => ({ projectId, projectName, projectType });
  const organizations = (list) => ({ code: 200, data: { organizations: list } });
  const pick = async (customer) => {
    const api = bigmodel({ customer });
    const found = await createPlanTokenClient({ request: api.request, location: NO_LOCATION, now: () => NOW }).resolve({ loginToken: LOGIN_TOKEN, accountId: "user-1" });
    return [[found.organizationId, found.projectId], api.methods()];
  };
  // Team projects (type 2) are left out of the choice, and an organization with none is too.
  // The names "默认机构" and "默认项目" win; failing them, the first.
  assert.deepEqual(
    await pick(organizations([
      { organizationId: "org-work", organizationName: "默认机构", projects: [project("p-team", "默认项目", "2")] },
      { organizationId: "org-9", organizationName: "实验室", projects: [project("p-a", "Scratch"), project("p-b", "工作台")] },
      { organizationId: "org-2", organizationName: "Work", projects: [project("p-c", "默认项目")] },
    ])),
    [["org-9", "p-a"], "GET,GET,POST"],
  );
  assert.deepEqual(
    await pick(organizations([
      { organizationId: "org-2", organizationName: "Work", projects: [project("p-c", "默认项目")] },
      { organizationId: "org-home", organizationName: "我的默认机构", projects: [project("p-x", "Scratch"), project("p-y", "默认项目")] },
    ])),
    [["org-home", "p-y"], "GET,GET,POST"],
  );
  await assert.rejects(pick(organizations([{ organizationId: "org-work", projects: [project("p-team", "默认项目", "2")] }, { organizationId: "org-empty", projects: [] }])), {
    code: "project_token_project_unavailable",
  });

  // The desktop app creates the key when it is missing (a POST to the key list). The bridge reports it.
  for (const list of [[], [{ name: "another-key", apiKey: "id-other" }], [{ name: "zcode-api-key" }]]) {
    const api = bigmodel({ keys: { code: 200, data: list } });
    await assert.rejects(createPlanTokenClient({ request: api.request, location: NO_LOCATION, now: () => NOW }).resolve({ loginToken: LOGIN_TOKEN, accountId: "u" }), {
      code: "plan_key_missing",
    });
    assert.equal(api.methods(), "GET,GET", JSON.stringify(list));
  }
});

test("a key record that is gone is looked up once more before the failure stands", async (t) => {
  // The key was recreated under another id while its old location was remembered.
  const moved = client(t, {
    keys: (lists) => ({ code: 200, data: [zcodeKey(lists === 1 ? "id-old" : "id-new")] }),
    token: (mints) => (mints === 1 ? { code: 404 } : minted(OTHER_PAT)),
  });
  assert.equal((await moved.token.resolve(moved.input)).token, OTHER_PAT);
  const path = (call) => `${call.method} ${call.url.slice(BIGMODEL_ORIGIN.length)}`;
  assert.deepEqual(
    moved.api.calls.map(path),
    [
      "GET /api/biz/customer/getCustomerInfo",
      "GET /api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "POST /api/biz/v1/organization/org-1/projects/proj-1/api_keys/id-old/access_tokens",
      "GET /api/biz/customer/getCustomerInfo",
      "GET /api/biz/v1/organization/org-1/projects/proj-1/api_keys",
      "POST /api/biz/v1/organization/org-1/projects/proj-1/api_keys/id-new/access_tokens",
    ],
  );
  assert.equal(JSON.parse(readFileSync(moved.file, "utf8")).location.apiKeyId, "id-new", "the remembered location follows the key");

  // Gone for good: one lookup more, then the failure.
  const gone = bigmodel({ token: { code: 404 } });
  await assert.rejects(createPlanTokenClient({ request: gone.request, location: NO_LOCATION, now: () => NOW }).resolve({ loginToken: LOGIN_TOKEN, accountId: "u" }), {
    code: "plan_key_gone",
  });
  assert.equal(gone.methods(), "GET,GET,POST,GET,GET,POST");

  // Deleted from the list as well: then it is missing, as above.
  const deleted = bigmodel({ keys: (lists) => ({ code: 200, data: lists === 1 ? [zcodeKey("id-1")] : [] }), token: { code: 404 } });
  await assert.rejects(createPlanTokenClient({ request: deleted.request, location: NO_LOCATION, now: () => NOW }).resolve({ loginToken: LOGIN_TOKEN, accountId: "u" }), {
    code: "plan_key_missing",
  });
  assert.equal(deleted.methods(), "GET,GET,POST,GET,GET");
});

test("what BigModel refuses is reported as its status, with a second attempt for a blip only", async (t) => {
  const cases = [
    [{ kind: "http", status: 401 }, "project_token_http_401", "GET,GET,POST"],
    [{ kind: "http", status: 403 }, "project_token_http_403", "GET,GET,POST"],
    // A "Retry-After" longer than a second is left alone rather than waited out.
    [{ kind: "http", status: 429, retryAfterMs: 60_000 }, "project_token_http_429", "GET,GET,POST"],
    [{ kind: "http", status: 503 }, "project_token_http_503", "GET,GET,POST,POST"],
    [{ kind: "network" }, "project_token_network_error", "GET,GET,POST,POST"],
    [{ kind: "timeout" }, "project_token_timeout", "GET,GET,POST,POST"],
  ];
  for (const [failure, code, methods] of cases) {
    const { api, token, input } = client(t, { token: new PlanRequestError(failure) });
    const error = await token.resolve(input).catch((caught) => caught);
    assert.deepEqual([error.name, error.code, error.message, error.cause, error.failure], ["PlanLoginError", code, code, undefined, undefined], code);
    assert.equal(api.methods(), methods, code);
  }
  // A short "Retry-After" is honoured: 250 ms at least, then one attempt more.
  const brief = client(t, { token: (mints) => (mints === 1 ? new PlanRequestError({ kind: "http", status: 429, retryAfterMs: 100 }) : minted(PAT)) });
  const startedAt = Date.now();
  assert.equal((await brief.token.resolve(brief.input)).token, PAT);
  assert.ok(Date.now() - startedAt >= 200, "the second attempt did not follow at once");
  assert.equal(brief.api.methods(), "GET,GET,POST,POST");

  // The lookups can be refused the same way, and are then made again on the next request.
  const lookup = client(t, { customer: (calls) => (calls === 1 ? new PlanRequestError({ kind: "http", status: 401 }) : undefined) });
  await assert.rejects(lookup.token.resolve(lookup.input), { code: "project_token_http_401" });
  assert.equal((await lookup.token.resolve(lookup.input)).token, PAT);
  assert.equal(lookup.api.methods(), "GET,GET,GET,POST", "the refused lookup, then a whole one");
});

test("a still-valid token survives a blip; a refusal is not a blip", async (t) => {
  let trouble = null; // what the token endpoint does on top of its usual answer
  const throwing = (call) => {
    if (trouble && call.method === "POST") throw trouble;
  };
  const blip = client(t, { onCall: throwing });
  await blip.token.resolve(blip.input);
  blip.advance(REFRESH_AT); // the moment the token is asked for again

  // The endpoint cannot be reached: the token in hand is kept, and the refresh asked again 5 s later.
  trouble = new PlanRequestError({ kind: "network" });
  assert.equal((await blip.token.resolve(blip.input)).token, PAT);
  assert.equal((await blip.token.resolve(blip.input)).token, PAT);
  assert.equal(blip.api.mints(), 2, "one failed attempt: with a good token in hand a second is not worth the wait");
  blip.advance(5_000);
  assert.equal((await blip.token.resolve(blip.input)).token, PAT);
  assert.equal(blip.api.mints(), 3, "asked again five seconds later");
  // But not past its expiry.
  blip.advance(2 * MINUTE);
  await assert.rejects(blip.token.resolve(blip.input), { code: "project_token_network_error" });

  // A refusal while a token is still good drops it at once: keeping it would only repeat the refusal.
  trouble = null;
  const strict = client(t, { onCall: throwing });
  await strict.token.resolve(strict.input);
  strict.advance(REFRESH_AT);
  trouble = new PlanRequestError({ kind: "http", status: 401 });
  await assert.rejects(strict.token.resolve(strict.input), { code: "project_token_http_401" });
  assert.equal(strict.api.mints(), 2);
  trouble = null;
  assert.equal((await strict.token.resolve(strict.input)).token, PAT, "a new token is asked for, and kept");
});

test("answers that are not a token fail with a fixed code, and carry nothing of the answer", async (t) => {
  const bad = [
    [{ code: 200, data: { enable: false, accessToken: "not-to-be-used" } }, "project_token_disabled"],
    [{ code: 500, data: "server-private-detail" }, "project_token_invalid_response"],
    // The lifetime has to be there: the token's expiry is counted from it, not from the server's clock.
    [{ code: 200, data: { accessToken: PAT, tokenType: "Bearer", expiresAt: NOW + 3_600_000 } }, "project_token_invalid_response"],
    [{ code: 200, data: { accessToken: "  ", tokenType: "Bearer", expiresIn: 60, expiresAt: NOW + 60_000 } }, "project_token_invalid_response"],
    [{ code: 200, data: { accessToken: "x", tokenType: "Basic", expiresIn: 60, expiresAt: NOW + 60_000 } }, "project_token_invalid_response"],
    [{ code: 200, data: { accessToken: "x", tokenType: "Bearer", expiresIn: 0, expiresAt: NOW } }, "project_token_invalid_response"],
    [{ code: 403, data: { message: "server-private-detail" } }, "project_token_invalid_response"],
    ["not an envelope at all", "project_token_invalid_response"],
  ];
  for (const [answer, code] of bad) {
    const { token, input } = client(t, { token: answer });
    const error = await token.resolve(input).catch((caught) => caught);
    assert.deepEqual([error.name, error.code, error.message, error.cause], ["PlanLoginError", code, code, undefined], JSON.stringify(answer));
    for (const secret of ["server-private-detail", "not-to-be-used"]) {
      assert.equal(JSON.stringify(error).includes(secret), false, `${secret} is in no error`);
    }
  }
  for (const options of [{ customer: { code: 500 } }, { customer: { code: 200, data: { organizations: "not a list" } } }, { keys: { code: 200, data: { not: "a list" } } }]) {
    const { token, input } = client(t, options);
    await assert.rejects(token.resolve(input), { code: "project_token_invalid_response" }, JSON.stringify(options));
  }
  // A request that fails its own way is a network failure; without a login nothing is asked at all.
  const odd = client(t, { onCall: () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(odd.token.resolve(odd.input), { code: "project_token_network_error" });
  const nobody = createPlanTokenClient({ request: async () => { throw new Error("must not ask"); }, location: NO_LOCATION });
  for (const input of [{ accountId: "user-1" }, { loginToken: "  ", accountId: "user-1" }, { loginToken: LOGIN_TOKEN }, {}]) {
    await assert.rejects(nobody.resolve(input), { code: "project_token_login_required" });
  }
});

test("fetchJson: a 404 is an answer, 429 and 5xx are transient, and nothing else of a response survives", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const asked = [];
  const answer = (status, body = "{}", headers = {}) => {
    globalThis.fetch = async (url, init) => {
      asked.push([url, init]);
      return new Response(body, { status, headers });
    };
  };
  const url = "https://bigmodel.test/api/biz/customer/getCustomerInfo";
  const call = () => fetchJson(url, { method: "GET", headers: { Authorization: "secret-login" } });

  answer(404, '{"data":"secret"}');
  assert.deepEqual(await call(), { code: 404 });
  const [sentUrl, init] = asked[0];
  assert.deepEqual([sentUrl, init.method, init.headers, init.body, init.signal instanceof AbortSignal], [url, "GET", { Authorization: "secret-login" }, undefined, true]);

  answer(429, "{}", { "retry-after": "0.5" });
  await assert.rejects(call(), (error) => error.failure?.kind === "http" && error.failure.status === 429 && error.failure.retryAfterMs === 500);
  answer(429);
  await assert.rejects(call(), (error) => error.failure.status === 429 && !("retryAfterMs" in error.failure), "no Retry-After: none made up");
  answer(503, '{"data":"secret"}');
  await assert.rejects(call(), (error) => error.failure.status === 503 && !JSON.stringify(error).includes("secret"));
  answer(401, '{"data":"secret"}');
  await assert.rejects(call(), (error) => error.failure.kind === "http" && error.failure.status === 401 && !JSON.stringify(error).includes("secret"));

  for (const body of ["x".repeat(70 * 1024), "{not json"]) {
    answer(200, body);
    await assert.rejects(call(), (error) => error.name === "PlanLoginError" && error.code === "project_token_invalid_response");
  }
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(call(), (error) => error.failure.kind === "network" && !JSON.stringify(error).includes("secret-login"));
  globalThis.fetch = async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  await assert.rejects(call(), (error) => error.failure.kind === "timeout");
});

// ---- out of quota ---------------------------------------------------------------------------------

test("the reset time in ZCode's message is Beijing time, whatever this machine is set to", (t) => {
  // Read under a clock that is not Beijing's, whatever this machine is set to.
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  assert.equal(quotaResetTime(QUOTA_MESSAGE, NOW), RESET);
  assert.equal(quotaResetTime("您的限额将在 2026-12-10 15:45:00 重置", NOW), RESET, "only the time matters");
  // Without a time, or with one that already passed (a message in some other zone): a quarter of an hour.
  for (const message of ["no time in here", "[1308] 将在 2020-01-01 00:00:00 重置", "[1308] 将在 2026-12-10 07:00:00 重置", null]) {
    assert.equal(quotaResetTime(message, NOW), NOW + 15 * MINUTE, String(message));
  }
});

test("a source that ran out of quota is remembered until its window resets, and forgotten after", (t) => {
  const home = scratch(t);
  assert.deepEqual(readQuotaState(home), {});
  markExhausted(home, "login", { until: RESET, code: "1308", now: NOW });
  const state = readQuotaState(home);
  assert.deepEqual(state, { login: { exhaustedUntil: "2026-12-10T07:45:00.000Z", code: "1308", at: "2026-12-10T07:00:00.000Z" } }, "the source, the time and the code: nothing else");
  assert.deepEqual([exhaustedUntil(state, "login", NOW), exhaustedUntil(state, "api-key", NOW), exhaustedUntil(state, "login", RESET)], [RESET, 0, 0]);
  assert.equal(statSync(quotaFile(home)).mode & 0o777, 0o600);

  markExhausted(home, "api-key", { until: RESET + MINUTE, code: "1308", now: RESET });
  assert.deepEqual(Object.keys(readQuotaState(home)), ["api-key"], "what has reset is dropped at the next write");
  writeFileSync(quotaFile(home), "{broken");
  assert.deepEqual(readQuotaState(home), {}, "an unreadable file reads as nothing remembered");
  markExhausted("/dev/null/not-a-directory", "login", { until: RESET, code: "1308", now: NOW }); // never throws
});

// ---- the choice between the credentials -----------------------------------------------------------

const PLAN = "account:bigmodel-individual-coding-plan";
const REQUEST = {
  providerId: PLAN,
  sessionId: "sess_1",
  accountAccess: { type: "zhipu-account", accountType: "bigmodel", mode: "individual-coding-plan", entitled: true },
};
/** The answer for the personal account: a short-lived token and the id of the key it comes from. */
const WITH_TOKEN = { headersApplied: true, requestAuth: { apiKey: PAT, apiKeyId: "id-1" } };
/** The answer for the coding plan API key: the key itself, as before. */
const WITH_KEY = { headersApplied: true, requestAuth: { apiKey: API_KEY } };
const quotaEvents = (events) => events.filter((event) => event.type === "quota").map(({ type, at, ...event }) => event);
const warningsOf = (credentials, extra = {}) => credentialWarnings({ ...credentials.report(), ...extra });

/**
 * A pool over a sealed store in `home` and the token endpoint's stand-ins. `keychain` is what
 * reading the Keychain answers (a key, or `{key: null, reason}`); the clock stands still unless
 * the test moves it.
 */
function pool(t, { credential, keychain = KEY, signedIn = SIGNED_IN, apiKey = API_KEY, state, noStore = false, ...endpoint } = {}) {
  const home = scratch(t);
  if (state) writeFileSync(quotaFile(home), JSON.stringify(state));
  const file = noStore ? null : writeStore(join(home, ".zcode", "v2"), signedIn);
  const api = bigmodel(endpoint);
  const clock = { at: NOW };
  const events = [];
  let keychainReads = 0;
  const credentials = createCredentialPool(
    { accountProvider: PLAN, family: "bigmodel", mode: "individual-coding-plan", credentialsFile: file, apiKey },
    {
      credential,
      env: {},
      home,
      onEvent: (type, data) => events.push({ type, ...data }),
      io: {
        readSealingKey: async () => {
          keychainReads += 1;
          return Buffer.isBuffer(keychain) ? { key: keychain, reason: null } : keychain;
        },
        request: api.request,
        location: createLocationCache(join(home, "plan-key-location.json")),
        now: () => clock.at,
        random: () => 0,
      },
    },
  );
  return { credentials, events, home, api, file, keychainReads: () => keychainReads, advance: (ms) => (clock.at += ms) };
}

test("by default a run spends the personal account, and nothing it records says what the token was", async (t) => {
  const { credentials, events, home, api, keychainReads } = pool(t);
  assert.deepEqual(await credentials.answer(REQUEST), WITH_TOKEN);
  assert.deepEqual(await credentials.answer({ ...REQUEST, sessionId: "sess_2" }), WITH_TOKEN);
  assert.deepEqual([keychainReads(), api.mints(), credentials.sourceOf("sess_2")], [1, 1, "login"], "the Keychain is asked once per run, and one token serves every request");
  assert.deepEqual(credentials.report(), {
    sources: ["login"],
    choice: "auto",
    missing: [],
    order: ["login", "api-key"],
    startedOn: "login",
    skipped: [],
    failures: [],
    switches: [],
    active: "login",
    out: [],
  });
  assert.deepEqual(warningsOf(credentials), [], "the default way needs no warning");
  assert.deepEqual(events, [{ type: "account", answered: true, providerId: PLAN, source: "login" }]);

  const recorded = JSON.stringify([credentials.report(), credentials.record, events]);
  const onDisk = filesUnder(home).join("");
  for (const secret of [PAT, LOGIN_TOKEN, API_KEY, KEY.toString("base64url")]) {
    assert.equal(recorded.includes(secret), false, `in no report and no event: ${secret}`);
    assert.equal(onDisk.includes(secret), false, `in no file: ${secret}`);
  }
  assert.deepEqual(Object.keys(readQuotaState(home)), [], "nothing is said to be out of quota");
});

test("a personal account that cannot be used is left for the API key, and the result says why", async (t) => {
  const { credentials, events } = pool(t, { keychain: { key: null, reason: "keychain-denied" } });
  assert.deepEqual(await credentials.answer(REQUEST), WITH_KEY);
  const report = credentials.report();
  assert.deepEqual(
    [report.sources, report.startedOn, report.failures, report.active],
    [["api-key"], "login", [{ source: "login", reason: "keychain-denied", next: "api-key" }], "api-key"],
  );
  assert.deepEqual(warningsOf(credentials), [
    "The personal account could not be used (macOS did not let zcode-bridge read the key that seals ZCode's credential store), so the run went on with the coding plan API key.",
  ]);
  assert.deepEqual(events, [
    { type: "account", source: "login", failed: true, reason: "keychain-denied", next: "api-key" },
    { type: "account", answered: true, providerId: PLAN, source: "api-key" },
  ]);
});

test("every way the personal account fails to be ready is said in words, and left for the rest of the run", async (t) => {
  const cases = [
    ["the Keychain has no key", { keychain: { key: null, reason: "keychain-not-found" } }, "the macOS Keychain has no key for ZCode's credential store"],
    ["nobody answered the Keychain question", { keychain: { key: null, reason: "keychain-timeout" } }, "the Keychain question was not answered in time"],
    ["the Keychain's entry is not a key", { keychain: { key: null, reason: "keychain-malformed" } }, "the Keychain's entry for ZCode's credential store is not a key"],
    ["another key", { keychain: OTHER_KEY }, "the key in the macOS Keychain is not the one that sealed ZCode's credential store"],
    ["nobody signed in", { signedIn: { "oauth:active_provider": "bigmodel" } }, "ZCode has no signed-in account for BigModel"],
    ["the login was revoked", { token: new PlanRequestError({ kind: "http", status: 401 }) }, "BigModel refused the login token (HTTP 401); sign in again in the ZCode desktop app"],
    ["no key in the account", { keys: { code: 200, data: [] } }, "the account has no key named zcode-api-key, which the desktop app creates when it signs in"],
    ["the plan is off", { token: { code: 200, data: { enable: false } } }, "the account's plan does not allow this"],
    ["BigModel is down", { token: new PlanRequestError({ kind: "network" }) }, "BigModel could not be reached"],
  ];
  for (const [name, options, words] of cases) {
    const { credentials, events, keychainReads } = pool(t, options);
    assert.deepEqual(await credentials.answer(REQUEST), WITH_KEY, name);
    assert.deepEqual(await credentials.answer({ ...REQUEST, sessionId: "sess_9" }), WITH_KEY, name);
    assert.deepEqual(warningsOf(credentials), [`The personal account could not be used (${words}), so the run went on with the coding plan API key.`], name);
    // Asked once however many requests follow: a Keychain question is not put before the user twice.
    assert.deepEqual([events.filter((event) => event.failed).length, keychainReads()], [1, 1], name);
  }
});

test("a Keychain question taken back is no failure of the run: nothing is switched, nothing reported", async (t) => {
  const home = scratch(t);
  const file = writeStore(join(home, ".zcode", "v2"));
  const controller = new AbortController();
  const events = [];
  const credentials = createCredentialPool(
    { accountProvider: PLAN, family: "bigmodel", mode: "individual-coding-plan", credentialsFile: file, apiKey: API_KEY },
    {
      env: {},
      home,
      onEvent: (type, data) => events.push({ type, ...data }),
      io: {
        // The Keychain while its dialog is up: it answers only once the question is taken back.
        readSealingKey: (path, { signal }) =>
          new Promise((settle, reject) => {
            signal.addEventListener("abort", () => reject(new PlanLoginError("keychain-cancelled")), { once: true });
          }),
        signal: controller.signal,
        now: () => NOW,
      },
    },
  );
  const answer = credentials.answer(REQUEST);
  controller.abort();
  const dropped = { headersApplied: false, errorMessage: "zcode-bridge stopped waiting for the Keychain: the run is over" };
  assert.deepEqual(await answer, dropped);
  assert.deepEqual(await credentials.answer({ ...REQUEST, sessionId: "sess_2" }), dropped, "and so is every request after it");
  assert.deepEqual(credentials.report(), {
    sources: [],
    choice: "auto",
    missing: [],
    order: ["login", "api-key"],
    startedOn: "login",
    skipped: [],
    failures: [],
    switches: [],
    active: "login",
    out: [],
  });
  assert.deepEqual(events, []);
  assert.equal(credentialReason("keychain-cancelled"), "the run ended before the Keychain answered");
});

test("a refusal for quota moves the run to the next credential once, and remembers until when", async (t) => {
  const { credentials, events, home } = pool(t);
  await credentials.answer(REQUEST);
  assert.deepEqual(credentials.exhausted({ source: "login", code: "1308", message: QUOTA_MESSAGE, agentType: null }), {
    from: "login",
    source: "login",
    code: "1308",
    until: RESET,
    at: NOW,
    to: "api-key",
  });
  assert.equal(credentials.exhausted({ source: "login", code: "1308", message: QUOTA_MESSAGE }), null, "the same refusal, when the turn ends, changes nothing");
  assert.equal(credentials.sourceOf("sess_1"), "login", "which credential made the request that was refused");
  assert.deepEqual(await credentials.answer({ ...REQUEST, sessionId: "sess_2" }), WITH_KEY);
  assert.equal(credentials.sourceOf("sess_2"), "api-key");

  // Both refused: nothing is left, and that is said once. The API key's reset time, 16:00 in Beijing.
  const backAt = Date.UTC(2026, 11, 10, 8, 0, 0);
  const again = { source: "api-key", code: "1308", message: "[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-10 16:00:00 重置。][x]" };
  assert.equal(credentials.exhausted(again), null);
  assert.equal(credentials.exhausted(again), null);
  assert.deepEqual(
    quotaEvents(events),
    [
      { phase: "switched", from: "login", source: "login", code: "1308", until: RESET, to: "api-key" },
      { phase: "exhausted", from: "api-key", source: "api-key", code: "1308", until: backAt, to: null },
    ],
  );
  const report = credentials.report();
  assert.deepEqual([report.sources, report.switches, report.active], [["login", "api-key"], [{ from: "login", source: "login", to: "api-key", code: "1308", until: RESET, used: true }], "api-key"]);
  assert.deepEqual(readQuotaState(home), {
    login: { exhaustedUntil: "2026-12-10T07:45:00.000Z", code: "1308", at: "2026-12-10T07:00:00.000Z" },
    "api-key": { exhaustedUntil: "2026-12-10T08:00:00.000Z", code: "1308", at: "2026-12-10T07:00:00.000Z" },
  });
  assert.deepEqual(warningsOf(credentials, { failed: true }), [
    `ZCode refused a model request with error 1308: the personal account's quota is exhausted until ${localClock(RESET)}. The run went on with the coding plan API key.`,
    `Every credential is out of quota: the personal account until ${localClock(RESET)}, the coding plan API key until ${localClock(backAt)}. A run started before then fails the same way.`,
  ]);
  assert.deepEqual(warningsOf(credentials), [warningsOf(credentials, { failed: true })[0]], "a run that did not fail on quota is told only what was switched");
});

test("a run inside the window starts on the other credential without failing first, and says so", async (t) => {
  const until = NOW + MINUTE;
  const { credentials, events, home } = pool(t, { state: { login: { exhaustedUntil: new Date(until).toISOString(), code: "1308", at: new Date(NOW - MINUTE).toISOString() } } });
  assert.deepEqual(quotaEvents(events), [{ phase: "skipped", source: "login", until, to: "api-key" }]);
  assert.deepEqual(await credentials.answer(REQUEST), WITH_KEY);
  const report = credentials.report();
  assert.deepEqual([report.sources, report.startedOn, report.skipped], [["api-key"], "api-key", [{ source: "login", until }]]);
  const didNotStart = `This run did not start on the personal account: an earlier run found its quota exhausted until ${localClock(until)}, so it used the coding plan API key instead.`;
  assert.deepEqual(warningsOf(credentials), [didNotStart]);

  // The API key runs out while the account's window is still closed: nothing is left. Its own
  // message names no time, so a quarter of an hour is assumed for it.
  assert.equal(credentials.exhausted({ source: "api-key", code: "1308", message: "no time in here" }), null);
  assert.deepEqual(
    quotaEvents(events).map((event) => [event.phase, event.source, event.to]),
    [["skipped", "login", "api-key"], ["exhausted", "api-key", null]],
  );
  assert.deepEqual(warningsOf(credentials, { failed: true }), [
    didNotStart,
    `Every credential is out of quota: the personal account until ${localClock(until)}, the coding plan API key until ${localClock(NOW + 15 * MINUTE)}. A run started before then fails the same way.`,
  ]);
  assert.deepEqual(Object.keys(readQuotaState(home)), ["login", "api-key"]);
});

test("…and goes back to the account when its window has reset by the time the other runs out", async (t) => {
  const until = NOW + MINUTE;
  const { credentials, advance, api } = pool(t, { state: { login: { exhaustedUntil: new Date(until).toISOString(), code: "1308", at: "x" } } });
  await credentials.answer(REQUEST);
  advance(MINUTE);
  assert.deepEqual(credentials.exhausted({ source: "api-key", code: "1308", message: "no time in here" }), {
    from: "api-key",
    source: "api-key",
    code: "1308",
    until: until + 15 * MINUTE,
    at: until,
    to: "login",
  });
  assert.deepEqual(await credentials.answer({ ...REQUEST, sessionId: "sess_2" }), WITH_TOKEN);
  assert.deepEqual([credentials.report().sources, credentials.report().active, api.methods()], [["api-key", "login"], "login", "GET,GET,POST"]);
});

test("--credential asks for one source: then a quota failure is the end of the run, and it says so", async (t) => {
  const loginOnly = pool(t, { credential: "login" });
  assert.deepEqual(await loginOnly.credentials.answer(REQUEST), WITH_TOKEN);
  assert.equal(loginOnly.credentials.exhausted({ source: "login", code: "1308", message: QUOTA_MESSAGE }), null, "the API key is there, but it was not asked for");
  assert.deepEqual(
    quotaEvents(loginOnly.events).map((event) => [event.phase, event.source, event.to]),
    [["exhausted", "login", null]],
  );
  assert.deepEqual(warningsOf(loginOnly.credentials, { failed: true }), [
    `The personal account's quota is exhausted until ${localClock(RESET)}, and this run was asked for no other credential (--credential login).`,
  ]);

  const keyOnly = pool(t, { credential: "api-key", keychain: { key: null, reason: "keychain-denied" } });
  assert.deepEqual(await keyOnly.credentials.answer(REQUEST), WITH_KEY);
  assert.deepEqual(
    [keyOnly.keychainReads(), keyOnly.api.calls.length, warningsOf(keyOnly.credentials)],
    [0, 0, []],
    "--credential api-key comes near neither the Keychain nor BigModel's login API",
  );
});

test("with one credential missing the other is used; asked for one that is missing, the run is told it has none", async (t) => {
  const onlyKey = pool(t, { noStore: true });
  assert.deepEqual(await onlyKey.credentials.answer(REQUEST), WITH_KEY);
  assert.deepEqual(
    [onlyKey.credentials.report().order, onlyKey.credentials.report().missing, warningsOf(onlyKey.credentials)],
    [["api-key"], ["login"], []],
    "nothing to warn about: the run went the only way it could",
  );
  const onlyLogin = pool(t, { apiKey: null });
  assert.deepEqual([await onlyLogin.credentials.answer(REQUEST), warningsOf(onlyLogin.credentials)], [WITH_TOKEN, []]);

  const noAnswer = { headersApplied: false, errorMessage: `zcode-bridge has no credential for ${PLAN} (no_credential_source)` };
  const noKey = pool(t, { credential: "api-key", apiKey: null });
  assert.deepEqual(await noKey.credentials.answer(REQUEST), noAnswer);
  assert.deepEqual(warningsOf(noKey.credentials), [
    "zcode-bridge had no credential for this run: --credential api-key was asked for, and this machine has no coding plan API key in ZCode's config. " +
      "Every model request on the account's models fails for it.",
  ]);
  assert.deepEqual(noKey.events, [{ type: "account", answered: false, providerId: PLAN, mode: "individual-coding-plan", reason: "no_credential_source" }]);

  const noLogin = pool(t, { credential: "login", noStore: true });
  assert.deepEqual(await noLogin.credentials.answer(REQUEST), noAnswer);
  assert.deepEqual(warningsOf(noLogin.credentials), [
    "zcode-bridge had no credential for this run: --credential login was asked for, and this machine has no ZCode login. " +
      "Every model request on the account's models fails for it.",
  ]);
});

test("and when nothing can take over from a credential that failed, the warning says that too", async (t) => {
  const stuck = pool(t, { credential: "login", keychain: { key: null, reason: "keychain-timeout" } });
  const noAnswer = { headersApplied: false, errorMessage: `zcode-bridge has no credential for ${PLAN} (login: keychain-timeout)` };
  assert.deepEqual(await stuck.credentials.answer(REQUEST), noAnswer);
  assert.deepEqual(await stuck.credentials.answer({ ...REQUEST, sessionId: "sess_3" }), noAnswer, "the next request is told the same");
  assert.deepEqual(warningsOf(stuck.credentials), ["The personal account could not be used (the Keychain question was not answered in time), and no other credential was left for the run."]);
  assert.deepEqual(stuck.events.filter((event) => event.failed), [{ type: "account", source: "login", failed: true, reason: "keychain-timeout", next: null }]);
  assert.equal(stuck.keychainReads(), 1);
});

test("a request for another plan or provider is refused as before, whoever is signed in", async (t) => {
  const { credentials, api, keychainReads } = pool(t);
  for (const params of [
    { ...REQUEST, accountAccess: { ...REQUEST.accountAccess, mode: "team-coding-plan" } },
    { ...REQUEST, providerId: "account:bigmodel-team-coding-plan" },
    { ...REQUEST, accountAccess: undefined },
  ]) {
    assert.deepEqual(await credentials.answer(params), {
      headersApplied: false,
      errorMessage: `zcode-bridge has no credential for ${params.providerId} (${params.accountAccess?.mode ?? "no account access"})`,
    });
  }
  assert.deepEqual([api.calls.length, keychainReads(), credentials.record.refused], [0, 0, 3]);
  assert.deepEqual(credentials.report().sources, []);
});

test("why a credential could not be used is put into words, whatever the code", () => {
  assert.deepEqual(
    [
      credentialReason("project_token_http_500"),
      credentialReason("project_token_http_403"),
      credentialReason("project_token_timeout"),
      credentialReason("no_credential_source"),
      credentialReason("something-new-in-this-zcode"),
      credentialReason(undefined),
    ],
    [
      "BigModel answered with HTTP 500",
      "BigModel refused the login token (HTTP 403); sign in again in the ZCode desktop app",
      "BigModel did not answer in time",
      "no credential is configured",
      "it could not be made ready",
      "it could not be made ready",
    ],
  );
});

test("what a task needs for account models: a coding plan API key, or ZCode's login store, or either", (t) => {
  const home = scratch(t);
  const builtin = join(home, "zcode-builtin.json");
  const personal = join(home, "provider_config.json");
  const store = join(home, ".zcode", "v2", "credentials.json");
  const rules = (apiKey) =>
    JSON.stringify({
      config: { providerConfigRules: { providerRules: [{ providerId: "bigmodel-api", config: { access: { type: "zhipu-coding-plan-api-key", apiKey } } }] } },
    });
  const load = (env = {}) => {
    const account = loadAccountModels({ personal, builtin, home, env });
    return account && [account.apiKey, account.credentialsFile];
  };
  assert.equal(load(), null, "no built-in provider config: nothing to base the account state on");
  writeFileSync(builtin, "{}\n");
  assert.equal(load(), null, "neither a key nor a store");

  writeFileSync(personal, rules(API_KEY));
  assert.deepEqual(load(), [API_KEY, null], "a key and no store");
  mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
  writeFileSync(store, "{}");
  assert.deepEqual(load(), [API_KEY, store], "both");
  // The store follows ZCode's data directory, when that is not the home directory.
  const elsewhere = scratch(t);
  const elsewhereStore = writeStore(join(elsewhere, ".zcode", "v2"), SIGNED_IN);
  assert.deepEqual(load({ ZCODE_DATA_BASE_DIR: ` ${elsewhere} ` }), [API_KEY, elsewhereStore]);
  writeFileSync(personal, rules("  "));
  assert.deepEqual(load(), [null, store], "a store and no key: whether there is a login in it is for the Keychain to say");
  rmSync(store);
  assert.equal(load(), null, "neither, again");
});
