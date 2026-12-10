// Minimal dependency-free argument parser: `--opt value`, `--opt=value`, `--flag`, `--`.

import { BridgeError } from "./protocol.js";

const GLOBAL_FLAGS = { "--debug": "debug", "--compact": "compact" };

export function parseArgs(argv, { valueOptions = {}, flagOptions = {}, command = "zcode-bridge" } = {}) {
  const options = {};
  const positionals = [];
  const seen = new Set();

  const fail = (message) => {
    throw new BridgeError(message, { kind: "usage" });
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const equal = token.indexOf("=");
      const name = equal > 0 ? token.slice(0, equal) : token;
      if (valueOptions[name]) {
        let value;
        if (equal > 0) value = token.slice(equal + 1);
        else {
          index += 1;
          if (index >= argv.length || argv[index].startsWith("--")) fail(`${name} needs a value`);
          value = argv[index];
        }
        options[valueOptions[name]] = value;
      } else if (name in flagOptions || name in GLOBAL_FLAGS) {
        if (equal > 0) fail(`${name} is a flag and takes no value`);
        options[flagOptions[name] ?? GLOBAL_FLAGS[name]] = true;
      } else {
        fail(`Unknown option "${name}" for ${command}.`);
      }
      seen.add(name);
      continue;
    }
    positionals.push(token);
  }
  return { options, positionals, seen };
}

const VALUE_OPTIONS = {
  "--cwd": "cwd",
  "--mode": "mode",
  "--session": "sessionId",
  "--model": "model",
  "--thought-level": "thoughtLevel",
  "--permission-policy": "permissionPolicy",
  "--timeout": "timeout",
  "--file": "file",
  "--mcp-config": "mcpConfig",
  "--reply-language": "replyLanguage",
  "--credential": "credential",
};

const FLAG_OPTIONS = {
  "--no-user-mcp": "noUserMcp",
  "--no-workspace-mcp": "noWorkspaceMcp",
  "--no-account-models": "noAccountModels",
  "--trust-workspace-mcp": "trustWorkspaceMcp",
  "--record-wire": "recordWire",
  "--quiet": "quiet",
  "--debug": "debug",
  "--compact": "compact",
};

/** Parses the options shared by `run` and `start`. */
export function parseTaskArgs(argv, command) {
  const { options, positionals, seen } = parseArgs(argv, { valueOptions: VALUE_OPTIONS, flagOptions: FLAG_OPTIONS, command });
  if (options.file && positionals.length) {
    throw new BridgeError(`Pass the task either as text or with --file, not both.`, { kind: "usage" });
  }
  let timeoutMs;
  if (options.timeout !== undefined) {
    const seconds = Number(options.timeout);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new BridgeError(`--timeout expects seconds (0 = no limit), got "${options.timeout}"`, { kind: "usage" });
    }
    timeoutMs = Math.round(seconds * 1000);
  }
  return {
    text: positionals.length ? positionals.join(" ") : undefined,
    file: options.file,
    cwd: options.cwd,
    mode: options.mode,
    modeExplicit: seen.has("--mode"),
    sessionId: options.sessionId,
    model: options.model,
    thoughtLevel: options.thoughtLevel,
    permissionPolicy: options.permissionPolicy,
    timeoutMs,
    mcpConfig: options.mcpConfig,
    includeUserMcp: options.noUserMcp ? false : undefined,
    includeWorkspaceMcp: options.noWorkspaceMcp ? false : undefined,
    accountModels: options.noAccountModels ? false : undefined,
    credential: options.credential,
    trustWorkspaceMcp: options.trustWorkspaceMcp ?? false,
    replyLanguage: options.replyLanguage,
    recordWire: options.recordWire,
    quiet: options.quiet,
    debug: options.debug,
    compact: options.compact,
  };
}
