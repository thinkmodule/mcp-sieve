import test from "node:test";
import assert from "node:assert/strict";
import { BM25Indexer, extractParameterKeys, tokenize } from "../src/indexer.js";
import { buildMockCatalog, BENCHMARK_QUERIES } from "../benchmarks/run.js";

test("tokenize splits snake_case, camelCase, kebab-case, and acronyms", () => {
  assert.deepEqual(tokenize("create_pull_request"), ["create", "pull", "request"]);
  assert.deepEqual(tokenize("createPullRequest"), ["create", "pull", "request"]);
  assert.deepEqual(tokenize("getHTTPSUrl"), ["get", "https", "url"]);
  assert.deepEqual(tokenize("upload-s3-object"), ["upload", "s3", "object"]);
  assert.deepEqual(tokenize("uploadS3Object"), ["upload", "s3", "object"]);
  assert.deepEqual(tokenize(""), []);
});

test("extractParameterKeys collects nested JSON schema property keys", () => {
  const keys = extractParameterKeys({
    type: "object",
    properties: {
      owner: { type: "string" },
      filter: {
        type: "object",
        properties: {
          branch_name: { type: "string" },
          labels: { type: "array", items: { type: "object", properties: { label_id: { type: "string" } } } },
        },
      },
    },
  });

  assert.deepEqual(keys, ["owner", "filter", "branch_name", "labels", "label_id"]);
});

test("BM25Indexer ranks tool name and parameter matches accurately", () => {
  const indexer = new BM25Indexer([
    {
      serverName: "github",
      name: "create_pull_request",
      description: "Open a new pull request on GitHub.",
      inputSchema: {
        type: "object",
        properties: {
          head: { type: "string" },
          base: { type: "string" },
        },
      },
    },
    {
      serverName: "github",
      name: "create_issue",
      description: "Open a new issue on GitHub.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string" },
          labels: { type: "array" },
        },
      },
    },
    {
      serverName: "postgres",
      name: "runQuery",
      description: "Execute SQL against database.",
      inputSchema: {
        type: "object",
        properties: {
          connection_string: { type: "string" },
          sql_statement: { type: "string" },
        },
      },
    },
  ]);

  const prMatches = indexer.search("pull request", 3);
  assert.equal(prMatches[0]?.name, "create_pull_request");

  const camelMatches = indexer.search("run query sql_statement", 3);
  assert.equal(camelMatches[0]?.name, "runQuery");

  assert.deepEqual(indexer.search("   ", 5), []);
  assert.deepEqual(indexer.search("nonexistent_xyz_term", 5), []);
});

test("BM25Indexer achieves >= 90% Top-5 recall on 120-tool benchmark catalog", () => {
  const indexer = new BM25Indexer(buildMockCatalog());
  let hits = 0;

  for (const q of BENCHMARK_QUERIES) {
    const results = indexer.search(q.intent, 5);
    if (results.some((r) => r.name === q.expectedTool)) {
      hits += 1;
    }
  }

  const recall = hits / BENCHMARK_QUERIES.length;
  assert.ok(recall >= 0.9, `Expected Top-5 recall >= 0.90, got ${recall} (${hits}/${BENCHMARK_QUERIES.length})`);
});
