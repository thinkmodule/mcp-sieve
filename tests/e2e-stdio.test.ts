import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { attachLineReader, writeJsonRpcMessage } from "../src/jsonrpc.js";
import type { JsonRpcResponse } from "../src/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_ROOT = resolve(__dirname, "..");
const CLI_ENTRY = join(DIST_ROOT, "src", "index.js");
const MOCK_SERVER_ENTRY = join(DIST_ROOT, "tests", "mock-mcp-server.js");

class StdioRpcClient {
  private nextId = 1;
  private readonly pending = new Map<number, (resp: JsonRpcResponse) => void>();

  constructor(private readonly child: ReturnType<typeof spawn>) {
    if (!child.stdout) {
      throw new Error("Child stdout unavailable");
    }
    attachLineReader(child.stdout, {
      onLine: (line) => {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (typeof msg.id === "number") {
          const resolvePending = this.pending.get(msg.id);
          if (resolvePending) {
            this.pending.delete(msg.id);
            resolvePending(msg);
          }
        }
      },
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method}`));
      }, 10_000);

      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolvePromise(resp);
      });

      writeJsonRpcMessage(this.child.stdin!, {
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    writeJsonRpcMessage(this.child.stdin!, {
      jsonrpc: "2.0",
      method,
      params,
    });
  }
}

test("end-to-end STDIO JSON-RPC proxy discovers paginated tools, isolates errors, and routes calls", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mcp-sieve-e2e-"));
  const configPath = join(tempDir, "mcp.json");

  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        "mock-github": {
          command: process.execPath,
          args: [MOCK_SERVER_ENTRY, "--mode", "github"],
        },
        "mock-postgres": {
          command: process.execPath,
          args: [MOCK_SERVER_ENTRY, "--mode", "postgres"],
        },
        "broken-server": {
          command: "nonexistent-mcp-binary-12345",
          args: [],
        },
      },
    }),
    "utf8",
  );

  try {
    const child = spawn(process.execPath, [CLI_ENTRY, "--config", configPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const client = new StdioRpcClient(child);

    const initResp = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.ok(!initResp.error);
    const initResult = initResp.result as { serverInfo: { name: string } };
    assert.equal(initResult.serverInfo.name, "mcp-sieve");

    client.notify("notifications/initialized", {});

    const listResp = await client.request("tools/list");
    const listResult = listResp.result as { tools: Array<{ name: string }> };
    assert.deepEqual(
      listResult.tools.map((t) => t.name),
      ["search_tools", "get_tool_schema", "call_tool"],
    );

    const searchResp = await client.request("tools/call", {
      name: "search_tools",
      arguments: { query: "create github pull request", limit: 3 },
    });
    const searchText = (searchResp.result as { content: Array<{ text: string }> }).content[0].text;
    const searchPayload = JSON.parse(searchText) as {
      total_indexed_tools: number;
      matches: Array<{ name: string; server: string }>;
    };
    // 2 tools from github (across 2 pages) + 2 tools from postgres = 4 tools; broken-server isolated
    assert.equal(searchPayload.total_indexed_tools, 4);
    assert.equal(searchPayload.matches[0]?.name, "create_pull_request");

    const schemaResp = await client.request("tools/call", {
      name: "get_tool_schema",
      arguments: { tool_names: ["create_pull_request"] },
    });
    const schemaText = (schemaResp.result as { content: Array<{ text: string }> }).content[0].text;
    const schemaPayload = JSON.parse(schemaText) as {
      schemas: Array<{ name: string; inputSchema: { required: string[] } }>;
    };
    assert.equal(schemaPayload.schemas[0]?.name, "create_pull_request");
    assert.deepEqual(schemaPayload.schemas[0]?.inputSchema.required, ["repo", "title", "head"]);

    const callResp = await client.request("tools/call", {
      name: "call_tool",
      arguments: {
        tool_name: "create_pull_request",
        arguments: { repo: "mcp-sieve", title: "Add proxy", head: "feat/proxy" },
      },
    });
    const callText = (callResp.result as { content: Array<{ text: string }> }).content[0].text;
    const callPayload = JSON.parse(callText) as {
      server: string;
      tool: string;
      args: Record<string, unknown>;
    };
    assert.equal(callPayload.server, "github");
    assert.equal(callPayload.tool, "create_pull_request");
    assert.equal(callPayload.args.repo, "mcp-sieve");

    // Verify collision namespacing routes to the right server
    const pgPingResp = await client.request("tools/call", {
      name: "call_tool",
      arguments: {
        tool_name: "mock-postgres__ping_service",
        arguments: {},
      },
    });
    const pgPingText = (pgPingResp.result as { content: Array<{ text: string }> }).content[0].text;
    const pgPingPayload = JSON.parse(pgPingText) as { server: string; tool: string };
    assert.equal(pgPingPayload.server, "postgres");
    assert.equal(pgPingPayload.tool, "ping_service");

    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once("exit", (code) => resolveExit(code));
      child.stdin.end();
    });
    assert.equal(exitCode, 0);

    // Also verify --stats CLI mode
    const statsOutput = await new Promise<string>((resolveStats, rejectStats) => {
      const statsChild = spawn(process.execPath, [CLI_ENTRY, "--config", configPath, "--stats"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let out = "";
      statsChild.stdout.setEncoding("utf8");
      statsChild.stdout.on("data", (chunk: string) => {
        out += chunk;
      });
      statsChild.once("exit", (code) => {
        if (code === 0) {
          resolveStats(out);
        } else {
          rejectStats(new Error(`--stats exited with ${code}`));
        }
      });
    });

    assert.match(statsOutput, /Total Upstream Tools:\s+4/);
    assert.match(statsOutput, /mock-github/);
    assert.match(statsOutput, /broken-server \| failed/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
