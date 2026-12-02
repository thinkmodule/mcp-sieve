import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerEntry, McpSieveConfig } from "./config.js";
import { attachLineReader, writeJsonRpcMessage } from "./jsonrpc.js";
import type {
  JsonRpcResponse,
  McpInitializeResult,
  McpTool,
  McpToolCallResult,
  UpstreamServerStatus,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MCP_PROTOCOL_VERSION = "2024-11-05";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface DiscoveredUpstreamTool {
  serverName: string;
  exposedName: string;
  rawName: string;
  tool: McpTool;
}

/**
 * Quotes an argument for cmd.exe /c fallback on Windows when spawning .cmd shims.
 */
function quoteWindowsArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:=+@\\-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function spawnUpstreamProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    cwd,
    windowsHide: true,
  });
}

function spawnViaWindowsCmd(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): ChildProcessWithoutNullStreams {
  const commandLine = [command, ...args].map(quoteWindowsArg).join(" ");
  return spawn("cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    cwd,
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
}

/**
 * Manages a single upstream STDIO MCP server child process.
 */
class UpstreamConnection {
  readonly name: string;
  private readonly entry: McpServerEntry;
  private readonly timeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private detachReader: (() => void) | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;

  tools: McpTool[] = [];
  status: UpstreamServerStatus;

  constructor(name: string, entry: McpServerEntry) {
    this.name = name;
    this.entry = entry;
    this.timeoutMs = entry.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.status = { name, status: "stopped", toolCount: 0 };
  }

  async connect(): Promise<void> {
    const args = this.entry.args ?? [];
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.entry.env };

    try {
      await this.startProcess(this.entry.command, args, env, false);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "ENOENT" || code === "EINVAL")) {
        await this.startProcess(this.entry.command, args, env, true);
      } else {
        throw err;
      }
    }

    await this.request<McpInitializeResult>("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "mcp-sieve", version: "0.1.0" },
    });

    this.notify("notifications/initialized", {});
    this.tools = await this.fetchAllTools();
    this.status = {
      name: this.name,
      status: "ready",
      toolCount: this.tools.length,
    };
  }

  private async startProcess(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    useWindowsCmd: boolean,
  ): Promise<void> {
    const child = useWindowsCmd
      ? spawnViaWindowsCmd(command, args, env, this.entry.cwd)
      : spawnUpstreamProcess(command, args, env, this.entry.cwd);

    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.off("error", onError);
        resolve();
      };
      const onError = (err: Error): void => {
        child.off("spawn", onSpawn);
        reject(err);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    this.child = child;
    this.closed = false;

    this.detachReader = attachLineReader(child.stdout, {
      onLine: (line) => this.handleStdoutLine(line),
      onClose: () => this.handleProcessExit("stdout closed"),
      onError: (err) => this.handleProcessExit(`stdout error: ${err.message}`),
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const trimmed = chunk.trim();
      if (trimmed.length > 0) {
        process.stderr.write(`[mcp-sieve:${this.name}] ${trimmed}\n`);
      }
    });

    child.on("exit", (code, signal) => {
      this.handleProcessExit(
        `process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
    });

    child.on("error", (err) => {
      this.handleProcessExit(`process error: ${err.message}`);
    });
  }

  private handleStdoutLine(line: string): void {
    let parsed: JsonRpcResponse;
    try {
      parsed = JSON.parse(line) as JsonRpcResponse;
    } catch {
      process.stderr.write(`[mcp-sieve:${this.name}] Ignoring non-JSON stdout: ${line}\n`);
      return;
    }

    if (typeof parsed.id !== "number") {
      return;
    }

    const entry = this.pending.get(parsed.id);
    if (!entry) {
      return;
    }

    clearTimeout(entry.timer);
    this.pending.delete(parsed.id);

    if (parsed.error) {
      entry.reject(new Error(`RPC error ${parsed.error.code}: ${parsed.error.message}`));
    } else {
      entry.resolve(parsed.result);
    }
  }

  private handleProcessExit(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.detachReader?.();
    this.detachReader = null;

    if (this.status.status === "ready") {
      this.status = {
        name: this.name,
        status: "failed",
        toolCount: this.tools.length,
        error: reason,
      };
    }

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Upstream "${this.name}" disconnected: ${reason}`));
      this.pending.delete(id);
    }
  }

  private async fetchAllTools(): Promise<McpTool[]> {
    const allTools: McpTool[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    do {
      const params = cursor ? { cursor } : {};
      const res = await this.request<{ tools?: McpTool[]; nextCursor?: string }>(
        "tools/list",
        params,
      );
      if (Array.isArray(res?.tools)) {
        for (const tool of res.tools) {
          if (tool && typeof tool.name === "string") {
            allTools.push({
              name: tool.name,
              description: tool.description,
              inputSchema:
                tool.inputSchema && typeof tool.inputSchema === "object"
                  ? tool.inputSchema
                  : { type: "object", properties: {} },
            });
          }
        }
      }
      if (res?.nextCursor && !seenCursors.has(res.nextCursor)) {
        seenCursors.add(res.nextCursor);
        cursor = res.nextCursor;
      } else {
        cursor = undefined;
      }
    } while (cursor);

    return allTools;
  }

  async callTool(rawName: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (this.closed || !this.child) {
      throw new Error(`Upstream server "${this.name}" is not running.`);
    }
    const result = await this.request<McpToolCallResult>("tools/call", {
      name: rawName,
      arguments: args,
    });
    if (!result || !Array.isArray(result.content)) {
      return {
        content: [{ type: "text", text: JSON.stringify(result ?? null) }],
      };
    }
    return result;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.closed) {
      return;
    }
    writeJsonRpcMessage(this.child.stdin, {
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  private request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (!this.child || this.closed) {
      return Promise.reject(new Error(`Upstream server "${this.name}" is not connected.`));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Upstream "${this.name}" timed out on ${method} (${this.timeoutMs}ms)`));
      }, this.timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      writeJsonRpcMessage(this.child!.stdin, {
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.detachReader?.();
    this.detachReader = null;

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Upstream "${this.name}" shutting down`));
      this.pending.delete(id);
    }

    const child = this.child;
    this.child = null;
    if (!child) {
      this.status = { ...this.status, status: "stopped" };
      return;
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }

      const forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      }, 1500);

      child.once("exit", () => {
        clearTimeout(forceKillTimer);
        resolve();
      });

      try {
        child.stdin.end();
        child.kill("SIGTERM");
      } catch {
        clearTimeout(forceKillTimer);
        resolve();
      }
    });

    this.status = { ...this.status, status: "stopped" };
  }
}

/**
 * Coordinates all configured upstream STDIO MCP servers with error isolation,
 * collision-safe tool naming, transparent call routing, and graceful shutdown.
 */
export class UpstreamManager {
  private readonly connections = new Map<string, UpstreamConnection>();
  private readonly routeTable = new Map<string, { serverName: string; rawName: string }>();
  private readonly statuses: UpstreamServerStatus[] = [];

  async startAll(config: McpSieveConfig): Promise<DiscoveredUpstreamTool[]> {
    const entries = Object.entries(config.mcpServers).filter(([, entry]) => entry.disabled !== true);
    const results = await Promise.all(
      entries.map(async ([serverName, entry]) => {
        const conn = new UpstreamConnection(serverName, entry);
        try {
          await conn.connect();
          this.connections.set(serverName, conn);
          return { serverName, conn, error: undefined };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await conn.shutdown().catch(() => undefined);
          process.stderr.write(
            `[mcp-sieve] Failed to start upstream "${serverName}": ${message}\n`,
          );
          return { serverName, conn, error: message };
        }
      }),
    );

    const rawCounts = new Map<string, number>();
    for (const item of results) {
      if (!item.error) {
        for (const tool of item.conn.tools) {
          rawCounts.set(tool.name, (rawCounts.get(tool.name) ?? 0) + 1);
        }
      }
    }

    const discovered: DiscoveredUpstreamTool[] = [];
    this.routeTable.clear();
    this.statuses.length = 0;

    for (const item of results) {
      if (item.error) {
        this.statuses.push({
          name: item.serverName,
          status: "failed",
          toolCount: 0,
          error: item.error,
        });
        continue;
      }

      this.statuses.push(item.conn.status);
      for (const tool of item.conn.tools) {
        const hasCollision = (rawCounts.get(tool.name) ?? 0) > 1;
        const exposedName = hasCollision ? `${item.serverName}__${tool.name}` : tool.name;

        this.routeTable.set(exposedName, {
          serverName: item.serverName,
          rawName: tool.name,
        });

        // Also register explicit server__tool alias when unique so callers can address either.
        if (!hasCollision) {
          this.routeTable.set(`${item.serverName}__${tool.name}`, {
            serverName: item.serverName,
            rawName: tool.name,
          });
        }

        discovered.push({
          serverName: item.serverName,
          exposedName,
          rawName: tool.name,
          tool,
        });
      }
    }

    return discovered;
  }

  getStatuses(): UpstreamServerStatus[] {
    return this.statuses.map((s) => ({ ...s }));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const route = this.routeTable.get(toolName);
    if (!route) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Unknown tool "${toolName}". Run search_tools to discover available tools.`,
          },
        ],
      };
    }

    const conn = this.connections.get(route.serverName);
    if (!conn) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Upstream server "${route.serverName}" for tool "${toolName}" is unavailable.`,
          },
        ],
      };
    }

    try {
      return await conn.callTool(route.rawName, args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Upstream tool "${toolName}" (${route.serverName}) failed: ${message}`,
          },
        ],
      };
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      Array.from(this.connections.values()).map((conn) => conn.shutdown()),
    );
    this.connections.clear();
  }
}
