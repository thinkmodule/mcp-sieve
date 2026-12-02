import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig } from "../src/config.js";
import { BM25Indexer } from "../src/indexer.js";
import { McpSieveProxy } from "../src/proxy.js";
import type { JsonRpcResponse } from "../src/types.js";

function collectResponses(stream: PassThrough): JsonRpcResponse[] {
  const responses: JsonRpcResponse[] = [];
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        responses.push(JSON.parse(line) as JsonRpcResponse);
      }
      idx = buf.indexOf("\n");
    }
  });
  return responses;
}

test("McpSieveProxy lazy-loads schemas and routes tool calls cleanly", async () => {
  const indexer = new BM25Indexer([
    {
      serverName: "github",
      name: "create_pull_request",
      description: "Create a GitHub pull request.",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, head: { type: "string" } },
        required: ["title", "head"],
      },
    },
    {
      serverName: "postgres",
      name: "execute_sql_query",
      description: "Run SQL query on PostgreSQL.",
      inputSchema: {
        type: "object",
        properties: { sql: { type: "string" } },
        required: ["sql"],
      },
    },
  ]);

  const executedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = collectResponses(output);

  const proxy = new McpSieveProxy({
    indexer,
    executor: {
      async callTool(name, args) {
        executedCalls.push({ name, args });
        return { content: [{ type: "text", text: `executed:${name}` }] };
      },
    },
    input,
    output,
  });

  await proxy.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    }),
  );

  await proxy.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_tool_schema",
        arguments: { tool_names: ["create_pull_request", "missing_tool"] },
      },
    }),
  );

  await proxy.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: {
          tool_name: "create_pull_request",
          arguments: { title: "feat: proxy", head: "feat/proxy" },
        },
      },
    }),
  );

  assert.equal(responses.length, 3);

  const listResult = responses[0]?.result as { tools: Array<{ name: string }> };
  assert.deepEqual(
    listResult.tools.map((t) => t.name),
    ["search_tools", "get_tool_schema", "call_tool"],
  );

  const schemaResult = responses[1]?.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(schemaResult.isError, false);
  const schemaPayload = JSON.parse(schemaResult.content[0].text) as {
    schemas: Array<{ name: string; inputSchema: { required: string[] } }>;
    not_found: string[];
  };
  assert.equal(schemaPayload.schemas.length, 1);
  assert.equal(schemaPayload.schemas[0]?.name, "create_pull_request");
  assert.deepEqual(schemaPayload.schemas[0]?.inputSchema.required, ["title", "head"]);
  assert.deepEqual(schemaPayload.not_found, ["missing_tool"]);

  const callResult = responses[2]?.result as { content: Array<{ text: string }> };
  assert.equal(callResult.content[0]?.text, "executed:create_pull_request");
  assert.deepEqual(executedCalls, [
    { name: "create_pull_request", args: { title: "feat: proxy", head: "feat/proxy" } },
  ]);

  await proxy.close();
});

test("loadConfig validates mcpServers structure and rejects malformed configs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-sieve-cfg-"));
  try {
    const validPath = join(dir, "valid.json");
    await writeFile(
      validPath,
      JSON.stringify({
        mcpServers: {
          demo: { command: "node", args: ["server.js"], env: { LOG_LEVEL: "info" } },
          disabledOne: { command: "ignored", disabled: true },
        },
      }),
      "utf8",
    );

    const cfg = await loadConfig(validPath);
    assert.equal(cfg.mcpServers.demo?.command, "node");
    assert.deepEqual(cfg.mcpServers.demo?.args, ["server.js"]);
    assert.equal(cfg.mcpServers.disabledOne?.disabled, true);

    const invalidPath = join(dir, "invalid.json");
    await writeFile(invalidPath, JSON.stringify({ servers: {} }), "utf8");
    await assert.rejects(() => loadConfig(invalidPath), /mcpServers/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
