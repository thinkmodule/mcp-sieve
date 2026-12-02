import type { McpTool } from "./types.js";

/** Approximate per-tool JSON wrapper overhead when serialized in a tool catalog. */
export const TOOL_SCHEMA_JSON_OVERHEAD_TOKENS = 12;
/** Approximate JSON framing overhead for dynamic tool responses. */
export const PAYLOAD_JSON_OVERHEAD_TOKENS = 4;

/**
 * Estimates LLM token count from a serialized string using ~4 chars/token.
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Estimates tokens for an arbitrary JSON-serializable payload including framing overhead.
 */
export function estimateJsonTokens(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (!serialized) {
    return 0;
  }
  return Math.ceil(serialized.length / 4) + PAYLOAD_JSON_OVERHEAD_TOKENS;
}

/**
 * Estimates prompt tokens occupied by a single MCP tool schema declaration.
 */
export function estimateToolSchemaTokens(
  tool: Pick<McpTool, "name" | "description" | "inputSchema">,
): number {
  const serialized = JSON.stringify({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
  });
  return Math.ceil(serialized.length / 4) + TOOL_SCHEMA_JSON_OVERHEAD_TOKENS;
}

/**
 * Estimates total baseline prompt tokens required to inject an entire tool catalog.
 */
export function estimateCatalogTokens(
  tools: ReadonlyArray<Pick<McpTool, "name" | "description" | "inputSchema">>,
): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateToolSchemaTokens(tool);
  }
  return total;
}

export interface TelemetrySnapshot {
  baselineToolCount: number;
  baselinePromptTokens: number;
  sieveMetaToolTokens: number;
  searchCalls: number;
  schemaLoadCalls: number;
  toolExecCalls: number;
  uniqueToolsLoaded: number;
  injectedSearchTokens: number;
  injectedSchemaTokens: number;
  totalSieveSessionTokens: number;
  upfrontReductionPercent: number;
  sessionSavingsTokens: number;
  sessionReductionPercent: number;
}

/**
 * Tracks baseline prompt token cost versus actual tokens injected by mcp-sieve
 * across a live session.
 */
export class SessionTelemetry {
  private readonly baselineToolCount: number;
  private readonly baselinePromptTokens: number;
  private readonly sieveMetaToolTokens: number;

  private searchCalls = 0;
  private schemaLoadCalls = 0;
  private toolExecCalls = 0;
  private injectedSearchTokens = 0;
  private injectedSchemaTokens = 0;
  private readonly loadedTools = new Set<string>();

  constructor(
    upstreamTools: ReadonlyArray<Pick<McpTool, "name" | "description" | "inputSchema">>,
    metaTools: ReadonlyArray<Pick<McpTool, "name" | "description" | "inputSchema">>,
  ) {
    this.baselineToolCount = upstreamTools.length;
    this.baselinePromptTokens = estimateCatalogTokens(upstreamTools);
    this.sieveMetaToolTokens = estimateCatalogTokens(metaTools);
  }

  recordSearch(payload: unknown): number {
    const tokens = estimateJsonTokens(payload);
    this.searchCalls += 1;
    this.injectedSearchTokens += tokens;
    return tokens;
  }

  recordSchemaLoad(toolNames: ReadonlyArray<string>, payload: unknown): number {
    const tokens = estimateJsonTokens(payload);
    this.schemaLoadCalls += 1;
    this.injectedSchemaTokens += tokens;
    for (const name of toolNames) {
      this.loadedTools.add(name);
    }
    return tokens;
  }

  recordToolCall(): void {
    this.toolExecCalls += 1;
  }

  getSnapshot(): TelemetrySnapshot {
    const totalSieveSessionTokens =
      this.sieveMetaToolTokens + this.injectedSearchTokens + this.injectedSchemaTokens;

    const upfrontReductionPercent =
      this.baselinePromptTokens > 0
        ? ((this.baselinePromptTokens - this.sieveMetaToolTokens) / this.baselinePromptTokens) * 100
        : 0;

    // Baseline cost scales with every prompt turn where tools are re-injected;
    // compare at least 1 turn against the total sieve footprint for single-turn clarity.
    const effectiveTurns = Math.max(1, this.toolExecCalls || this.searchCalls || 1);
    const baselineTotalTokens = this.baselinePromptTokens * effectiveTurns;
    const sieveMultiTurnTokens =
      this.sieveMetaToolTokens * effectiveTurns +
      this.injectedSearchTokens +
      this.injectedSchemaTokens;

    const sessionSavingsTokens = baselineTotalTokens - sieveMultiTurnTokens;
    const sessionReductionPercent =
      baselineTotalTokens > 0 ? (sessionSavingsTokens / baselineTotalTokens) * 100 : 0;

    return {
      baselineToolCount: this.baselineToolCount,
      baselinePromptTokens: this.baselinePromptTokens,
      sieveMetaToolTokens: this.sieveMetaToolTokens,
      searchCalls: this.searchCalls,
      schemaLoadCalls: this.schemaLoadCalls,
      toolExecCalls: this.toolExecCalls,
      uniqueToolsLoaded: this.loadedTools.size,
      injectedSearchTokens: this.injectedSearchTokens,
      injectedSchemaTokens: this.injectedSchemaTokens,
      totalSieveSessionTokens,
      upfrontReductionPercent: Number(upfrontReductionPercent.toFixed(2)),
      sessionSavingsTokens,
      sessionReductionPercent: Number(sessionReductionPercent.toFixed(2)),
    };
  }
}
