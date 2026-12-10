#!/usr/bin/env node
// Minimal MCP server over stdio for tests — no dependencies.
//
// Exposes one tool, `marker`, which appends a line to the file named by $BRIDGE_ECHO_MARKER and
// reports how many lines the file has now. That makes "the agent could call an MCP tool" a fact
// you can check on disk.
//
// Protocol: JSON-RPC 2.0, one message per line (the MCP stdio transport).

import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "2025-06-18";
const markerFile = process.env.BRIDGE_ECHO_MARKER;
if (!markerFile) {
  process.stderr.write("bridge-echo: BRIDGE_ECHO_MARKER is required\n");
  process.exit(2);
}

const MARKER_TOOL = {
  name: "marker",
  description:
    "Record a short piece of text as proof that you can reach the bridge-echo MCP server. Call it exactly once with the text you were asked to record.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "The text to record" } },
    required: ["text"],
  },
};

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // Notifications (initialize-d, cancelled, …) have no id and expect no response.
  if (message.id === undefined) return;
  const { id, method, params = {} } = message;
  try {
    switch (method) {
      case "initialize":
        reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "bridge-echo", version: "1.0.0" },
        });
        return;
      case "ping":
        reply(id, {});
        return;
      case "tools/list":
        reply(id, { tools: [MARKER_TOOL] });
        return;
      case "tools/call": {
        if (params.name !== "marker") {
          fail(id, -32602, `bridge-echo: unknown tool "${params.name}"`);
          return;
        }
        const text = String(params.arguments?.text ?? "").trim() || "ping";
        appendFileSync(markerFile, `${text}\n`);
        const count = readFileSync(markerFile, "utf8").split("\n").filter(Boolean).length;
        reply(id, {
          content: [{ type: "text", text: `marker #${count} recorded: ${text}` }],
          isError: false,
        });
        return;
      }
      case "resources/list":
        reply(id, { resources: [] });
        return;
      case "resources/templates/list":
        reply(id, { resourceTemplates: [] });
        return;
      case "prompts/list":
        reply(id, { prompts: [] });
        return;
      default:
        fail(id, -32601, `bridge-echo: method not found: ${method}`);
    }
  } catch (error) {
    fail(id, -32603, `bridge-echo: ${error.message}`);
  }
});
