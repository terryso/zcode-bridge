// Environment discovery for zcode-bridge.
//
// The bridge launches ZCode the way the desktop app itself does
// (zai-org/ZCode, packages/services/src/zcode-agent/zcodeAgentProcessManager.ts):
//
//   <Electron helper> <Resources/glm/zcode.cjs> app-server --stdio    (ELECTRON_RUN_AS_NODE=1)
//
// and it hands the agent the same provider-config paths the desktop host injects. The
// desktop bundle ships no `provider/zcode-builtin.json` next to zcode.cjs, so without those
// two variables a bare `zcode.cjs` aborts with "无法定位 CLI ZCode Built-in Provider Config".

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";

export const DEFAULT_ENDPOINT_ORIGIN = "https://zcode.z.ai";

/** Variables that configure the bridge itself (see README › Configuration). */
export const BRIDGE_ENV = {
  app: "ZCODE_APP",
  cliEntry: "ZCODE_CLI_ENTRY",
  node: "ZCODE_BRIDGE_NODE",
  home: "ZCODE_BRIDGE_HOME",
  providerBuiltin: "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
  providerPersonal: "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
};

// Never forwarded to the agent: they either tie it to another live ZCode session/host,
// break a plain Node start, or are recomputed below.
const DROP_ENV_PATTERNS = [
  /^ELECTRON_RUN_AS_NODE$/,
  /^NODE_ENV$/,
  /^NODE_NO_WARNINGS$/,
  /^NODE_OPTIONS$/,
  /^ZCODE_SESSION_ID$/,
  /^ZCODE_PROCESS_LABEL$/,
  /^ZCODE_PROJECT_DIR$/,
  /^ZCODE_OFFICIAL_ENDPOINT(_TOKEN)?$/,
  /^ZCODE_CUA_/,
  /^ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED$/,
  /^ZCODE_GEN_UI_OUTPUT_ROOT$/,
  /^ZCODE_BUILTIN_PROVIDER_CONFIG_FILE$/,
  /^ZCODE_PERSONAL_PROVIDER_CONFIG_FILE$/,
  /^ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE$/,
];

// Search tools the agent uses when the desktop host points it at the bundled binaries.
const RUNTIME_TOOL_BINARIES = [
  ["ZCODE_BFS_BINARY", "bfs", "bfs"],
  ["ZCODE_RG_BINARY", "ripgrep", "rg"],
  ["ZCODE_UGREP_BINARY", "ugrep", "ugrep"],
];

export function isDirectory(path) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Same platform segment as provider-node `resolveZCodeBuiltinClientPlatform`. */
export function providerCachePlatform() {
  const target = process.platform === "win32" ? "windows" : process.platform;
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  return `${target}-${arch}`;
}

/** Same directory key as provider-node `createZCodeBuiltinEndpointKey`. */
export function endpointKey(origin) {
  return `endpoint-${createHash("sha256").update(new URL(origin).origin).digest("hex").slice(0, 32)}`;
}

/** ZCode control-plane origin (shared `resolveRuntimeZCodeEndpointOrigin`, production branch). */
export function resolveEndpointOrigin(env = process.env) {
  const read = (name) => env[name]?.trim() || undefined;
  const base =
    read("ZCODE_BASE_URL") ??
    read("ZCODE_ENDPOINT_ORIGIN") ??
    read("ZCODE_PRODUCTION_BASE_URL") ??
    DEFAULT_ENDPOINT_ORIGIN;
  return new URL(base).origin;
}

/** Semver-ish comparison; returns >0 when a is newer. */
export function compareVersions(a, b) {
  const parse = (value) => value.split(/[.-]/).map((part) => Number(part));
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const l = left[index];
    const r = right[index];
    if (l === r) continue;
    // Non-numeric segments (e.g. "dev") sort below everything numeric.
    if (!Number.isFinite(l) || !Number.isFinite(r)) return Number.isFinite(l) ? 1 : -1;
    return l - r;
  }
  return 0;
}

export function readAppVersion(appPath) {
  const plist = join(appPath, "Contents", "Info.plist");
  if (!isFile(plist)) return null;
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(
    readFileSync(plist, "utf8"),
  );
  return match ? match[1].trim() : null;
}

export function resolveZCodeApp(env = process.env, home = homedir()) {
  // An explicit ZCODE_APP replaces the default locations instead of being tried first.
  const explicit = env[BRIDGE_ENV.app]?.trim();
  const candidates = explicit ? [explicit] : ["/Applications/ZCode.app", join(home, "Applications", "ZCode.app")];
  return candidates.find((candidate) => isFile(join(candidate, "Contents", "Info.plist"))) ?? null;
}

export function findOnPath(name, env = process.env) {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Command line that starts `zcode app-server --stdio`.
 * An explicit $ZCODE_CLI_ENTRY wins, then the desktop app bundle (its Electron runtime is the
 * Node version zcode.cjs targets), then a `zcode` executable on PATH (self-contained CLI
 * distribution).
 */
export function resolveAgentCommand(env = process.env, home = homedir()) {
  const app = resolveZCodeApp(env, home);
  const cliEntry = env[BRIDGE_ENV.cliEntry]?.trim();
  // Explicit beats discovery, same as ZCODE_APP: what was pointed at on purpose is what runs.
  if (cliEntry && isFile(cliEntry)) {
    return { command: process.execPath, args: [cliEntry, "app-server", "--stdio"], electron: Boolean(process.versions.electron), app, cli: cliEntry, source: BRIDGE_ENV.cliEntry };
  }
  const bundledCli = app ? join(app, "Contents", "Resources", "glm", "zcode.cjs") : null;

  if (app && isFile(bundledCli)) {
    const helper = join(app, "Contents", "Frameworks", "ZCode Helper.app", "Contents", "MacOS", "ZCode Helper");
    // Preferred: the Electron runtime the app itself uses to run zcode.cjs. If a future
    // bundle renames it, the Node running the bridge is the fallback.
    if (isFile(helper)) {
      return { command: helper, args: [bundledCli, "app-server", "--stdio"], electron: true, app, cli: bundledCli, source: "app-bundle" };
    }
    return { command: process.execPath, args: [bundledCli, "app-server", "--stdio"], electron: Boolean(process.versions.electron), app, cli: bundledCli, source: "app-bundle" };
  }
  const zcode = findOnPath("zcode", env);
  if (zcode) {
    return { command: zcode, args: ["app-server", "--stdio"], electron: false, app, cli: zcode, source: "path" };
  }
  return null;
}

/**
 * Locates the built-in provider config the agent must be pointed at.
 * Mirrors `resolveZCodeBuiltinCachePaths`: <~/.zcode>/v2/runtime/provider/<platform>/<appVersion>/endpoint-<sha256(origin)>/zcode-builtin.json
 */
export function resolveProviderConfig({ env = process.env, home = homedir(), appVersion = null } = {}) {
  const dataBase = env.ZCODE_DATA_BASE_DIR?.trim() || home;
  const v2 = join(dataBase, ".zcode", "v2");
  const personal = env[BRIDGE_ENV.providerPersonal]?.trim() || join(v2, "provider_config.json");
  const explicit = env[BRIDGE_ENV.providerBuiltin]?.trim();
  if (explicit && isFile(explicit)) {
    return { builtin: explicit, personal, personalExists: isFile(personal), source: "env", searched: [] };
  }

  const platformDir = join(v2, "runtime", "provider", providerCachePlatform());
  const key = endpointKey(resolveEndpointOrigin(env));
  const searched = [];
  if (isDirectory(platformDir)) {
    const versions = readdirSync(platformDir).filter((name) => isDirectory(join(platformDir, name)));
    // Newest app version first; prefer the current app version, then any endpoint directory
    // inside the newest version as a last resort.
    versions.sort((a, b) => compareVersions(b, a));
    const ordered = appVersion && versions.includes(appVersion) ? [appVersion, ...versions.filter((v) => v !== appVersion)] : versions;
    for (const version of ordered) {
      searched.push(join(platformDir, version, key, "zcode-builtin.json"));
    }
    for (const version of ordered) {
      const endpointDir = join(platformDir, version);
      for (const name of readdirSync(endpointDir).sort()) {
        if (name.startsWith("endpoint-")) searched.push(join(endpointDir, name, "zcode-builtin.json"));
      }
    }
  }
  return {
    builtin: searched.find(isFile) ?? null,
    personal,
    personalExists: isFile(personal),
    source: "scan",
    searched,
  };
}

/** Env the desktop host derives from its preinstalled-tools install (PATH + availability flag). */
export function preinstalledToolsEnv(env = process.env, dataBase = homedir()) {
  const release = env.ZCODE_ENV?.trim().toLowerCase() === "test" ? "test" : "production";
  const bin = join(dataBase, ".zcode", "preinstalled-tools", release, "bin");
  if (!isDirectory(bin)) return {};
  return {
    ZCODE_PREINSTALLED_TOOLS_AVAILABLE: "1",
    PATH: env.PATH ? `${bin}${delimiter}${env.PATH}` : bin,
  };
}

function runtimeToolBinaries(app) {
  const result = {};
  if (!app) return result;
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const [envKey, dir, binary] of RUNTIME_TOOL_BINARIES) {
    const file = join(app, "Contents", "Resources", "tools", dir, binary + suffix);
    if (isFile(file)) result[envKey] = file;
  }
  return result;
}

/** Builds the env for the agent process: caller env minus session/host bindings, plus ZCode's own. */
export function buildAgentEnv(parentEnv, { agent, provider, dataBase = homedir() }) {
  const env = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined || DROP_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue;
    env[key] = value;
  }
  Object.assign(env, preinstalledToolsEnv(parentEnv, dataBase), runtimeToolBinaries(agent?.app));
  if (agent?.electron) env.ELECTRON_RUN_AS_NODE = "1";
  if (provider?.builtin) env[BRIDGE_ENV.providerBuiltin] = provider.builtin;
  if (provider?.personal) env[BRIDGE_ENV.providerPersonal] = provider.personal;
  return env;
}

/** Everything `doctor` reports, in resolution order. */
export function inspectEnvironment({ env = process.env, home = homedir() } = {}) {
  const app = resolveZCodeApp(env, home);
  const appVersion = app ? readAppVersion(app) : null;
  const dataBase = env.ZCODE_DATA_BASE_DIR?.trim() || home;
  return {
    bridgeNode: { command: process.execPath, version: process.version },
    app: app ? { path: app, version: appVersion } : null,
    agent: resolveAgentCommand(env, home),
    provider: resolveProviderConfig({ env, home, appVersion }),
    dataBase,
    settingsFile: join(dataBase, ".zcode", "v2", "setting.json"),
    preinstalledTools: Object.keys(preinstalledToolsEnv(env, dataBase)).length > 0,
  };
}
