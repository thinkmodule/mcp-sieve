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
      }, 30_000);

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

async function runRealE2E(): Promise<void> {
  const tempRoot = await mkdtemp(join(tmpdir(), "mcp-sieve-real-e2e-"));
  const workspaceDir = join(tempRoot, "workspace");
  const configPath = join(tempRoot, "mcp.real.json");
  const sampleFilePath = join(workspaceDir, "sample-note.txt");
  const expectedContent = "mcp-sieve real upstream verification: 42-alpha-bravo";

  // Create sample workspace directory and file
  const { mkdir } = await import("node:fs/promises");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(sampleFilePath, expectedContent, "utf8");

  await writeFile(
    configPath,
    JSON.stringify(
      {
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", workspaceDir],
            timeoutMs: 30_000,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const stderrLogs: string[] = [];
  const child = spawn(process.execPath, [CLI_ENTRY, "--config", configPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrLogs.push(chunk);
  });

  try {
    const client = new StdioRpcClient(child);

    // 1. Handshake & verify only 3 meta-tools are exposed
    const initResp = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-sieve-real-e2e", version: "1.0.0" },
    });
    assert.ok(!initResp.error, `Initialize failed: ${JSON.stringify(initResp.error)}`);

    client.notify("notifications/initialized", {});

    const listResp = await client.request("tools/list");
    const listResult = listResp.result as { tools: Array<{ name: string }> };
    assert.deepEqual(
      listResult.tools.map((t) => t.name),
      ["search_tools", "get_tool_schema", "call_tool"],
    );

    // 2. search_tools finds real filesystem read/list tools
    const searchReadResp = await client.request("tools/call", {
      name: "search_tools",
      arguments: { query: "read text file contents", limit: 5 },
    });
    const searchReadText = (searchReadResp.result as { content: Array<{ text: string }> }).content[0]
      .text;
    const searchReadPayload = JSON.parse(searchReadText) as {
      total_indexed_tools: number;
      matches: Array<{ name: string; server: string; summary: string; score: number }>;
    };

    assert.ok(
      searchReadPayload.total_indexed_tools >= 5,
      `Expected >= 5 real filesystem tools indexed, got ${searchReadPayload.total_indexed_tools}. stderr:\n${stderrLogs.join("")}`,
    );

    const readToolMatch = searchReadPayload.matches.find((m) =>
      m.name === "read_text_file" || m.name === "read_file",
    );
    assert.ok(
      readToolMatch,
      `Expected read_text_file or read_file in search_tools matches, got: ${JSON.stringify(searchReadPayload.matches)}`,
    );

    const searchListResp = await client.request("tools/call", {
      name: "search_tools",
      arguments: { query: "list directory contents", limit: 5 },
    });
    const searchListText = (searchListResp.result as { content: Array<{ text: string }> }).content[0]
      .text;
    const searchListPayload = JSON.parse(searchListText) as {
      matches: Array<{ name: string }>;
    };
    const listToolMatch = searchListPayload.matches.find((m) => m.name === "list_directory");
    assert.ok(
      listToolMatch,
      `Expected list_directory in search_tools matches, got: ${JSON.stringify(searchListPayload.matches)}`,
    );

    // 3. get_tool_schema lazy-loads real upstream JSON schemas
    const schemaResp = await client.request("tools/call", {
      name: "get_tool_schema",
      arguments: { tool_names: [readToolMatch.name, listToolMatch.name] },
    });
    const schemaText = (schemaResp.result as { content: Array<{ text: string }> }).content[0].text;
    const schemaPayload = JSON.parse(schemaText) as {
      schemas: Array<{
        name: string;
        server: string;
        inputSchema: { type: string; properties?: Record<string, unknown> };
      }>;
    };

    assert.equal(schemaPayload.schemas.length, 2);
    const loadedReadSchema = schemaPayload.schemas.find((s) => s.name === readToolMatch.name);
    assert.ok(loadedReadSchema, "Read tool schema missing");
    assert.equal(loadedReadSchema.server, "filesystem");
    assert.equal(loadedReadSchema.inputSchema.type, "object");
    assert.ok(
      loadedReadSchema.inputSchema.properties && "path" in loadedReadSchema.inputSchema.properties,
      `Expected "path" property in real upstream schema: ${JSON.stringify(loadedReadSchema.inputSchema)}`,
    );

    // 4. call_tool reads the actual sample file from temp workspace
    const callResp = await client.request("tools/call", {
      name: "call_tool",
      arguments: {
        tool_name: readToolMatch.name,
        arguments: { path: sampleFilePath },
      },
    });
    const callResult = callResp.result as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    assert.ok(!callResult.isError, `call_tool returned error: ${JSON.stringify(callResult)}`);
    const returnedText = callResult.content.map((c) => c.text ?? "").join("\n");
    assert.ok(
      returnedText.includes(expectedContent),
      `Expected file contents "${expectedContent}", got: ${returnedText}`,
    );

    // Graceful shutdown
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.once("exit", (code) => resolveExit(code));
      child.stdin.end();
    });
    assert.equal(exitCode, 0, `Expected mcp-sieve exit code 0, got ${exitCode}`);

    process.stdout.write(
      `PASS: Real upstream @modelcontextprotocol/server-filesystem E2E verified ` +
        `(${searchReadPayload.total_indexed_tools} tools indexed, loaded "${readToolMatch.name}", read exact file contents).\n`,
    );
  } finally {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

runRealE2E().catch((err) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`FAIL: Real MCP filesystem E2E failed:\n${message}\n`);
  process.exit(1);
});
