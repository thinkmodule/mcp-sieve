import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface McpServerEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  disabled?: boolean;
  timeoutMs?: number;
}

export interface McpSieveConfig {
  mcpServers: Record<string, McpServerEntry>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Loads and validates a standard `mcpServers` JSON configuration file
 * compatible with Claude Desktop, Cursor, and Antigravity.
 */
export async function loadConfig(configPath: string): Promise<McpSieveConfig> {
  const resolvedPath = resolve(configPath);
  let rawContent: string;
  try {
    rawContent = await readFile(resolvedPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read MCP config at "${resolvedPath}": ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in MCP config "${resolvedPath}": ${message}`);
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
    throw new Error(
      `Invalid MCP config "${resolvedPath}": expected a top-level "mcpServers" object.`,
    );
  }

  const servers: Record<string, McpServerEntry> = {};

  for (const [serverName, rawEntry] of Object.entries(parsed.mcpServers)) {
    if (!isPlainObject(rawEntry)) {
      throw new Error(`Invalid server entry "${serverName}": expected an object.`);
    }

    const disabled = rawEntry.disabled === true;
    if (typeof rawEntry.command !== "string" || rawEntry.command.trim().length === 0) {
      if (disabled) {
        continue;
      }
      throw new Error(
        `Invalid server entry "${serverName}": "command" must be a non-empty string.`,
      );
    }

    let args: string[] | undefined;
    if (rawEntry.args !== undefined) {
      if (!Array.isArray(rawEntry.args) || !rawEntry.args.every((a) => typeof a === "string")) {
        throw new Error(
          `Invalid server entry "${serverName}": "args" must be an array of strings.`,
        );
      }
      args = rawEntry.args;
    }

    let env: Record<string, string> | undefined;
    if (rawEntry.env !== undefined) {
      if (!isPlainObject(rawEntry.env)) {
        throw new Error(`Invalid server entry "${serverName}": "env" must be an object.`);
      }
      env = {};
      for (const [key, val] of Object.entries(rawEntry.env)) {
        if (typeof val !== "string") {
          throw new Error(
            `Invalid server entry "${serverName}": env var "${key}" must be a string.`,
          );
        }
        env[key] = val;
      }
    }

    let cwd: string | undefined;
    if (rawEntry.cwd !== undefined) {
      if (typeof rawEntry.cwd !== "string" || rawEntry.cwd.trim().length === 0) {
        throw new Error(`Invalid server entry "${serverName}": "cwd" must be a non-empty string.`);
      }
      cwd = rawEntry.cwd;
    }

    let timeoutMs: number | undefined;
    if (rawEntry.timeoutMs !== undefined) {
      if (typeof rawEntry.timeoutMs !== "number" || rawEntry.timeoutMs <= 0) {
        throw new Error(
          `Invalid server entry "${serverName}": "timeoutMs" must be a positive number.`,
        );
      }
      timeoutMs = rawEntry.timeoutMs;
    }

    servers[serverName] = {
      command: rawEntry.command,
      args,
      env,
      cwd,
      disabled,
      timeoutMs,
    };
  }

  return { mcpServers: servers };
}
