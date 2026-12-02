#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { BM25Indexer, toIndexableTool } from "./indexer.js";
import { McpSieveProxy, SIEVE_META_TOOLS } from "./proxy.js";
import { SessionTelemetry, estimateCatalogTokens, estimateToolSchemaTokens } from "./telemetry.js";
import { UpstreamManager } from "./upstream.js";
import { runBenchmark } from "../benchmarks/run.js";

const VERSION = "0.1.0";

interface CliOptions {
  configPath?: string;
  benchmark: boolean;
  stats: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    benchmark: false,
    stats: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config" || arg === "-c") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing path after ${arg}`);
      }
      options.configPath = next;
      i += 1;
    } else if (arg.startsWith("--config=")) {
      options.configPath = arg.slice("--config=".length);
    } else if (arg === "--benchmark") {
      options.benchmark = true;
    } else if (arg === "--stats") {
      options.stats = true;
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

function printHelp(): void {
  process.stdout.write(
    [
      "mcp-sieve - Local STDIO MCP Multiplexing Proxy",
      "",
      "Usage:",
      "  mcp-sieve --config <path>          Start STDIO MCP proxy for configured servers",
      "  mcp-sieve --config <path> --stats  Inspect upstream servers and print token savings",
      "  mcp-sieve --benchmark              Run the 120-tool / 20-query BM25 benchmark suite",
      "  mcp-sieve --help                   Show this help message",
      "  mcp-sieve --version                Show version",
      "",
    ].join("\n"),
  );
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

async function runProxy(configPath: string): Promise<void> {
  const config = await loadConfig(configPath);
  const upstream = new UpstreamManager();
  const discovered = await upstream.startAll(config);
  const indexer = new BM25Indexer(
    discovered.map((d) => toIndexableTool(d.serverName, d.tool, d.exposedName)),
  );
  const telemetry = new SessionTelemetry(indexer.getAllTools(), SIEVE_META_TOOLS);

  const proxy = new McpSieveProxy({
    indexer,
    executor: upstream,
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

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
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

  await runProxy(options.configPath);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[mcp-sieve] Fatal error: ${message}\n`);
  process.exit(1);
});
