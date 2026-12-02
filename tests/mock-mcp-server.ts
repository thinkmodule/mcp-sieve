import { attachLineReader, makeJsonRpcError, makeJsonRpcResult, writeJsonRpcMessage } from "../src/jsonrpc.js";
import type { JsonRpcRequest, McpTool } from "../src/types.js";

const modeArgIndex = process.argv.indexOf("--mode");
const mode = modeArgIndex !== -1 ? process.argv[modeArgIndex + 1] : "github";

const githubToolsPage1: McpTool[] = [
  {
    name: "create_pull_request",
    description: "Create a new GitHub pull request from head branch to base branch.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repository name" },
        title: { type: "string", description: "PR title" },
        head: { type: "string", description: "Head branch" },
        base: { type: "string", description: "Base branch" },
      },
      required: ["repo", "title", "head"],
    },
  },
];

const githubToolsPage2: McpTool[] = [
  {
    name: "ping_service",
    description: "Health check for the mock GitHub server.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

const postgresTools: McpTool[] = [
  {
    name: "run_sql_query",
    description: "Execute a SQL query against PostgreSQL.",
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "SQL statement" },
      },
      required: ["sql"],
    },
  },
  {
    name: "ping_service",
    description: "Health check for the mock Postgres server.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

attachLineReader(process.stdin, {
  onLine: (line) => {
    const req = JSON.parse(line) as JsonRpcRequest;
    if (req.id === undefined) {
      return;
    }

    if (req.method === "initialize") {
      writeJsonRpcMessage(
        process.stdout,
        makeJsonRpcResult(req.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: `mock-${mode}`, version: "1.0.0" },
        }),
      );
      return;
    }

    if (req.method === "tools/list") {
      if (mode === "github") {
        const cursor = req.params?.cursor;
        if (!cursor) {
          writeJsonRpcMessage(
            process.stdout,
            makeJsonRpcResult(req.id, { tools: githubToolsPage1, nextCursor: "page-2" }),
          );
        } else {
          writeJsonRpcMessage(
            process.stdout,
            makeJsonRpcResult(req.id, { tools: githubToolsPage2 }),
          );
        }
        return;
      }

      writeJsonRpcMessage(
        process.stdout,
        makeJsonRpcResult(req.id, { tools: postgresTools }),
      );
      return;
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      writeJsonRpcMessage(
        process.stdout,
        makeJsonRpcResult(req.id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({ server: mode, tool: name, args }),
            },
          ],
        }),
      );
      return;
    }

    writeJsonRpcMessage(
      process.stdout,
      makeJsonRpcError(req.id, -32601, `Unknown method ${req.method}`),
    );
  },
  onClose: () => {
    process.exit(0);
  },
});
