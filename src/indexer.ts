import type { IndexedTool, McpTool, SearchResult } from "./types.js";

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "into",
  "onto",
  "my",
  "your",
  "this",
  "that",
  "it",
  "is",
  "are",
  "be",
  "as",
]);

/**
 * Splits identifiers and prose into lowercase alphanumeric tokens.
 * Handles snake_case, kebab-case, camelCase, PascalCase, and acronyms:
 *   "create_pull_request" -> ["create", "pull", "request"]
 *   "createPullRequest"   -> ["create", "pull", "request"]
 *   "getHTTPSUrl"         -> ["get", "https", "url"]
 */
export function tokenize(input: string): string[] {
  if (!input) {
    return [];
  }

  const expanded = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

  const parts = expanded.toLowerCase().split(/[^a-z0-9]+/);
  const tokens: string[] = [];
  for (const part of parts) {
    if (part.length > 0) {
      tokens.push(part);
    }
  }
  return tokens;
}

/**
 * Applies lightweight inflection normalization for BM25 index/query matching.
 */
function normalizeTerm(token: string): string {
  if (token.length <= 3) {
    return token;
  }
  if (token.endsWith("ies") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (/(?:ches|shes|xes|zes|sses)$/.test(token) && token.length > 4) {
    return token.slice(0, -2);
  }
  if (
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is") &&
    !token.endsWith("ws")
  ) {
    return token.slice(0, -1);
  }
  if (token.endsWith("ing") && token.length > 5) {
    return token.slice(0, -3);
  }
  return token;
}

/**
 * Extracts all property keys from a JSON Schema object recursively (bounded depth).
 */
export function extractParameterKeys(
  schema: Record<string, unknown> | undefined,
  depth = 0,
): string[] {
  if (!schema || typeof schema !== "object" || depth > 5) {
    return [];
  }

  const keys: string[] = [];
  const props = schema.properties;
  if (props && typeof props === "object" && !Array.isArray(props)) {
    for (const [key, subSchema] of Object.entries(props as Record<string, unknown>)) {
      keys.push(key);
      if (subSchema && typeof subSchema === "object") {
        keys.push(...extractParameterKeys(subSchema as Record<string, unknown>, depth + 1));
      }
    }
  }

  if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    keys.push(...extractParameterKeys(schema.items as Record<string, unknown>, depth + 1));
  }

  for (const combiner of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[combiner];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        if (branch && typeof branch === "object") {
          keys.push(...extractParameterKeys(branch as Record<string, unknown>, depth + 1));
        }
      }
    }
  }

  return keys;
}

/**
 * Produces a concise one-line summary for compact search_tools output.
 */
export function summarizeDescription(description: string | undefined, maxLength = 140): string {
  const cleaned = (description ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return "No description provided.";
  }

  const sentenceEnd = cleaned.search(/[.!?](?:\s|$)/);
  const firstSentence = sentenceEnd !== -1 ? cleaned.slice(0, sentenceEnd + 1) : cleaned;
  if (firstSentence.length <= maxLength) {
    return firstSentence;
  }
  return `${firstSentence.slice(0, maxLength - 3).trimEnd()}...`;
}

interface IndexedDocument {
  tool: IndexedTool;
  termFreqs: Map<string, number>;
  docLength: number;
}

export interface IndexableToolInput {
  name: string;
  rawName?: string;
  serverName: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

const FIELD_WEIGHTS = {
  name: 3.5,
  serverName: 2.0,
  parameterKeys: 1.5,
  description: 1.0,
} as const;

const BM25_K1 = 1.5;
const BM25_B = 0.75;

/**
 * In-memory multi-field Okapi BM25 search engine for MCP tool catalogs.
 * Indexes tool names, server names, descriptions, and parameter keys with
 * camelCase/snake_case identifier splitting.
 */
export class BM25Indexer {
  private readonly docs: IndexedDocument[] = [];
  private readonly docFreqs = new Map<string, number>();
  private readonly toolsByName = new Map<string, IndexedTool>();
  private avgDocLength = 0;

  constructor(tools: ReadonlyArray<IndexableToolInput> = []) {
    if (tools.length > 0) {
      this.rebuild(tools);
    }
  }

  get size(): number {
    return this.docs.length;
  }

  getAllTools(): IndexedTool[] {
    return this.docs.map((doc) => doc.tool);
  }

  getTool(name: string): IndexedTool | undefined {
    return this.toolsByName.get(name);
  }

  /**
   * Replaces the current index with a fresh catalog of tools.
   */
  rebuild(tools: ReadonlyArray<IndexableToolInput>): void {
    this.docs.length = 0;
    this.docFreqs.clear();
    this.toolsByName.clear();

    let totalLength = 0;

    for (const input of tools) {
      const description = input.description ?? "";
      const parameterKeys = extractParameterKeys(input.inputSchema);
      const indexedTool: IndexedTool = {
        name: input.name,
        rawName: input.rawName ?? input.name,
        serverName: input.serverName,
        description,
        summary: summarizeDescription(description),
        inputSchema: input.inputSchema,
        parameterKeys,
      };

      const termFreqs = new Map<string, number>();
      let docLength = 0;

      const addField = (text: string, weight: number): void => {
        const tokens = tokenize(text);
        for (const token of tokens) {
          const term = normalizeTerm(token);
          termFreqs.set(term, (termFreqs.get(term) ?? 0) + weight);
          docLength += weight;
        }
      };

      addField(indexedTool.rawName, FIELD_WEIGHTS.name);
      if (indexedTool.name !== indexedTool.rawName) {
        addField(indexedTool.name, FIELD_WEIGHTS.name * 0.5);
      }
      addField(indexedTool.serverName, FIELD_WEIGHTS.serverName);
      addField(parameterKeys.join(" "), FIELD_WEIGHTS.parameterKeys);
      addField(description, FIELD_WEIGHTS.description);

      for (const term of termFreqs.keys()) {
        this.docFreqs.set(term, (this.docFreqs.get(term) ?? 0) + 1);
      }

      totalLength += docLength;
      this.docs.push({ tool: indexedTool, termFreqs, docLength });
      this.toolsByName.set(indexedTool.name, indexedTool);
    }

    this.avgDocLength = this.docs.length > 0 ? totalLength / this.docs.length : 0;
  }

  /**
   * Searches indexed tools by natural-language intent or identifier fragments.
   */
  search(query: string, limit = 5): SearchResult[] {
    if (this.docs.length === 0 || limit <= 0) {
      return [];
    }

    const rawTokens = tokenize(query);
    if (rawTokens.length === 0) {
      return [];
    }

    const nonStop = rawTokens.filter((t) => !STOP_WORDS.has(t));
    const activeTokens = nonStop.length > 0 ? nonStop : rawTokens;
    const queryTerms = Array.from(new Set(activeTokens.map(normalizeTerm)));

    const totalDocs = this.docs.length;
    const avgLen = this.avgDocLength > 0 ? this.avgDocLength : 1;
    const scored: SearchResult[] = [];

    for (const doc of this.docs) {
      let score = 0;
      const lengthNorm = 1 - BM25_B + BM25_B * (doc.docLength / avgLen);

      for (const term of queryTerms) {
        const tf = doc.termFreqs.get(term);
        if (!tf) {
          continue;
        }
        const df = this.docFreqs.get(term) ?? 0;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
        const numerator = tf * (BM25_K1 + 1);
        const denominator = tf + BM25_K1 * lengthNorm;
        score += idf * (numerator / denominator);
      }

      if (score > 0) {
        scored.push({
          name: doc.tool.name,
          server: doc.tool.serverName,
          summary: doc.tool.summary,
          score: Number(score.toFixed(4)),
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return scored.slice(0, limit);
  }
}

export function toIndexableTool(serverName: string, tool: McpTool, exposedName?: string): IndexableToolInput {
  return {
    name: exposedName ?? tool.name,
    rawName: tool.name,
    serverName,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}
