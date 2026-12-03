import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { McpTool } from "../types.js";

export const LOCKFILE_VERSION = 1;
export const DEFAULT_LOCKFILE_FILENAME = "mcp-sieve.lock.json";
export const HASH_PREFIX_LENGTH = 12;

export interface LockedToolEntry {
  sha256: string;
  pinnedAt: string;
}

export interface McpSieveLockfile {
  version: number;
  generatedAt: string;
  servers: Record<string, Record<string, LockedToolEntry>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isOmittedObjectValue(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function canonicalizeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const serialized = (value as { toJSON: () => unknown }).toJSON();
    return canonicalizeValue(serialized);
  }

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (const item of value) {
          items.push(isOmittedObjectValue(item) ? "null" : canonicalizeValue(item));
        }
        return `[${items.join(",")}]`;
      }

      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort(compareCodeUnits);
      const entries: string[] = [];
      for (const key of keys) {
        const propVal = obj[key];
        if (isOmittedObjectValue(propVal)) {
          continue;
        }
        entries.push(`${JSON.stringify(key)}:${canonicalizeValue(propVal)}`);
      }
      return `{${entries.join(",")}}`;
    }
    default:
      return "null";
  }
}

/**
 * Produces deterministic RFC 8785-style canonical JSON with recursive UTF-16
 * code-unit key sorting and zero insignificant whitespace.
 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeValue(value);
}

/**
 * Normalizes an MCP tool definition to its canonical hashable shape.
 */
export function normalizeToolForHash(
  tool: Pick<McpTool, "name" | "description" | "inputSchema">,
): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema:
      tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: "object", properties: {} },
  };
}

/**
 * Computes the SHA-256 hex digest over the canonical JSON representation of
 * `{ name, description, inputSchema }` using built-in `node:crypto`.
 */
export function computeToolHash(
  tool: Pick<McpTool, "name" | "description" | "inputSchema">,
): string {
  const canonical = canonicalizeJson(normalizeToolForHash(tool));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Returns a short, consistent hash prefix for security logs and JSON-RPC errors.
 */
export function formatHashPrefix(sha256: string, length = HASH_PREFIX_LENGTH): string {
  return sha256.slice(0, length);
}

/**
 * Constructs a sorted, versioned `McpSieveLockfile` object from discovered server tools.
 */
export function buildLockfile(
  toolsByServer: ReadonlyMap<string, ReadonlyArray<McpTool>> | Record<string, ReadonlyArray<McpTool>>,
  now: Date = new Date(),
): McpSieveLockfile {
  const timestamp = now.toISOString();
  const entries =
    toolsByServer instanceof Map
      ? Array.from(toolsByServer.entries())
      : Object.entries(toolsByServer);

  entries.sort(([a], [b]) => compareCodeUnits(a, b));

  const servers: Record<string, Record<string, LockedToolEntry>> = {};
  for (const [serverName, tools] of entries) {
    const sortedTools = [...tools].sort((a, b) => compareCodeUnits(a.name, b.name));
    const toolMap: Record<string, LockedToolEntry> = {};
    for (const tool of sortedTools) {
      toolMap[tool.name] = {
        sha256: computeToolHash(tool),
        pinnedAt: timestamp,
      };
    }
    servers[serverName] = toolMap;
  }

  return {
    version: LOCKFILE_VERSION,
    generatedAt: timestamp,
    servers,
  };
}

/**
 * Parses and validates a `mcp-sieve.lock.json` payload.
 */
export function parseLockfile(rawContent: string, sourceLabel = DEFAULT_LOCKFILE_FILENAME): McpSieveLockfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in lockfile "${sourceLabel}": ${message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid lockfile "${sourceLabel}": expected top-level JSON object.`);
  }

  if (parsed.version !== LOCKFILE_VERSION) {
    throw new Error(
      `Unsupported lockfile version in "${sourceLabel}": expected ${LOCKFILE_VERSION}, got ${String(parsed.version)}.`,
    );
  }

  if (typeof parsed.generatedAt !== "string" || parsed.generatedAt.trim().length === 0) {
    throw new Error(`Invalid lockfile "${sourceLabel}": missing "generatedAt" timestamp.`);
  }

  if (!isPlainObject(parsed.servers)) {
    throw new Error(`Invalid lockfile "${sourceLabel}": expected "servers" object.`);
  }

  const servers: Record<string, Record<string, LockedToolEntry>> = {};
  const serverNames = Object.keys(parsed.servers).sort(compareCodeUnits);

  for (const serverName of serverNames) {
    const rawServerTools = parsed.servers[serverName];
    if (!isPlainObject(rawServerTools)) {
      throw new Error(
        `Invalid lockfile "${sourceLabel}": server "${serverName}" must map to an object of tools.`,
      );
    }

    const toolMap: Record<string, LockedToolEntry> = {};
    const toolNames = Object.keys(rawServerTools).sort(compareCodeUnits);
    for (const toolName of toolNames) {
      const entry = rawServerTools[toolName];
      if (!isPlainObject(entry)) {
        throw new Error(
          `Invalid lockfile "${sourceLabel}": entry "${serverName}/${toolName}" must be an object.`,
        );
      }
      if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
        throw new Error(
          `Invalid lockfile "${sourceLabel}": entry "${serverName}/${toolName}" has invalid sha256.`,
        );
      }
      if (typeof entry.pinnedAt !== "string" || entry.pinnedAt.trim().length === 0) {
        throw new Error(
          `Invalid lockfile "${sourceLabel}": entry "${serverName}/${toolName}" has invalid pinnedAt.`,
        );
      }
      toolMap[toolName] = {
        sha256: entry.sha256.toLowerCase(),
        pinnedAt: entry.pinnedAt,
      };
    }

    servers[serverName] = toolMap;
  }

  return {
    version: LOCKFILE_VERSION,
    generatedAt: parsed.generatedAt,
    servers,
  };
}

/**
 * Loads and validates an existing lockfile; throws if missing or invalid.
 */
export async function loadLockfile(lockfilePath: string): Promise<McpSieveLockfile> {
  const resolved = resolve(lockfilePath);
  const content = await readFile(resolved, "utf8");
  return parseLockfile(content, resolved);
}

/**
 * Loads a lockfile if present, returning `null` when the file does not exist.
 * Malformed lockfiles still throw so corruption cannot silently disable enforcement.
 */
export async function loadLockfileIfExists(lockfilePath: string): Promise<McpSieveLockfile | null> {
  const resolved = resolve(lockfilePath);
  try {
    const content = await readFile(resolved, "utf8");
    return parseLockfile(content, resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Writes a `McpSieveLockfile` deterministically with 2-space indentation.
 */
export async function writeLockfile(
  lockfilePath: string,
  lockfile: McpSieveLockfile,
): Promise<string> {
  const resolved = resolve(lockfilePath);
  const sortedServers: Record<string, Record<string, LockedToolEntry>> = {};

  for (const serverName of Object.keys(lockfile.servers).sort(compareCodeUnits)) {
    const rawTools = lockfile.servers[serverName] ?? {};
    const sortedTools: Record<string, LockedToolEntry> = {};
    for (const toolName of Object.keys(rawTools).sort(compareCodeUnits)) {
      sortedTools[toolName] = rawTools[toolName]!;
    }
    sortedServers[serverName] = sortedTools;
  }

  const normalized: McpSieveLockfile = {
    version: lockfile.version,
    generatedAt: lockfile.generatedAt,
    servers: sortedServers,
  };

  await writeFile(resolved, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  return resolved;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface ResolveLockfileOptions {
  configPath?: string;
  lockfilePath?: string;
  forWrite?: boolean;
}

/**
 * Resolves the active lockfile path:
 * - Explicit `--lockfile` or `MCP_SIEVE_LOCKFILE` always wins.
 * - For writes (`lock`), defaults next to `--config` (or cwd).
 * - For reads (`verify` / proxy), checks next to `--config` first, then cwd.
 */
export async function resolveLockfilePath(
  options: ResolveLockfileOptions,
): Promise<{ path: string; explicit: boolean; exists: boolean }> {
  const explicitPath = options.lockfilePath ?? process.env.MCP_SIEVE_LOCKFILE;
  if (explicitPath) {
    const resolved = resolve(explicitPath);
    return {
      path: resolved,
      explicit: true,
      exists: await fileExists(resolved),
    };
  }

  const configDirCandidate = options.configPath
    ? join(dirname(resolve(options.configPath)), DEFAULT_LOCKFILE_FILENAME)
    : null;
  const cwdCandidate = join(process.cwd(), DEFAULT_LOCKFILE_FILENAME);

  if (options.forWrite) {
    const target = configDirCandidate ?? cwdCandidate;
    return {
      path: target,
      explicit: false,
      exists: await fileExists(target),
    };
  }

  if (configDirCandidate && (await fileExists(configDirCandidate))) {
    return {
      path: configDirCandidate,
      explicit: false,
      exists: true,
    };
  }

  if (await fileExists(cwdCandidate)) {
    return {
      path: cwdCandidate,
      explicit: false,
      exists: true,
    };
  }

  return {
    path: configDirCandidate ?? cwdCandidate,
    explicit: false,
    exists: false,
  };
}
