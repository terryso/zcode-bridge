// Passes the user's MCP server configuration into `session/create`, and deals with ZCode's
// trust gate for workspace-declared servers.
//
// How the agent picks the servers of a session (apps/zcode-cli/.../app/dynamic-mcp-config.ts,
// `resolveEffectiveMcpConfiguration`):
//   • host passes a non-empty `mcpServers` list → that list *replaces* every server on disk;
//   • host passes nothing, or an empty list → the agent reads its config files itself
//     (~/.zcode/cli/config.json, ~/.agents/mcp.json, and the workspace's own config).
// The desktop host always resolves the list and passes it; so does the bridge, which is what
// makes --no-user-mcp / --no-workspace-mcp / --mcp-config mean something.
//
// Servers declared by the workspace (<cwd>/.zcode/config.json, .agents/mcp.json) can run any
// command, so ZCode connects them only after the user has trusted that exact declaration
// (workspace-mcp-trust/index.ts). Untrusted ones are blocked by the agent before anything is
// started. Trust is recorded in the user's own store (~/.zcode/security/workspace-mcp-trust-v1.json)
// and shared with the desktop app.

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isFile } from "./env.js";
import { workspaceRef } from "./session.js";

const REMOTE_TYPES = new Set(["http", "sse"]);
const OAUTH_KEYS = {
  client_credentials: ["type", "clientId", "clientSecret", "clientName", "scope"],
  authorization_code: ["type", "clientId", "clientSecret", "clientName", "redirectPath", "scope"],
};

function readJsonFile(file) {
  if (!isFile(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function entries(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return [];
  return Object.entries(record)
    .filter(([, value]) => typeof value === "string")
    .map(([name, value]) => ({ name, value }));
}

function normalizeOauth(oauth) {
  if (!oauth || typeof oauth !== "object" || !OAUTH_KEYS[oauth.type]) return undefined;
  const allowed = OAUTH_KEYS[oauth.type];
  const result = {};
  for (const key of allowed) {
    if (oauth[key] === undefined) continue;
    if (typeof oauth[key] !== "string") return undefined;
    result[key] = oauth[key];
  }
  return result.type === "client_credentials" && result.clientId && result.clientSecret
    ? result
    : result.type === "authorization_code"
      ? result
      : undefined;
}

/**
 * Converts one stored server config into an app-server `mcpServers` entry.
 * The wire schema is strict, so unknown or ill-typed fields are dropped rather than forwarded.
 * What is kept matches ZCode's own config loading (`normalizeMcpServerConfigInput`): a trusted
 * workspace server is only connected if what gets started matches the declaration it was trusted
 * for, so the bridge must not hand over something subtly different from what ZCode would run.
 * Returns `{ ok: true, server }` or `{ ok: false, reason }`.
 */
export function toProtocolMcpServer(name, config, scope, baseDir) {
  const skip = (reason) => ({ ok: false, reason });
  if (!config || typeof config !== "object" || Array.isArray(config)) return skip("config is not an object");
  // `enable: false` is the legacy spelling of `enabled: false`; ZCode treats it as off.
  if (config.enabled === false || config.enable === false) return skip("disabled");

  let type = String(config.type ?? (config.url ? "http" : config.command ? "stdio" : "")).toLowerCase();
  // "streamableHttp" is a common spelling elsewhere; "remote" is how imported configs mark HTTP.
  if (type === "streamablehttp" || type === "remote") type = "http";

  const optional = {};
  if (config.isolation === "session" || config.isolation === "workspace") optional.isolation = config.isolation;
  if (["legacy", "auto", "2026-07-28"].includes(config.protocolVersion)) optional.protocolVersion = config.protocolVersion;
  if (typeof config.alwaysLoad === "boolean") optional.alwaysLoad = config.alwaysLoad;
  if (Number.isInteger(config.timeoutMs) && config.timeoutMs > 0) optional.timeoutMs = config.timeoutMs;

  if (type === "stdio") {
    if (typeof config.command !== "string" || !config.command) return skip("stdio server without command");
    const cwd = config.cwd ? (isAbsolute(config.cwd) ? config.cwd : resolve(baseDir, config.cwd)) : undefined;
    return {
      ok: true,
      server: {
        name,
        scope,
        command: config.command,
        args: Array.isArray(config.args) ? config.args.map(String) : [],
        env: entries(config.env ?? config.environment),
        ...(cwd ? { cwd } : {}),
        ...optional,
      },
    };
  }
  if (REMOTE_TYPES.has(type)) {
    if (typeof config.url !== "string" || !config.url) return skip("remote server without url");
    const oauth = config.oauth ? normalizeOauth(config.oauth) : undefined;
    if (config.oauth && !oauth) return skip("oauth config has an unsupported shape");
    return {
      ok: true,
      server: {
        name,
        scope,
        type,
        url: config.url,
        headers: entries(config.headers ?? config.http_headers),
        ...(oauth ? { oauth } : {}),
        ...optional,
      },
    };
  }
  return skip(`unsupported type "${type}"`);
}

/** `<dir>/.zcode/config.json` or `<dir>/zcode.json`, else the `.agents/mcp.json` fallback. */
function workspaceConfigFiles(cwd) {
  const zcode = [join(cwd, ".zcode", "config.json"), join(cwd, "zcode.json")];
  const primary = zcode.find(isFile);
  if (primary) return [primary];
  const fallback = join(cwd, ".agents", "mcp.json");
  return isFile(fallback) ? [fallback] : [];
}

/** Reads a workspace MCP config, falling back to `.agents/mcp.json` when it has no servers. */
function readWorkspaceConfig(cwd) {
  for (const file of workspaceConfigFiles(cwd)) {
    const record = serversOf(readJsonFile(file));
    if (Object.keys(record).length > 0) return record;
  }
  return {};
}

function serversOf(config) {
  if (!config || typeof config !== "object") return {};
  if (config.mcp?.servers && typeof config.mcp.servers === "object") return config.mcp.servers;
  if (config.mcpServers && typeof config.mcpServers === "object") return config.mcpServers;
  return {};
}

/**
 * Collects the MCP servers a new session should get.
 *   user scope      ~/<dataBase>/.zcode/cli/config.json  (fallback ~/.agents/mcp.json)
 *   workspace scope <cwd>/.zcode/config.json | zcode.json (fallback <cwd>/.agents/mcp.json)
 *   extra           a file passed with --mcp-config
 * Skipped servers are reported in `notes`, never silently dropped.
 */
export function loadMcpServers({ home, cwd, extraConfig, includeUser = true, includeWorkspace = true }) {
  const servers = [];
  const notes = [];
  const taken = new Set();

  const addScope = (scope, record, baseDir) => {
    for (const [name, config] of Object.entries(record)) {
      if (!name.trim()) continue;
      const result = toProtocolMcpServer(name, config, scope, baseDir);
      if (!result.ok) {
        if (result.reason !== "disabled") notes.push(`${scope} MCP server "${name}" skipped: ${result.reason}`);
        continue;
      }
      if (taken.has(name)) {
        notes.push(`${scope} MCP server "${name}" skipped: a server with this name is already configured`);
        continue;
      }
      taken.add(name);
      servers.push(result.server);
    }
  };

  if (includeUser) {
    // `.zcode/cli/config.json` first; `~/.agents/mcp.json` only when that scope has no servers.
    const userConfig = join(home, ".zcode", "cli", "config.json");
    const record = serversOf(readJsonFile(userConfig));
    if (Object.keys(record).length > 0) addScope("user", record, home);
    else addScope("user", serversOf(readJsonFile(join(home, ".agents", "mcp.json"))), home);
  }
  if (extraConfig) {
    const config = readJsonFile(extraConfig);
    if (!config) notes.push(`--mcp-config ${extraConfig}: not readable as JSON`);
    else addScope("user", serversOf(config), dirname(extraConfig));
  }
  if (includeWorkspace && cwd) {
    addScope("workspace", readWorkspaceConfig(cwd), cwd);
  }
  // An exclusion that leaves nothing to pass still has to reach the agent. An absent or empty
  // list means "not provided" to ZCode, which then reads the config files itself — exactly
  // what --no-user-mcp / --no-workspace-mcp asked to prevent. The placeholder keeps the list
  // non-empty and can never run: a workspace-scoped server that no config file declares is
  // stopped by ZCode's workspace trust gate before anything is started.
  if (servers.length === 0 && (includeUser === false || includeWorkspace === false)) {
    servers.push(EMPTY_LIST_PLACEHOLDER);
  }
  return { servers, notes };
}

/** Sentinel for "explicitly no servers" (see loadMcpServers). Never reported, never started. */
export const EMPTY_LIST_PLACEHOLDER = Object.freeze({
  name: "zcode-bridge-mcp-disabled",
  scope: "workspace",
  command: "true",
  args: [],
  env: [],
});

const isPlaceholder = (server) => server?.name === EMPTY_LIST_PLACEHOLDER.name;

/** Servers the bridge would hand to a session, without the internal placeholder. */
export const realServers = (servers = []) => servers.filter((server) => !isPlaceholder(server));

/**
 * Asks the agent what it thinks of the servers a session in `cwd` would get.
 * Read-only — `mode: "status"` never connects anything. What it is good for is `untrusted`
 * and `disabled`; every other server reads "disconnected" unless a session in this agent
 * process already uses it. Without `servers` the agent reports what it would read from its
 * own config files, which can be more than the bridge knows how to parse.
 */
export async function inspectMcpServers(client, { cwd, servers } = {}) {
  const result = await client.request(
    "mcp/list",
    { workspace: workspaceRef(cwd), mode: "status", ...(servers?.length ? { mcpServers: servers } : {}) },
    { timeoutMs: 120_000 },
  );
  const scopes = new Map(realServers(servers).map((server) => [server.name, server.scope]));
  return Object.entries(result?.statuses ?? {})
    .filter(([name]) => !isPlaceholder({ name }))
    .map(([name, status]) => {
      const review = status.workspaceTrust;
      return {
        name,
        scope: scopes.get(name) ?? (name.startsWith("plugin:") ? "plugin" : review ? "workspace" : "user"),
        status: status.status ?? "disconnected",
        toolCount: status.toolCount ?? 0,
        enabled: review ? review.configuredEnabled !== false : status.status !== "disabled",
        // null: not a workspace declaration, so trust does not apply
        trusted: review ? review.trusted === true : null,
        failureKind: status.failureKind ?? null,
        error: status.error ?? null,
        ...(review
          ? {
              declarationDigest: review.declarationDigest,
              sourcePaths: review.sourcePaths,
              display: review.display,
            }
          : {}),
      };
    });
}

/** Records (`trusted: true`) or withdraws the user's trust for one workspace-declared server. */
export async function setWorkspaceMcpTrust(client, { cwd, name, declarationDigest, trusted }) {
  return client.request(
    "workspace/mcp/trust",
    { workspace: workspaceRef(cwd), serverName: name, declarationDigest, trusted },
    { timeoutMs: 30_000 },
  );
}
