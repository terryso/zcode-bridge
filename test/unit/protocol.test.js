import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BridgeError, HOST_REQUEST, LineSplitter, ZCodeClient } from "../../src/protocol.js";
import { createHostHandlers } from "../../src/host.js";

const FAKE_AGENT = fileURLToPath(new URL("../fixtures/fake-agent.mjs", import.meta.url));

function startFakeClient(clientOptions = {}, hostOptions = {}) {
  const { handlers } = createHostHandlers(hostOptions);
  const client = new ZCodeClient({
    command: process.execPath,
    args: [FAKE_AGENT],
    env: process.env,
    handlers,
    ...clientOptions,
  });
  client.start();
  return client;
}

test("LineSplitter reassembles frames that arrive split across chunks", () => {
  const lines = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  splitter.push('{"a":1}\n{"te');
  splitter.push('xt":"中文\\nesc');
  splitter.push('aped"}\n\r\n{"b":3}\r\n');
  splitter.flush();
  assert.deepEqual(lines, ['{"a":1}', '{"text":"中文\\nescaped"}', '{"b":3}']);
  assert.equal(splitter.lineCount, 3, "the blank CRLF frame is dropped");
});

test("client answers requests and tolerates a large frame written byte by byte", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  assert.deepEqual(await client.request("runtime/capabilities", {}), {});
  const echoed = await client.request("session/echo", { value: "值", nested: { ok: true } });
  assert.deepEqual(echoed, { echo: { value: "值", nested: { ok: true } } });
  const split = await client.request("session/split", {}, { timeoutMs: 20_000 });
  assert.equal(split.payload.length, 300_000);
  assert.ok(split.payload.endsWith("xxx"));
});

test("notifications travel both ways", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const received = new Promise((settle) => client.once("notification", (method, params) => settle([method, params])));
  client.notify("some/notification", { a: 1 });
  assert.deepEqual(await received, ["echo", { method: "some/notification", params: { a: 1 } }]);
});

test("the host answers reverse requests; session/create depends on the answer", async (t) => {
  const client = startFakeClient({}, { memoryEnabled: true });
  t.after(() => client.close());
  const seen = [];
  client.on("reverseRequest", (message) => seen.push(message.method));
  const created = await client.request("session/create", { sessionId: "sess_1", mode: "yolo" });
  assert.equal(created.session.sessionId, "sess_1");
  assert.deepEqual(seen, [HOST_REQUEST.runtimePreferences]);
});

test("a reverse request the host does not implement is answered with -32601", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const result = await client.request("session/unhandled", {});
  assert.equal(result.error.code, -32601);
  assert.match(result.error.message, /interaction\/requestSomethingElse/);
});

test("an answer that arrives after the agent is gone is dropped: nothing is written to it, and nothing is left unhandled", { timeout: 10_000 }, async (t) => {
  // A handler can wait for a person, or for the Keychain's question: the agent may be gone by the
  // time it returns (verify-lifecycle, F3). The test runner takes an unhandled rejection for a
  // failure of the test that is running, so that is what this test would fail with.
  for (const ending of ["exits", "is closed"]) {
    const client = startFakeClient({
      handlers: {
        "interaction/requestPermission": async () => {
          await new Promise((settle) => setTimeout(settle, 150));
          return { decision: "allow" };
        },
      },
    });
    t.after(() => client.close());
    client.request("session/permission", {}).catch(() => {}); // the agent asks the host for a permission
    await new Promise((settle) => setTimeout(settle, 30)); // …and the answer is in the making
    if (ending === "exits") client.child.kill("SIGKILL");
    else await client.close();
    await new Promise((settle) => setTimeout(settle, 300)); // the handler returns, and its answer has nowhere to go
    assert.ok(client.closed, `the agent ${ending} before the handler returned`);
  }
});

test("while the agent is there an answer reaches it; a write that fails on a live agent is a fault the process does not hide", { timeout: 15_000 }, async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  assert.equal((await client.request("session/permission", {})).answer.decision, "allow");

  // The agent is alive and writing the answer fails in the wire tap: a fault of the bridge's own,
  // which is not dropped the way "nobody to answer" is. It ends the process, as before. (The
  // agent's own requests carry string ids.) A process of its own: the test runner would take
  // the rejection for a failure of the test.
  const protocol = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "protocol.js")).href;
  const fault = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        `import { ZCodeClient } from ${JSON.stringify(protocol)};`,
        "const client = new ZCodeClient({",
        `  command: process.execPath, args: [${JSON.stringify(FAKE_AGENT)}], env: process.env,`,
        '  handlers: { "interaction/requestPermission": () => ({ decision: "allow" }) },',
        '  onMessage: (direction, message) => { if (direction === "out" && typeof message.id === "string") throw new Error("wire tap broke"); },',
        "});",
        "client.start();",
        'client.request("session/permission", {}).catch(() => {});',
      ].join("\n"),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.notEqual(fault.status, 0, `the fault is not hidden: exit ${fault.status}`);
  assert.match(fault.stderr, /wire tap broke/);
});

test("protocol errors reject with the agent's code and data", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  await assert.rejects(client.request("no/such/method", {}), (error) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.kind, "protocol");
    assert.equal(error.code, -32601);
    return true;
  });
});

test("a request that is never answered times out with kind 'timeout'", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  await assert.rejects(client.request("session/hang", {}, { timeoutMs: 150 }), { kind: "timeout" });
});

test("when the agent crashes, pending requests reject and carry the agent's stderr", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const exited = new Promise((settle) => client.once("exit", settle));
  await assert.rejects(client.request("session/crash", {}, { timeoutMs: 10_000 }), (error) => {
    assert.equal(error.kind, "agent-exit");
    return true;
  });
  const exit = await exited;
  assert.equal(exit.code, 3);
  assert.match(client.describeExit(), /exit code 3/);
  assert.match(client.describeExit(), /fatal: simulated agent crash/);
  // Nothing can be sent to a dead agent.
  await assert.rejects(client.request("runtime/capabilities", {}), { kind: "agent-exit" });
});

test("a non-JSON frame is reported but does not break the connection", async (t) => {
  const client = startFakeClient();
  t.after(() => client.close());
  const problems = [];
  client.on("protocolError", (error) => problems.push(error));
  assert.deepEqual(await client.request("session/garbage", {}), { ok: true });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, "protocol");
});

test("re-announced interactions are decided once and every copy gets the same answer", async (t) => {
  let asked = 0;
  const client = startFakeClient(
    {},
    {
      onPermission: async () => {
        asked += 1;
        await new Promise((settle) => setTimeout(settle, 50));
        return "deny";
      },
    },
  );
  t.after(() => client.close());
  const result = await client.request("session/reannounce", {}, { timeoutMs: 10_000 });
  assert.equal(asked, 1, "the policy hook runs once per requestId");
  assert.deepEqual(
    result.answers.map((answer) => answer.decision),
    ["deny", "deny", "deny"],
  );
});

test("spawning a missing command fails with kind 'spawn'", async () => {
  const client = new ZCodeClient({
    command: "/nonexistent/zcode-agent",
    args: [],
    env: process.env,
    handlers: {},
  });
  client.start();
  await assert.rejects(client.request("runtime/capabilities", {}), { kind: "spawn" });
});
