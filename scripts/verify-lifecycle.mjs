// Runs the lifecycle check when its models and scripts are on disk, and says why it cannot
// otherwise. The check lives in .agents/skills/verify-lifecycle/, which is agent tooling state
// and is not published with the repository (.gitignore). On a machine that has it, this script
// only forwards the arguments, the output and the exit code. In a clone it prints the reason and
// exits with 2, the code the check uses when it cannot run at all.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = resolve(root, ".agents/skills/verify-lifecycle/scripts/check.mjs");

if (!existsSync(check)) {
  console.error(
    "verify:lifecycle cannot run here: .agents/skills/verify-lifecycle/ is not part of the repository, " +
      "so a clone does not have its models and scripts. See docs/development.md.",
  );
  process.exit(2);
}

const result = spawnSync(process.execPath, [check, ...process.argv.slice(2)], { stdio: "inherit", cwd: root });
process.exit(result.status ?? 1);
