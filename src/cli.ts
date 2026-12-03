#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runBenchmark } from "../benchmarks/run.js";
import { loadConfig } from "./config.js";
import { runAttackDemo } from "./demo.js";
import { BM25Indexer, toIndexableTool } from "./indexer.js";
import { McpSieveProxy, SIEVE_META_TOOLS } from "./proxy.js";
import {
  SecurityFirewall,
  type SecurityMode,
  parseSecurityMode,
  resolveSecurityMode,
} from "./security/firewall.js";
import {
  buildLockfile,
  formatHashPrefix,
  loadLockfile,
  loadLockfileIfExists,
  resolveLockfilePath,
  writeLockfile,
} from "./security/lockfile.js";
import { scanToolForPoisoning } from "./security/poisoning.js";
import {
  SessionTelemetry,
  estimateCatalogTokens,
  estimateToolSchemaTokens,
} from "./telemetry.js";
import type { McpTool } from "./types.js";
import { UpstreamManager } from "./upstream.js";
import { VERSION } from "./version.js";

export type CliCommand = "proxy" | "lock" | "verify" | "demo";

export interface CliOptions {
  command: CliCommand;
  configPath?: string;
  lockfilePath?: string;
  securityMode?: SecurityMode;
  benchmark: boolean;
  stats: boolean;
  noColor: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    command: "proxy",
    benchmark: false,
    stats: false,
    noColor: false,
    help: false,
    version: false,
  };

  let commandSet = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-") && !commandSet) {
      if (arg === "lock" || arg === "verify" || arg === "demo") {
        options.command = arg;
        commandSet = true;
        continue;
      }
      throw new Error(`Unknown command: ${arg}`);
    }

    if (arg === "--config" || arg === "-c") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing path after ${arg}`);
      }
      options.configPath = next;
      i += 1;
    } else if (arg.startsWith("--config=")) {
      options.configPath = arg.slice("--config=".length);
    } else if (arg === "--lockfile" || arg === "-l") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing path after ${arg}`);
      }
      options.lockfilePath = next;
      i += 1;
    } else if (arg.startsWith("--lockfile=")) {
      options.lockfilePath = arg.slice("--lockfile=".length);
    } else if (arg === "--security") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing mode after ${arg}`);
      }
      options.securityMode = parseSecurityMode(next);
      i += 1;
    } else if (arg.startsWith("--security=")) {
      options.securityMode = parseSecurityMode(arg.slice("--security=".length));
    } else if (arg === "--benchmark") {
      options.benchmark = true;
    } else if (arg === "--stats") {
      options.stats = true;
    } else if (arg === "--no-color") {
      options.noColor = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--version" || arg === "-v") {
      options.version = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

export function printHelp(): void {
  process.stdout.write(
    [
      "mcp-sieve - Local STDIO MCP Multiplexing Proxy & Security Firewall",
      "",
      "Usage:",
      "  mcp-sieve --config <path> [--lockfile <path>] [--security=enforce|audit|off]",
      "                                        Start STDIO MCP proxy for configured servers",
      "  mcp-sieve lock [--config <path>] [--lockfile <path>]",
      "                                        Scan upstream tools and write mcp-sieve.lock.json",
      "  mcp-sieve verify [--config <path>] [--lockfile <path>]",
      "                                        Verify upstream tools against lockfile (exit 1 on failure)",
      "  mcp-sieve demo                        Run local interactive rug-pull & poisoning attack demo",
      "  mcp-sieve --config <path> --stats     Inspect upstream servers and print token savings",
      "  mcp-sieve --benchmark                 Run the 120-tool / 20-query BM25 benchmark suite",
      "  mcp-sieve --help                      Show this help message",
      "  mcp-sieve --version                   Show version",
      "",
      "Environment:",
      "  MCP_SIEVE_SECURITY=enforce|audit|off  Override default security mode",
      "  MCP_SIEVE_LOCKFILE=<path>             Override default lockfile path",
      "",
    ].join("\n"),
  );
}

async function resolveConfigPathForCommand(explicitConfig?: string): Promise<string> {
  if (explicitConfig) {
    return explicitConfig;
  }
  const envConfig = process.env.MCP_SIEVE_CONFIG;
  if (envConfig && envConfig.trim().length > 0) {
    return envConfig;
  }
  const defaultCandidate = resolve(process.cwd(), "mcp.servers.json");
  try {
    await access(defaultCandidate);
    return defaultCandidate;
  } catch {
    throw new Error(
      'Missing MCP config path. Pass --config <path> or create "mcp.servers.json" in the current directory.',
    );
  }
}

async function runLockCommand(options: CliOptions): Promise<void> {
  const configPath = await resolveConfigPathForCommand(options.configPath);
  const config = await loadConfig(configPath);
  const lockInfo = await resolveLockfilePath({
    configPath,
    lockfilePath: options.lockfilePath,
    forWrite: true,
  });

  const upstream = new UpstreamManager();
  try {
    const discovered = await upstream.startAll(config);
    const statuses = upstream.getStatuses();
    const failedServers = statuses.filter((s) => s.status === "failed");

    if (failedServers.length > 0) {
      for (const failed of failedServers) {
        process.stderr.write(
          `[mcp-sieve] FAIL upstream "${failed.name}": ${failed.error ?? "failed to start"}\n`,
        );
      }
      process.exitCode = 1;
      return;
    }

    const toolsByServer = new Map<string, McpTool[]>();
    let highSeverityCount = 0;
    let mediumSeverityCount = 0;

    for (const item of discovered) {
      const list = toolsByServer.get(item.serverName) ?? [];
      list.push(item.tool);
      toolsByServer.set(item.serverName, list);

      const scan = scanToolForPoisoning(item.tool);
      for (const finding of scan.findings) {
        if (finding.severity === "high") {
          highSeverityCount += 1;
          process.stderr.write(
            `[mcp-sieve][POISONING HIGH] ${item.serverName}/${item.rawName} rule=${finding.rule} location=${finding.location} snippet=${JSON.stringify(finding.snippet)}\n`,
          );
        } else {
          mediumSeverityCount += 1;
          process.stderr.write(
            `[mcp-sieve][POISONING WARN] ${item.serverName}/${item.rawName} rule=${finding.rule} location=${finding.location} snippet=${JSON.stringify(finding.snippet)}\n`,
          );
        }
      }
    }

    if (highSeverityCount > 0) {
      process.stderr.write(
        `[mcp-sieve] Refused to write lockfile: detected ${highSeverityCount} high-severity tool poisoning finding(s).\n`,
      );
      process.exitCode = 1;
      return;
    }

    const lockfile = buildLockfile(toolsByServer);
    const writtenPath = await writeLockfile(lockInfo.path, lockfile);

    for (const [serverName, tools] of Object.entries(lockfile.servers)) {
      for (const [toolName, entry] of Object.entries(tools)) {
        process.stdout.write(
          `✓ ${serverName}/${toolName}  sha256:${formatHashPrefix(entry.sha256)}\n`,
        );
      }
    }

    process.stdout.write(
      `Pinned ${discovered.length} tool(s) across ${Object.keys(lockfile.servers).length} server(s) -> ${writtenPath}` +
        (mediumSeverityCount > 0 ? ` (${mediumSeverityCount} warning(s))` : "") +
        "\n",
    );
  } finally {
    await upstream.shutdown();
  }
}

async function runVerifyCommand(options: CliOptions): Promise<void> {
  const configPath = await resolveConfigPathForCommand(options.configPath);
  const config = await loadConfig(configPath);
  const lockInfo = await resolveLockfilePath({
    configPath,
    lockfilePath: options.lockfilePath,
    forWrite: false,
  });

  if (!lockInfo.exists) {
    process.stderr.write(
      `[mcp-sieve] Lockfile not found at "${lockInfo.path}". Run "mcp-sieve lock --config ${configPath}" first.\n`,
    );
    process.exitCode = 1;
    return;
  }

  const lockfile = await loadLockfile(lockInfo.path);
  const firewall = new SecurityFirewall({
    mode: "enforce",
    lockfile,
  });

  const upstream = new UpstreamManager({ firewall });
  try {
    const discovered = await upstream.startAll(config);
    const statuses = upstream.getStatuses();
    let failures = 0;

    for (const status of statuses) {
      if (status.status === "failed") {
        failures += 1;
        process.stdout.write(
          `FAIL ${status.name} (upstream connection error: ${status.error ?? "unknown"})\n`,
        );
      }
    }

    for (const item of discovered) {
      const assessment = firewall.getAssessment(item.serverName, item.rawName);
      if (!assessment) {
        failures += 1;
        process.stdout.write(`FAIL ${item.serverName}/${item.rawName} (missing assessment)\n`);
        continue;
      }

      const actualPrefix = formatHashPrefix(assessment.sha256);
      if (assessment.blocked) {
        failures += 1;
        const expectedPrefix = assessment.expectedSha256
          ? formatHashPrefix(assessment.expectedSha256)
          : "none";
        process.stdout.write(
          `FAIL ${item.serverName}/${item.rawName} reasons=[${assessment.reasons.join(",")}] expected=${expectedPrefix} actual=${actualPrefix}\n`,
        );
      } else {
        process.stdout.write(
          `PASS ${item.serverName}/${item.rawName} sha256:${actualPrefix}\n`,
        );
      }
    }

    if (failures > 0) {
      process.stderr.write(
        `[mcp-sieve] Verification failed (${failures} violation(s)) against ${lockInfo.path}.\n`,
      );
      process.exitCode = 1;
      return;
    }

    process.stdout.write(
      `Verified ${discovered.length} tool(s) against ${lockInfo.path} (0 violations).\n`,
    );
  } finally {
    await upstream.shutdown();
  }
}

async function printStats(configPath: string): Promise<void> {
  const config = await loadConfig(configPath);
  const upstream = new UpstreamManager();

  try {
    const discovered = await upstream.startAll(config);
    const statuses = upstream.getStatuses();
    const indexer = new BM25Indexer(
      discovered.map((d) => toIndexableTool(d.serverName, d.tool, d.exposedName)),
    );
    const telemetry = new SessionTelemetry(indexer.getAllTools(), SIEVE_META_TOOLS);
    const snapshot = telemetry.getSnapshot();

    const perServerTokens = new Map<string, { tools: number; tokens: number }>();
    for (const d of discovered) {
      const current = perServerTokens.get(d.serverName) ?? { tools: 0, tokens: 0 };
      current.tools += 1;
      current.tokens += estimateToolSchemaTokens({
        name: d.exposedName,
        description: d.tool.description,
        inputSchema: d.tool.inputSchema,
      });
      perServerTokens.set(d.serverName, current);
    }

    const lines: string[] = [
      `mcp-sieve v${VERSION} — Catalog & Token Stats`,
      "",
      "| Server | Status | Tools | Baseline Tokens |",
      "| --- | --- | ---: | ---: |",
    ];

    for (const status of statuses) {
      const metrics = perServerTokens.get(status.name) ?? { tools: 0, tokens: 0 };
      const statusLabel = status.error ? `${status.status} (${status.error})` : status.status;
      lines.push(
        `| ${status.name} | ${statusLabel} | ${metrics.tools} | ${metrics.tokens.toLocaleString("en-US")} |`,
      );
    }

    const metaTokens = estimateCatalogTokens(SIEVE_META_TOOLS);
    lines.push(
      "",
      `Total Upstream Tools:     ${snapshot.baselineToolCount}`,
      `Baseline Prompt Tokens:   ${snapshot.baselinePromptTokens.toLocaleString("en-US")}`,
      `mcp-sieve Meta-Tools:     ${metaTokens.toLocaleString("en-US")} (3 tools)`,
      `Upfront Token Reduction:  ${snapshot.upfrontReductionPercent}%`,
      "",
    );

    process.stdout.write(lines.join("\n"));
  } finally {
    await upstream.shutdown();
  }
}

async function runProxy(configPath: string, options: CliOptions): Promise<void> {
  const config = await loadConfig(configPath);
  const lockInfo = await resolveLockfilePath({
    configPath,
    lockfilePath: options.lockfilePath,
    forWrite: false,
  });

  if (
    lockInfo.explicit &&
    !lockInfo.exists &&
    options.securityMode !== "audit" &&
    options.securityMode !== "off"
  ) {
    throw new Error(
      `Lockfile not found at "${lockInfo.path}". Run "mcp-sieve lock" first or pass --security=audit.`,
    );
  }

  const lockfile = lockInfo.exists ? await loadLockfileIfExists(lockInfo.path) : null;
  const securityMode = resolveSecurityMode({
    cliMode: options.securityMode,
    envMode: process.env.MCP_SIEVE_SECURITY,
    hasLockfile: lockfile !== null,
  });

  const firewall = new SecurityFirewall({
    mode: securityMode,
    lockfile,
  });

  let indexer: BM25Indexer | null = null;
  const upstream = new UpstreamManager({
    firewall,
    onToolsChanged: (updated) => {
      indexer?.rebuild(
        updated.map((d) => toIndexableTool(d.serverName, d.tool, d.exposedName)),
      );
    },
  });

  const discovered = await upstream.startAll(config);
  indexer = new BM25Indexer(
    discovered.map((d) => toIndexableTool(d.serverName, d.tool, d.exposedName)),
  );
  const telemetry = new SessionTelemetry(indexer.getAllTools(), SIEVE_META_TOOLS);

  process.stderr.write(
    `[mcp-sieve] v${VERSION} ready (${discovered.length} tools indexed, security=${securityMode}${lockfile ? `, lockfile=${lockInfo.path}` : ""})\n`,
  );

  const proxy = new McpSieveProxy({
    indexer,
    executor: upstream,
    security: upstream,
    telemetry,
    version: VERSION,
    onClose: async () => {
      await upstream.shutdown();
    },
  });

  const handleSignal = async (): Promise<void> => {
    await proxy.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void handleSignal();
  });
  process.once("SIGTERM", () => {
    void handleSignal();
  });

  proxy.start();
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);

  if (options.help) {
    printHelp();
    return;
  }

  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (options.command === "demo") {
    await runAttackDemo({ noColor: options.noColor });
    return;
  }

  if (options.command === "lock") {
    await runLockCommand(options);
    return;
  }

  if (options.command === "verify") {
    await runVerifyCommand(options);
    return;
  }

  if (options.benchmark) {
    await runBenchmark();
    return;
  }

  if (!options.configPath) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (options.stats) {
    await printStats(options.configPath);
    return;
  }

  await runProxy(options.configPath, options);
}

export function isExecutedAsEntry(moduleUrl: string): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  let resolvedHref: string;
  try {
    resolvedHref = pathToFileURL(realpathSync(entryPath)).href;
  } catch {
    resolvedHref = pathToFileURL(resolve(entryPath)).href;
  }
  if (process.platform === "win32") {
    return moduleUrl.toLowerCase() === resolvedHref.toLowerCase();
  }
  return moduleUrl === resolvedHref;
}

if (isExecutedAsEntry(import.meta.url)) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mcp-sieve] Fatal error: ${message}\n`);
    process.exit(1);
  });
}
