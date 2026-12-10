import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WRAPPER = readFileSync(join(ROOT, "scripts/verify-lifecycle.mjs"), "utf8");

// The wrapper decides by what is on disk, so each case gives it a root directory of its own,
// with a copy of the wrapper at the place package.json runs it from.
function rootWith(checkSource) {
  const root = mkdtempSync(join(tmpdir(), "zb-verify-wrapper-"));
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/verify-lifecycle.mjs"), WRAPPER);
  if (checkSource) {
    mkdirSync(join(root, ".agents/skills/verify-lifecycle/scripts"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/verify-lifecycle/scripts/check.mjs"), checkSource);
  }
  return root;
}
const run = (root, ...args) =>
  spawnSync(process.execPath, [join(root, "scripts", "verify-lifecycle.mjs"), ...args], { encoding: "utf8" });

test("verify:lifecycle says why it cannot run where the check is not on disk", () => {
  const root = rootWith(null);
  try {
    const result = run(root);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not part of the repository/);
    assert.match(result.stderr, /docs\/development\.md/);
    assert.equal(result.stdout, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify:lifecycle forwards the arguments, the working directory, the output and the exit code", () => {
  const check = [
    'console.log("args " + JSON.stringify(process.argv.slice(2)));',
    'console.log("cwd " + process.cwd());',
    "process.exit(7);",
  ].join("\n");
  const root = rootWith(check);
  try {
    const result = run(root, "--resync");
    assert.equal(result.status, 7, result.stderr);
    // macOS reports the working directory through its real path (/private/var, not /var).
    assert.equal(result.stdout, `args ["--resync"]\ncwd ${realpathSync(root)}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("package.json runs the wrapper, not the file that a clone does not have", () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(scripts["verify:lifecycle"], "node scripts/verify-lifecycle.mjs");
});
