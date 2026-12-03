#!/usr/bin/env node
export { isExecutedAsEntry, parseArgs, printHelp, runCli } from "./cli.js";
export { loadConfig, type McpServerEntry, type McpSieveConfig } from "./config.js";
export { runAttackDemo, type RunAttackDemoOptions } from "./demo.js";
export {
  BM25Indexer,
  extractParameterKeys,
  summarizeDescription,
  toIndexableTool,
  tokenize,
  type IndexableToolInput,
} from "./indexer.js";
export {
  JSON_RPC_INTERNAL_ERROR,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_PARSE_ERROR,
  JSON_RPC_SECURITY_ERROR,
  attachLineReader,
  makeJsonRpcError,
  makeJsonRpcResult,
  writeJsonRpcMessage,
} from "./jsonrpc.js";
export {
  McpSieveProxy,
  SIEVE_META_TOOLS,
  type McpSieveProxyOptions,
  type ToolExecutor,
  type ToolSecurityGuard,
} from "./proxy.js";
export {
  SecurityFirewall,
  SecurityViolationError,
  formatViolationMessage,
  parseSecurityMode,
  resolveSecurityMode,
  type SecurityFirewallOptions,
  type SecurityMode,
  type SecurityViolationData,
  type ServerVerificationReport,
  type ToolSecurityAssessment,
  type ToolSecurityReason,
} from "./security/firewall.js";
export {
  DEFAULT_LOCKFILE_FILENAME,
  HASH_PREFIX_LENGTH,
  LOCKFILE_VERSION,
  buildLockfile,
  canonicalizeJson,
  computeToolHash,
  formatHashPrefix,
  loadLockfile,
  loadLockfileIfExists,
  normalizeToolForHash,
  parseLockfile,
  resolveLockfilePath,
  writeLockfile,
  type LockedToolEntry,
  type McpSieveLockfile,
  type ResolveLockfileOptions,
} from "./security/lockfile.js";
export {
  scanToolForPoisoning,
  type PoisoningFinding,
  type PoisoningScanResult,
  type PoisoningSeverity,
} from "./security/poisoning.js";
export {
  PAYLOAD_JSON_OVERHEAD_TOKENS,
  SessionTelemetry,
  TOOL_SCHEMA_JSON_OVERHEAD_TOKENS,
  estimateCatalogTokens,
  estimateJsonTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  type TelemetrySnapshot,
} from "./telemetry.js";
export type {
  IndexedTool,
  JsonRpcError,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  McpContentBlock,
  McpInitializeResult,
  McpServerCapabilities,
  McpTool,
  McpToolCallResult,
  SearchResult,
  UpstreamServerStatus,
} from "./types.js";
export {
  UpstreamManager,
  type DiscoveredUpstreamTool,
  type UpstreamManagerOptions,
} from "./upstream.js";
export { VERSION } from "./version.js";

import { isExecutedAsEntry, runCli } from "./cli.js";

if (isExecutedAsEntry(import.meta.url)) {
  runCli().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mcp-sieve] Fatal error: ${message}\n`);
    process.exit(1);
  });
}
