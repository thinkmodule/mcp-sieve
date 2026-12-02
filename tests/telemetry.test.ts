import test from "node:test";
import assert from "node:assert/strict";
import {
  PAYLOAD_JSON_OVERHEAD_TOKENS,
  SessionTelemetry,
  TOOL_SCHEMA_JSON_OVERHEAD_TOKENS,
  estimateCatalogTokens,
  estimateJsonTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
} from "../src/telemetry.js";
import { SIEVE_META_TOOLS } from "../src/proxy.js";
import type { McpTool } from "../src/types.js";

test("token estimator computes deterministic chars/4 + overhead math", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("abcde"), 2);

  const payload = { ok: true };
  const expectedJsonTokens =
    Math.ceil(JSON.stringify(payload).length / 4) + PAYLOAD_JSON_OVERHEAD_TOKENS;
  assert.equal(estimateJsonTokens(payload), expectedJsonTokens);

  const tool: McpTool = {
    name: "sample_tool",
    description: "A sample tool",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  };
  const serializedTool = JSON.stringify({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  });
  assert.equal(
    estimateToolSchemaTokens(tool),
    Math.ceil(serializedTool.length / 4) + TOOL_SCHEMA_JSON_OVERHEAD_TOKENS,
  );
});

test("SessionTelemetry tracks baseline vs injected tokens and reduction %", () => {
  const upstreamTools: McpTool[] = Array.from({ length: 40 }, (_, idx) => ({
    name: `tool_${idx}`,
    description: "Performs a detailed operation across a remote service with parameters.",
    inputSchema: {
      type: "object",
      properties: {
        resource_id: { type: "string", description: "Unique resource identifier" },
        dry_run: { type: "boolean", description: "Simulate without applying changes" },
      },
      required: ["resource_id"],
    },
  }));

  const telemetry = new SessionTelemetry(upstreamTools, SIEVE_META_TOOLS);
  const initial = telemetry.getSnapshot();

  assert.equal(initial.baselineToolCount, 40);
  assert.equal(initial.baselinePromptTokens, estimateCatalogTokens(upstreamTools));
  assert.equal(initial.sieveMetaToolTokens, estimateCatalogTokens(SIEVE_META_TOOLS));
  assert.ok(initial.upfrontReductionPercent > 70);

  const searchTokens = telemetry.recordSearch({ matches: [{ name: "tool_1", score: 4.2 }] });
  const schemaTokens = telemetry.recordSchemaLoad(["tool_1"], { schemas: [upstreamTools[1]] });
  telemetry.recordToolCall();

  const after = telemetry.getSnapshot();
  assert.equal(after.searchCalls, 1);
  assert.equal(after.schemaLoadCalls, 1);
  assert.equal(after.toolExecCalls, 1);
  assert.equal(after.uniqueToolsLoaded, 1);
  assert.equal(after.injectedSearchTokens, searchTokens);
  assert.equal(after.injectedSchemaTokens, schemaTokens);
  assert.ok(after.sessionSavingsTokens > 0);
  assert.ok(after.sessionReductionPercent > 60);
});
