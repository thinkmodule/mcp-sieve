import type { Readable, Writable } from "node:stream";
import { BM25Indexer } from "./indexer.js";
import {
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_PARSE_ERROR,
  attachLineReader,
  makeJsonRpcError,
  makeJsonRpcResult,
  writeJsonRpcMessage,
} from "./jsonrpc.js";
import { SecurityViolationError } from "./security/firewall.js";
import { SessionTelemetry } from "./telemetry.js";
import type {
  JsonRpcRequest,
  McpInitializeResult,
  McpTool,
  McpToolCallResult,
} from "./types.js";
import { VERSION } from "./version.js";

export const SIEVE_META_TOOLS: ReadonlyArray<McpTool> = [
  {
    name: "search_tools",
    description:
      "Search indexed upstream MCP tools by intent, action, server name, or parameter keyword. Returns top matching tool names, brief summaries, and relevance scores.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language intent or tool keyword query.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          default: 5,
          description: "Maximum number of matching tools to return (default: 5).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_tool_schema",
    description:
      "Lazy-load the full JSON input schemas and descriptions for specific tool names discovered via search_tools.",
    inputSchema: {
      type: "object",
      properties: {
        tool_names: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "List of exact tool names to load schemas for.",
        },
      },
      required: ["tool_names"],
      additionalProperties: false,
    },
  },
  {
    name: "call_tool",
    description:
      "Execute an upstream MCP tool by exact tool_name with its JSON arguments.",
    inputSchema: {
      type: "object",
      properties: {
        tool_name: {
          type: "string",
          description: "Exact tool name returned by search_tools.",
        },
        arguments: {
          type: "object",
          additionalProperties: true,
          description: "JSON arguments matching the tool's inputSchema.",
        },
      },
      required: ["tool_name"],
      additionalProperties: false,
    },
  },
];

export interface ToolExecutor {
  callTool(toolName: string, args: Record<string, unknown>): Promise<McpToolCallResult>;
}

export interface ToolSecurityGuard {
  verifyToolAccess(toolName: string): Promise<void>;
  isToolBlocked?(toolName: string): { reasons: string[]; poisoningRules: string[] } | null;
}

export interface McpSieveProxyOptions {
  indexer: BM25Indexer;
  executor: ToolExecutor;
  security?: ToolSecurityGuard;
  telemetry?: SessionTelemetry;
  input?: Readable;
  output?: Writable;
  version?: string;
  onClose?: () => void | Promise<void>;
}

/**
 * Downstream STDIO MCP server exposing only the 3 mcp-sieve meta-tools
 * (search_tools, get_tool_schema, call_tool) while multiplexing N upstream servers.
 */
export class McpSieveProxy {
  private readonly indexer: BM25Indexer;
  private readonly executor: ToolExecutor;
  private readonly security?: ToolSecurityGuard;
  readonly telemetry: SessionTelemetry;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly version: string;
  private readonly onClose?: () => void | Promise<void>;
  private detachReader: (() => void) | null = null;
  private closed = false;

  constructor(options: McpSieveProxyOptions) {
    this.indexer = options.indexer;
    this.executor = options.executor;
    this.security = options.security;
    this.telemetry =
      options.telemetry ??
      new SessionTelemetry(options.indexer.getAllTools(), SIEVE_META_TOOLS);
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.version = options.version ?? VERSION;
    this.onClose = options.onClose;
  }

  start(): void {
    if (this.detachReader) {
      return;
    }
    this.detachReader = attachLineReader(this.input, {
      onLine: (line) => {
        void this.handleLine(line);
      },
      onClose: () => {
        void this.close();
      },
      onError: (err) => {
        process.stderr.write(`[mcp-sieve] Downstream stdin error: ${err.message}\n`);
        void this.close();
      },
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.detachReader?.();
    this.detachReader = null;
    await this.onClose?.();
  }

  /**
   * Handles a single raw JSON-RPC 2.0 line (also directly callable for unit tests).
   */
  async handleLine(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      writeJsonRpcMessage(
        this.output,
        makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, "Parse error: invalid JSON"),
      );
      return;
    }

    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      writeJsonRpcMessage(
        this.output,
        makeJsonRpcError(null, JSON_RPC_INVALID_REQUEST, "Invalid Request"),
      );
      return;
    }

    const req = message as Partial<JsonRpcRequest>;
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      writeJsonRpcMessage(
        this.output,
        makeJsonRpcError(req.id ?? null, JSON_RPC_INVALID_REQUEST, "Invalid JSON-RPC 2.0 request"),
      );
      return;
    }

    // Notifications do not have an id and must not receive a response.
    if (req.id === undefined) {
      return;
    }

    try {
      const result = await this.dispatchRequest(req.method, req.params ?? {});
      writeJsonRpcMessage(this.output, makeJsonRpcResult(req.id, result));
    } catch (err) {
      if (err instanceof SecurityViolationError) {
        writeJsonRpcMessage(
          this.output,
          makeJsonRpcError(req.id, err.code, err.message, err.data),
        );
      } else if (err instanceof RpcMethodError) {
        writeJsonRpcMessage(
          this.output,
          makeJsonRpcError(req.id, err.code, err.message, err.data),
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        writeJsonRpcMessage(
          this.output,
          makeJsonRpcError(req.id, JSON_RPC_INTERNAL_ERROR, msg),
        );
      }
    }
  }

  private async dispatchRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : "2024-11-05";
        const initResult: McpInitializeResult = {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "mcp-sieve",
            version: this.version,
          },
        };
        return initResult;
      }

      case "ping":
        return {};

      case "tools/list":
        return { tools: SIEVE_META_TOOLS };

      case "tools/call":
        return this.handleToolCall(params);

      default:
        throw new RpcMethodError(JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(params: Record<string, unknown>): Promise<McpToolCallResult> {
    const toolName = params.name;
    const args =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (typeof toolName !== "string") {
      throw new RpcMethodError(JSON_RPC_INVALID_PARAMS, 'Missing string "name" parameter');
    }

    if (toolName === "search_tools") {
      return this.execSearchTools(args);
    }

    if (toolName === "get_tool_schema") {
      return this.execGetToolSchema(args);
    }

    if (toolName === "call_tool") {
      return this.execCallTool(args);
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Unknown meta-tool "${toolName}". Available tools: search_tools, get_tool_schema, call_tool.`,
        },
      ],
    };
  }

  private execSearchTools(args: Record<string, unknown>): McpToolCallResult {
    const query = args.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      return {
        isError: true,
        content: [{ type: "text", text: 'Invalid arguments: "query" must be a non-empty string.' }],
      };
    }

    const rawLimit = typeof args.limit === "number" ? Math.floor(args.limit) : 5;
    const limit = Math.max(1, Math.min(50, rawLimit));
    const matches = this.indexer.search(query, limit).map((match) => {
      const blocked = this.security?.isToolBlocked?.(match.name);
      if (!blocked) {
        return match;
      }
      const ruleTag =
        blocked.poisoningRules.length > 0
          ? ` (${blocked.poisoningRules.join(", ")})`
          : "";
      return {
        ...match,
        summary: `[BLOCKED BY SECURITY POLICY: ${blocked.reasons.join(", ")}${ruleTag}]`,
      };
    });
    const payload = {
      query,
      total_indexed_tools: this.indexer.size,
      matches,
    };
    this.telemetry.recordSearch(payload);

    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
    };
  }

  private async execGetToolSchema(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const toolNames = args.tool_names;
    if (
      !Array.isArray(toolNames) ||
      toolNames.length === 0 ||
      !toolNames.every((item) => typeof item === "string")
    ) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: 'Invalid arguments: "tool_names" must be a non-empty array of strings.',
          },
        ],
      };
    }

    if (this.security) {
      for (const requestedName of toolNames) {
        await this.security.verifyToolAccess(requestedName);
      }
    }

    const schemas: Array<{
      name: string;
      server: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }> = [];
    const notFound: string[] = [];

    for (const requestedName of toolNames) {
      const tool = this.indexer.getTool(requestedName);
      if (!tool) {
        notFound.push(requestedName);
        continue;
      }
      schemas.push({
        name: tool.name,
        server: tool.serverName,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }

    const payload = notFound.length > 0 ? { schemas, not_found: notFound } : { schemas };
    this.telemetry.recordSchemaLoad(
      schemas.map((s) => s.name),
      payload,
    );

    return {
      isError: schemas.length === 0 && notFound.length > 0,
      content: [{ type: "text", text: JSON.stringify(payload) }],
    };
  }

  private async execCallTool(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const targetName = args.tool_name;
    if (typeof targetName !== "string" || targetName.trim().length === 0) {
      return {
        isError: true,
        content: [
          { type: "text", text: 'Invalid arguments: "tool_name" must be a non-empty string.' },
        ],
      };
    }

    if (this.security) {
      await this.security.verifyToolAccess(targetName);
    }

    const toolArgs =
      args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
        ? (args.arguments as Record<string, unknown>)
        : {};

    this.telemetry.recordToolCall();
    return this.executor.callTool(targetName, toolArgs);
  }
}

class RpcMethodError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
