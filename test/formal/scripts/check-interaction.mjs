#!/usr/bin/env node
// Standalone finite interaction model (does not alter legacy lifecycle fingerprints).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const models = resolve(here, "../models");
const jar = process.env.TLA2TOOLS || join(homedir(), ".cache/tla2tools/v1.7.4/tla2tools.jar");
if (!existsSync(jar)) {
  console.error("Missing pinned TLC jar. Set TLA2TOOLS to the verified TLC 1.7.4 jar or use the local verify-lifecycle skill to locate it.");
  process.exit(2);
}
const sha = createHash("sha256").update(readFileSync(jar)).digest("hex");
if (sha !== "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88") {
  console.error("TLC 1.7.4 jar checksum mismatch.");
  process.exit(2);
}
const model = readFileSync(join(models, "InteractionLifecycle.tla"), "utf8");
const selfTest = process.argv.includes("--self-test");
const mutations = [
  { name: "duplicate-logical-claim",
    A: 'interaction = "pending"\n    /\\ decision',
    B: 'interaction \\in {"pending", "submitted"}\n    /\\ decision',
    rule: "OneLogicalClaim" },
  { name: "duplicate-partial-stage",
    A: "q \\in QuestionIds \\ staged", B: "q \\in QuestionIds", rule: "OneLogicalClaim" },
  { name: "wrong-scope-accepted", A: 'foreignAttempt\' = "refused"',
    B: 'foreignAttempt\' = "accepted"', rule: "OnlyExactScopedClaims" },
  { name: "reannouncement-diverges",
    A: "responses' = [responses EXCEPT ![id] = choice]",
    B: "responses' = [responses EXCEPT ![id] = IF choice = \"answer\" THEN \"deny\" ELSE \"answer\"]",
    rule: "SameDecisionOnEveryRPC" },
  { name: "stale-rpc-treated-as-original",
    A: "id \\in TransportIds \\ seen\n    /\\ staleReplies[id] = NoChoice",
    B: "id \\in TransportIds\n    /\\ staleReplies[id] = NoChoice", rule: "SameDecisionOnEveryRPC" },
  { name: "stale-rpc-regranted",
    A: "staleReplies' = [staleReplies EXCEPT ![id] = Conservative]",
    B: "staleReplies' = [staleReplies EXCEPT ![id] = \"allow_once\"]", rule: "ClosedRouteNeverRegrants" },
  { name: "automatic-approval-on-expiry", A: "choice' = Conservative",
    B: "choice' = \"allow_once\"", rule: "OnlyExplicitGrant" },
  { name: "partial-batch-submitted",
    A: 'IF staged\' = QuestionIds THEN "submitted" ELSE "pending"',
    B: '"submitted"', rule: "NoPartialBatchSubmitted" },
  { name: "pending-left-on-terminal",
    A: 'interaction\' = IF interaction = "absent" THEN "absent" ELSE "closed"',
    B: 'interaction\' = IF interaction = "pending" THEN "pending" ELSE IF interaction = "absent" THEN "absent" ELSE "closed"',
    rule: "NoPendingAfterTerminal" },
  { name: "submitted-kept-actionable-on-terminal",
    A: 'interaction\' = IF interaction = "absent" THEN "absent" ELSE "closed"',
    B: 'interaction\' = IF interaction = "submitted" THEN "submitted" ELSE IF interaction = "absent" THEN "absent" ELSE "closed"',
    rule: "UnknownCannotBecomeActionable" },
  { name: "unproven-continuation-sent",
    A: "continuation' = \"refused\"", B: "continuation' = \"sent\"", rule: "NoUnprovenContinuation" },
  { name: "automatic-interactive-quota-retry",
    A: "  /\\ UNCHANGED <<kind, seen, responses, staleReplies, staged, stageCount,\n                   claims, claimOrigin, foreignAttempt, continuation, quotaRetry>>",
    B: "  /\\ quotaRetry' = IF reason = \"quota_failed\" THEN 1 ELSE quotaRetry\n  /\\ UNCHANGED <<kind, seen, responses, staleReplies, staged, stageCount,\n                   claims, claimOrigin, foreignAttempt, continuation>>",
    rule: "NoInteractiveQuotaRetry" },
];
function run(name, source, expected) {
  const work = mkdtempSync(join(tmpdir(), "zcode-interaction-tlc-"));
  try {
    writeFileSync(join(work, "InteractionLifecycle.tla"), source);
    copyFileSync(join(models, "InteractionLifecycle.cfg"), join(work, "InteractionLifecycle.cfg"));
    const result = spawnSync("java", ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "1", "-config", "InteractionLifecycle.cfg", "InteractionLifecycle"], {
      cwd: work, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
    });
    const out = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
    const ok = expected ? result.status !== 0 && out.includes(`Invariant ${expected} is violated`)
      : result.status === 0 && out.includes("Model checking completed. No error has been found.");
    if (!ok) console.error(out);
    const states = out.match(/\d+ states generated, \d+ distinct states found, \d+ states left on queue\./)?.[0] ?? "";
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${expected ? ` (expected invariant: ${expected})` : ""}${states ? ` — ${states}` : ""}`);
    return ok;
  } finally { rmSync(work, { recursive: true, force: true }); }
}
let ok = run("baseline", model);
if (selfTest) {
  for (const { name, A, B, rule } of mutations) {
    const matchCount = model.split(A).length - 1;
    if (matchCount !== 1) {
      console.error(`FAIL ${name}: expected one mutation target, found ${matchCount}`);
      ok = false;
      continue;
    }
    ok = run(name, model.replace(A, B), rule) && ok;
  }
}
process.exitCode = ok ? 0 : 1;
