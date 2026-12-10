import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  BRIDGE_ENV,
  buildAgentEnv,
  compareVersions,
  endpointKey,
  inspectEnvironment,
  preinstalledToolsEnv,
  providerCachePlatform,
  readAppVersion,
  resolveAgentCommand,
  resolveEndpointOrigin,
  resolveProviderConfig,
  resolveZCodeApp,
} from "../../src/env.js";
import { environmentProblems } from "../../src/bridge.js";
import { EMPTY_LIST_PLACEHOLDER, loadMcpServers, realServers, toProtocolMcpServer } from "../../src/mcp.js";
import { readDesktopSettings, replyLanguage, runtimePreferences } from "../../src/settings.js";

/** A throwaway "~" and "ZCode.app" with the on-disk layout the real ones have. */
function fakeLayout(t) {
  const root = mkdtempSync(join(tmpdir(), "zcode-bridge-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const app = join(root, "ZCode.app");
  const write = (file, content = "{}\n") => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const executable = (file) => {
    write(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);
  };
  write(join(home, ".zcode", "v2", "provider_config.json"));
  write(
    join(home, ".zcode", "v2", "setting.json"),
    JSON.stringify({ memoryEnabled: true, toolSearchMode: "auto", replyLanguage: "  简体中文 " }),
  );
  const provider = (version, key) =>
    write(join(home, ".zcode", "v2", "runtime", "provider", providerCachePlatform(), version, key, "zcode-builtin.json"));
  write(
    join(app, "Contents", "Info.plist"),
    "<plist><dict><key>CFBundleShortVersionString</key>\n    <string>4.2.0</string></dict></plist>",
  );
  write(join(app, "Contents", "Resources", "glm", "zcode.cjs"), "// cli\n");
  executable(join(app, "Contents", "Frameworks", "ZCode Helper.app", "Contents", "MacOS", "ZCode Helper"));
  executable(join(app, "Contents", "Resources", "tools", "ripgrep", "rg"));
  executable(join(home, ".zcode", "preinstalled-tools", "production", "bin", "pandoc"));
  const env = { HOME: home, PATH: "/usr/bin:/bin", [BRIDGE_ENV.app]: app };
  return { root, home, app, provider, write, executable, env };
}

test("endpointKey reproduces ZCode's own directory hash", () => {
  assert.equal(endpointKey("https://zcode.z.ai"), "endpoint-78d7c3bef4024722642626fe3669a799");
  assert.equal(endpointKey("https://zcode.z.ai/"), "endpoint-78d7c3bef4024722642626fe3669a799", "origin only");
});

test("resolveEndpointOrigin defaults to production and honors overrides", () => {
  assert.equal(resolveEndpointOrigin({}), "https://zcode.z.ai");
  assert.equal(resolveEndpointOrigin({ ZCODE_BASE_URL: "https://example.test/api/" }), "https://example.test");
  assert.equal(resolveEndpointOrigin({ ZCODE_ENDPOINT_ORIGIN: "https://a.test", ZCODE_BASE_URL: "https://b.test" }), "https://b.test");
});

test("compareVersions orders app versions numerically", () => {
  const sorted = ["3.19.1", "4.2.0", "4.1.2", "0.0.0-dev", "3.9.9"].sort(compareVersions);
  assert.deepEqual(sorted, ["0.0.0-dev", "3.9.9", "3.19.1", "4.1.2", "4.2.0"]);
  assert.equal(compareVersions("4.2.0", "4.2.0"), 0);
});

test("the app, its version and the agent command line are discovered from the bundle", (t) => {
  const layout = fakeLayout(t);
  assert.equal(resolveZCodeApp(layout.env, layout.home), layout.app);
  assert.equal(readAppVersion(layout.app), "4.2.0");
  const agent = resolveAgentCommand(layout.env, layout.home);
  assert.equal(agent.source, "app-bundle");
  assert.equal(agent.electron, true);
  assert.equal(agent.command, join(layout.app, "Contents", "Frameworks", "ZCode Helper.app", "Contents", "MacOS", "ZCode Helper"));
  assert.deepEqual(agent.args, [join(layout.app, "Contents", "Resources", "glm", "zcode.cjs"), "app-server", "--stdio"]);
  // An explicit ZCODE_APP replaces the default locations.
  assert.equal(resolveZCodeApp({ ...layout.env, [BRIDGE_ENV.app]: "/nowhere/ZCode.app" }, layout.home), null);
});

test("without the Electron helper the bundled zcode.cjs runs under the current node", (t) => {
  const layout = fakeLayout(t);
  rmSync(join(layout.app, "Contents", "Frameworks"), { recursive: true });
  const agent = resolveAgentCommand(layout.env, layout.home);
  assert.equal(agent.source, "app-bundle");
  assert.equal(agent.electron, Boolean(process.versions.electron));
  assert.equal(agent.command, process.execPath);
  assert.deepEqual(agent.args, [join(layout.app, "Contents", "Resources", "glm", "zcode.cjs"), "app-server", "--stdio"]);
  layout.executable(join(layout.root, "bin", "zcode"));
  const noApp = { ...layout.env, [BRIDGE_ENV.app]: "/nowhere/ZCode.app", PATH: join(layout.root, "bin") };
  const fromPath = resolveAgentCommand(noApp, layout.home);
  assert.equal(fromPath.source, "path");
  assert.deepEqual(fromPath.args, ["app-server", "--stdio"]);
  const explicit = resolveAgentCommand({ ...noApp, [BRIDGE_ENV.cliEntry]: join(layout.app, "Contents", "Resources", "glm", "zcode.cjs") }, layout.home);
  assert.equal(explicit.source, BRIDGE_ENV.cliEntry);
  assert.equal(explicit.command, process.execPath);
  // An explicit entry also wins over an app bundle that would otherwise be discovered.
  const entry = join(layout.app, "Contents", "Resources", "glm", "zcode.cjs");
  assert.equal(resolveAgentCommand({ ...layout.env, [BRIDGE_ENV.cliEntry]: entry }, layout.home).source, BRIDGE_ENV.cliEntry);
  // …but a path that does not exist is ignored rather than trusted.
  assert.equal(resolveAgentCommand({ ...layout.env, [BRIDGE_ENV.cliEntry]: join(layout.root, "missing.cjs") }, layout.home).source, "app-bundle");
});

test("the built-in provider config is found by scanning versions, newest first", (t) => {
  const layout = fakeLayout(t);
  const key = endpointKey("https://zcode.z.ai");
  layout.provider("3.14.3", key);
  layout.provider("4.1.2", key);
  layout.provider("4.2.0", "endpoint-00000000000000000000000000000000");
  layout.provider("4.2.0", key);

  const scanned = resolveProviderConfig({ env: {}, home: layout.home, appVersion: "4.2.0" });
  assert.equal(scanned.source, "scan");
  assert.ok(scanned.builtin.endsWith(join("4.2.0", key, "zcode-builtin.json")), scanned.builtin);
  assert.equal(scanned.personal, join(layout.home, ".zcode", "v2", "provider_config.json"));
  assert.equal(scanned.personalExists, true);

  // The installed app's version wins over a newer leftover directory.
  layout.provider("9.9.9", key);
  const preferred = resolveProviderConfig({ env: {}, home: layout.home, appVersion: "4.2.0" });
  assert.ok(preferred.builtin.includes("/4.2.0/"), preferred.builtin);

  // When no version has the endpoint's directory, another endpoint inside the newest
  // version is used as a last resort.
  rmSync(join(layout.home, ".zcode", "v2", "runtime", "provider"), { recursive: true });
  layout.provider("4.1.2", "endpoint-22222222222222222222222222222222");
  layout.provider("4.2.0", "endpoint-11111111111111111111111111111111");
  const fallback = resolveProviderConfig({ env: {}, home: layout.home, appVersion: "4.2.0" });
  assert.ok(fallback.builtin.includes("/4.2.0/endpoint-"), fallback.builtin);

  // An explicit path is trusted when the file exists; a stale one falls back to the scan.
  layout.write(join(layout.root, "custom", "zcode-builtin.json"));
  const explicit = resolveProviderConfig({ env: { [BRIDGE_ENV.providerBuiltin]: join(layout.root, "custom", "zcode-builtin.json") }, home: layout.home });
  assert.equal(explicit.source, "env");
  assert.equal(explicit.builtin, join(layout.root, "custom", "zcode-builtin.json"));
  assert.equal(resolveProviderConfig({ env: { [BRIDGE_ENV.providerBuiltin]: "/stale/zcode-builtin.json" }, home: layout.home }).source, "scan");

  // Nothing on disk at all → null, with the personal path still resolved.
  const emptyHome = join(layout.root, "no-zcode-data");
  mkdirSync(emptyHome);
  const none = resolveProviderConfig({ env: {}, home: emptyHome, appVersion: "4.2.0" });
  assert.equal(none.builtin, null);
  assert.equal(none.personalExists, false);
});

test("the agent env drops session bindings, adds provider paths and ZCode's own tooling", (t) => {
  const layout = fakeLayout(t);
  const agent = resolveAgentCommand(layout.env, layout.home);
  const env = buildAgentEnv(
    {
      HOME: layout.home,
      PATH: "/usr/bin:/bin",
      LANG: "zh_CN.UTF-8",
      ZCODE_SESSION_ID: "sess_parent",
      ZCODE_OFFICIAL_ENDPOINT: "/tmp/endpoint.sock",
      ZCODE_OFFICIAL_ENDPOINT_TOKEN: "secret",
      ZCODE_CUA_BROKER_SOCKET: "/tmp/cua.sock",
      ZCODE_PROJECT_DIR: "/elsewhere",
      ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED: "1",
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "/stale/zcode-builtin.json",
      NODE_ENV: "development",
      NODE_OPTIONS: "--inspect",
      ZCODE_HTTP_PROXY: "http://127.0.0.1:7890",
    },
    {
      agent,
      provider: { builtin: "/fresh/zcode-builtin.json", personal: "/fresh/provider_config.json" },
      dataBase: layout.home,
    },
  );
  for (const dropped of [
    "ZCODE_SESSION_ID",
    "ZCODE_OFFICIAL_ENDPOINT",
    "ZCODE_OFFICIAL_ENDPOINT_TOKEN",
    "ZCODE_CUA_BROKER_SOCKET",
    "ZCODE_PROJECT_DIR",
    "ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED",
    "NODE_ENV",
    "NODE_OPTIONS",
  ]) {
    assert.equal(dropped in env, false, `${dropped} must not reach the agent`);
  }
  assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, "/fresh/zcode-builtin.json");
  assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "/fresh/provider_config.json");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.LANG, "zh_CN.UTF-8");
  assert.equal(env.ZCODE_HTTP_PROXY, "http://127.0.0.1:7890", "caller variables are kept");
  const bin = join(layout.home, ".zcode", "preinstalled-tools", "production", "bin");
  assert.equal(env.PATH, `${bin}${delimiter}/usr/bin:/bin`);
  assert.equal(env.ZCODE_PREINSTALLED_TOOLS_AVAILABLE, "1");
  assert.equal(env.ZCODE_RG_BINARY, join(layout.app, "Contents", "Resources", "tools", "ripgrep", "rg"));
  assert.equal("ZCODE_BFS_BINARY" in env, false, "only binaries that exist are advertised");

  const plain = buildAgentEnv({ PATH: "/usr/bin:/bin" }, { agent: { electron: false, app: null }, provider: {}, dataBase: join(layout.root, "empty") });
  assert.equal("ELECTRON_RUN_AS_NODE" in plain, false);
  assert.equal("ZCODE_PREINSTALLED_TOOLS_AVAILABLE" in plain, false);
  assert.deepEqual(preinstalledToolsEnv({}, join(layout.root, "empty")), {});
});

test("environmentProblems explains what is missing and how to fix it", (t) => {
  const layout = fakeLayout(t);
  const emptyHome = join(layout.root, "empty-home");
  mkdirSync(emptyHome);
  const missingProvider = inspectEnvironment({ env: layout.env, home: emptyHome });
  assert.equal(missingProvider.provider.builtin, null);
  const problems = environmentProblems(missingProvider);
  assert.equal(problems.length, 1);
  assert.match(problems[0].message, /Built-in provider config not found/);
  assert.match(problems[0].fix, /Start the ZCode desktop app/);

  const missingAgent = inspectEnvironment({ env: { [BRIDGE_ENV.app]: "/nowhere.app", PATH: "/usr/bin:/bin" }, home: emptyHome });
  assert.equal(missingAgent.agent, null);
  assert.match(environmentProblems(missingAgent)[0].message, /ZCode was not found/);

  // A `zcode` executable on PATH carries its own provider config, so none is required.
  layout.executable(join(layout.root, "bin", "zcode"));
  const onPath = inspectEnvironment({ env: { [BRIDGE_ENV.app]: "/nowhere.app", PATH: join(layout.root, "bin") }, home: emptyHome });
  assert.equal(onPath.agent.source, "path");
  assert.deepEqual(environmentProblems(onPath), []);
});

test("stored MCP server configs are converted to the strict wire schema", () => {
  const ok = (config, baseDir = "/repo") => toProtocolMcpServer("srv", config, "workspace", baseDir);
  assert.deepEqual(ok({ type: "stdio", command: "npx", args: ["-y", "server"], env: { A: "1" }, enabled: true }).server, {
    name: "srv",
    scope: "workspace",
    command: "npx",
    args: ["-y", "server"],
    env: [{ name: "A", value: "1" }],
  });
  assert.equal(ok({ command: "node", cwd: "tools/mcp" }).server.cwd, "/repo/tools/mcp");
  assert.equal(ok({ command: "node", cwd: "/abs" }).server.cwd, "/abs");
  assert.equal(ok({ command: "node", timeoutMs: 5000, alwaysLoad: true, isolation: "session", protocolVersion: "auto", bogus: 1 }).server.bogus, undefined);
  assert.deepEqual(
    ok({ type: "http", url: "https://mcp.test/x", headers: { Authorization: "Bearer t" }, oauth: { type: "client_credentials", clientId: "a", clientSecret: "b" } }).server,
    { name: "srv", scope: "workspace", type: "http", url: "https://mcp.test/x", headers: [{ name: "Authorization", value: "Bearer t" }], oauth: { type: "client_credentials", clientId: "a", clientSecret: "b" } },
  );
  assert.equal(ok({ type: "streamableHttp", url: "https://mcp.test/x" }).server.type, "http");
  // Mirrors ZCode's own config loading: legacy spellings mean the same thing.
  assert.equal(ok({ type: "remote", url: "https://mcp.test/x" }).server.type, "http");
  assert.deepEqual(ok({ command: "x", enable: false }), { ok: false, reason: "disabled" });
  assert.equal(ok({ command: "x", enable: true }).ok, true);
  assert.equal(ok({ command: "x", environment: { A: "1" } }).server.env[0].value, "1");

  assert.deepEqual(ok({ enabled: false }), { ok: false, reason: "disabled" });
  assert.deepEqual(ok({ type: "stdio", args: [] }), { ok: false, reason: "stdio server without command" });
  assert.deepEqual(ok({ type: "http" }), { ok: false, reason: "remote server without url" });
  assert.deepEqual(ok({ type: "sse", url: "u", oauth: { type: "weird" } }), { ok: false, reason: "oauth config has an unsupported shape" });
  assert.deepEqual(ok({ type: "ftp" }), { ok: false, reason: 'unsupported type "ftp"' });
  assert.deepEqual(ok(null), { ok: false, reason: "config is not an object" });
});

test("loadMcpServers reads user, extra and workspace scopes and reports what it skipped", (t) => {
  const layout = fakeLayout(t);
  const repo = join(layout.root, "repo");
  const writeJson = (file, value) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  writeJson(join(layout.home, ".zcode", "cli", "config.json"), {
    mcp: { servers: { userTool: { type: "stdio", command: "run-user" }, off: { type: "stdio", command: "x", enabled: false } } },
  });
  writeJson(join(repo, ".zcode", "config.json"), {
    mcp: { servers: { wsTool: { type: "http", url: "https://ws.test/mcp" }, broken: { type: "nope" }, userTool: { type: "stdio", command: "shadow" } } },
  });
  const extra = join(layout.root, "extra.json");
  writeJson(extra, { mcpServers: { extraTool: { command: "run-extra" } } });

  const loaded = loadMcpServers({ home: layout.home, cwd: repo, extraConfig: extra });
  assert.deepEqual(
    loaded.servers.map((server) => `${server.scope}:${server.name}`),
    ["user:userTool", "user:extraTool", "workspace:wsTool"],
  );
  assert.deepEqual(loaded.notes, [
    'workspace MCP server "broken" skipped: unsupported type "nope"',
    'workspace MCP server "userTool" skipped: a server with this name is already configured',
  ]);

  // An exclusion that leaves nothing to pass sends the placeholder instead of an empty list:
  // ZCode reads the config files itself when a session gets no servers, which is what the
  // caller just asked to prevent.
  const placeholder = [EMPTY_LIST_PLACEHOLDER];
  assert.deepEqual(loadMcpServers({ home: layout.home, cwd: repo, includeUser: false, includeWorkspace: false }).servers, placeholder);
  assert.deepEqual(loadMcpServers({ home: layout.home, cwd: join(layout.root, "elsewhere"), includeUser: false }).servers, placeholder);
  assert.deepEqual(realServers(placeholder), [], "callers never see the placeholder");
  assert.equal(EMPTY_LIST_PLACEHOLDER.scope, "workspace", "workspace-scoped: stopped by ZCode's trust gate, nothing is started");
  // Nothing excluded and nothing found: no list at all, so ZCode's own config reading applies.
  assert.deepEqual(loadMcpServers({ home: join(layout.root, "bare"), cwd: join(layout.root, "elsewhere") }), { servers: [], notes: [] });
  // `.agents/mcp.json` is the fallback when the primary config has no servers.
  writeJson(join(layout.home, ".agents", "mcp.json"), { mcpServers: { agentTool: { command: "run-agent" } } });
  writeJson(join(layout.home, ".zcode", "cli", "config.json"), { mcp: { servers: {} } });
  const fallback = loadMcpServers({ home: layout.home, includeWorkspace: false });
  assert.deepEqual(fallback.servers.map((server) => server.name), ["agentTool"]);
  const unreadable = loadMcpServers({ home: layout.home, cwd: repo, extraConfig: join(layout.root, "missing.json") });
  assert.equal(unreadable.notes.some((note) => note.includes("not readable as JSON")), true);
});

test("desktop settings are mirrored exactly like the desktop host does", (t) => {
  const layout = fakeLayout(t);
  assert.equal(readDesktopSettings(join(layout.home, "missing.json")), null);
  const settings = readDesktopSettings(join(layout.home, ".zcode", "v2", "setting.json"));
  assert.deepEqual(runtimePreferences(settings), {
    askUserQuestionAutoResolutionEnabled: true,
    nativeSearchEnhancementsEnabled: true,
    toolSearchMode: "auto",
    totalTokensReminderEnabled: false,
    agentAlwaysBackgroundEnabled: true,
    memoryEnabled: true,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.deepEqual(runtimePreferences(null), {
    askUserQuestionAutoResolutionEnabled: true,
    nativeSearchEnhancementsEnabled: true,
    toolSearchMode: "off",
    totalTokensReminderEnabled: false,
    agentAlwaysBackgroundEnabled: true,
    memoryEnabled: false,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.equal(runtimePreferences(settings, { memoryEnabled: false }).memoryEnabled, false);
  assert.equal(runtimePreferences({ toolSearchMode: "bogus" }).toolSearchMode, "off");
  assert.equal(replyLanguage(settings), "简体中文");
  assert.equal(replyLanguage({ replyLanguage: "   " }), null);
  assert.equal(replyLanguage(null), null);
});
