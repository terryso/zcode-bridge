// A signed-in personal account for tests: ZCode's credential store as the desktop app writes it,
// and BigModel's answers to the token protocol. Nothing here is real; every value is a test's own.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The text of every file under `dir`. */
export const filesUnder = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [readFileSync(join(dir, entry.name), "utf8")],
  );
/** `2026-12-10 15:45` in this machine's zone, as the bridge prints a time. */
export const localClock = (at) => {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/**
 * Seals a value the way ZCode's cipher does (packages/shared/src/credential-security/
 * systemCredentialCipher.ts, `encrypt`): `enc:v2:os:<fingerprint>:<iv>.<tag>.<ciphertext>`.
 * The fingerprint is the first 24 hex characters of the key's SHA-256, and says which key sealed
 * the value; the rest is AES-256-GCM under a 12-byte IV, the three parts in base64url. Every
 * value of a real store had this shape (measured 2026-12-10: IV 16, tag 22 characters).
 */
export function seal(value, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `enc:v2:os:${fingerprint}:${[iv, cipher.getAuthTag(), bytes].map((part) => part.toString("base64url")).join(".")}`;
}

/** The key that seals the test stores. */
export const STORE_KEY = Buffer.from("k".repeat(32));
/** Another key, to stand for the Keychain's answer when it is not the store's. */
export const OTHER_KEY = Buffer.from("o".repeat(32));
export const LOGIN_TOKEN = "login-token-of-the-personal-account-000";
export const PAT = "short-lived-project-access-token-000";
export const API_KEY = "sk-test-coding-plan-key-000";

/** A personal account that signed in with BigModel, as the desktop app stores it. */
export const SIGNED_IN = {
  "oauth:active_provider": "bigmodel",
  "oauth:bigmodel:access_token": LOGIN_TOKEN,
  "oauth:bigmodel:user_info": JSON.stringify({ id: "user-1", username: "a", displayName: "A" }),
};

/** Writes the store into `dir` — ZCode's `.zcode/v2` — and returns its path. */
export function writeStore(dir, values = SIGNED_IN, key = STORE_KEY) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, seal(value, key)]))));
  return file;
}

/** Every secret a test with a signed-in account deals with; none may reach a record or a file. */
export const SECRETS = [PAT, LOGIN_TOKEN, API_KEY, STORE_KEY.toString("base64url")];

/**
 * BigModel's management API for the account above: an organization with a default project and
 * the key the desktop app created, and a token for every request that asks for one.
 */
export function tokenEndpoint({ accessToken = PAT } = {}) {
  let mints = 0;
  const request = async (url) => {
    if (url.endsWith("/api/biz/customer/getCustomerInfo")) {
      return { code: 200, data: { organizations: [{ organizationId: "org-1", organizationName: "默认机构", projects: [{ projectId: "proj-1", projectName: "默认项目" }] }] } };
    }
    if (url.endsWith("/api_keys")) return { code: 200, data: [{ name: "zcode-api-key", apiKey: "id-1" }] };
    if (url.endsWith("/access_tokens")) {
      mints += 1;
      return { code: 200, data: { accessToken, tokenType: "Bearer", expiresIn: 3600, expiresAt: Date.now() + 3_600_000 } };
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { request, mints: () => mints };
}
