# mcp-sieve

[![CI](https://github.com/thinkmodule/mcp-sieve/actions/workflows/ci.yml/badge.svg)](https://github.com/thinkmodule/mcp-sieve/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

![mcp-sieve live rug-pull protection demo](assets/demo.gif)

**Local STDIO MCP multiplexing proxy that cuts agent tool-schema context bloat by 94.8% via in-memory BM25 search and lazy schema loading — with zero-dependency cryptographic lockfiles, runtime rug-pull interception, and tool-poisoning protection.**

Connecting 5–10 MCP servers (GitHub, PostgreSQL, Docker, Filesystem, Slack, Jira, AWS, Browser) injects 100+ full JSON schemas into every prompt, burning tens of thousands of tokens and exposing agents to silent tool-definition mutations. `mcp-sieve` sits between your AI client and upstream MCP servers, indexing all tools in memory, exposing only **3 lightweight meta-tools**, and enforcing SHA-256 tool integrity at runtime.

---

## Architecture

```text
+--------------------+         STDIO (JSON-RPC 2.0)          +-------------------------+
|                    |  <--------------------------------->  |        mcp-sieve        |
|   AI Coding Agent  |   Exposes ONLY 3 meta-tools (~368t):  |  - BM25 Tool Indexer    |
|  (Cursor / Claude  |     1. search_tools(query, limit)     |  - Lazy Schema Store    |
|   / Antigravity)   |     2. get_tool_schema(tool_names)    |  - Rug-Pull Firewall    |
|                    |     3. call_tool(tool_name, args)     |  - Tool-Poisoning Guard |
+--------------------+                                       +------------+------------+
                                                                          |
                   +---------------------+---------------------+----------+-----------+
                   | STDIO               | STDIO               | STDIO                | STDIO
                   v                     v                     v                      v
           +---------------+     +---------------+     +---------------+      +---------------+
           |  GitHub MCP   |     | Postgres MCP  |     |  Docker MCP   | ...  |  N-th Server  |
           +---------------+     +---------------+     +---------------+      +---------------+
```

### Meta-Tools Exposed

1. `search_tools(query, limit?)` — Searches tool names, server names, parameter keys, and descriptions using a local multi-field Okapi BM25 engine with `camelCase` / `snake_case` / acronym splitting. Returns compact `{ name, server, summary, score }` matches in sub-millisecond time.
2. `get_tool_schema(tool_names)` — Lazy-loads full JSON `inputSchema` definitions only for the exact tools the agent selects.
3. `call_tool(tool_name, arguments)` — Routes execution transparently to the owning upstream STDIO server (with automatic `${server}__${tool}` collision namespacing) and returns the upstream result.

---

## Security & Rug-Pull Protection

`mcp-sieve` ships a zero-dependency cryptographic security layer powered exclusively by built-in `node:crypto`:

- **Canonical SHA-256 Lockfiles (`mcp-sieve.lock.json`):** Tool definitions (`{ name, description, inputSchema }`) are serialized using deterministic RFC 8785-style recursive key sorting before SHA-256 hashing, ensuring benign JSON key reordering never causes false positives.
- **Runtime `list_changed` Interception:** Every upstream tool is verified at startup and whenever an upstream server emits `notifications/tools/list_changed` mid-session. In `enforce` mode (default when `mcp-sieve.lock.json` is present), any hash mismatch, newly unpinned tool, or high-severity poisoning finding immediately blocks `get_tool_schema` and `call_tool` with a structured JSON-RPC `-32001` error. In `audit` mode (default without a lockfile), structured warnings are logged to `stderr` without interrupting the session. Override anytime with `--security=enforce|audit|off` or `MCP_SIEVE_SECURITY`.
- **Precision Tool-Poisoning Guard:** High-signal static inspection across tool names, descriptions, and nested schema strings detects invisible/deceptive Unicode (zero-width `\u200B-\u200D`/`\uFEFF`, Bidi/RTL overrides `\u202A-\u202E`/`\u2066-\u2069`, Unicode Tag block `U+E0000–U+E007F`), hidden directive tags (`<IMPORTANT>`, `<SYSTEM>`, prompt overrides, `do not tell the user`), credential/path exfiltration prompts (`.env`, `~/.ssh`, `id_rsa`, `aws/credentials`), and cross-tool shadowing.

```bash
# 1. Pin verified upstream tool hashes into mcp-sieve.lock.json
npx @mehmetrusen/mcp-sieve lock --config mcp.servers.json

# 2. Verify live upstream tools against the lockfile in CI or pre-flight checks (exits 1 on mismatch)
npx @mehmetrusen/mcp-sieve verify --config mcp.servers.json

# 3. Watch the live local rug-pull & poisoning firewall attack demo
npx @mehmetrusen/mcp-sieve demo
```

---

## Benchmark

Measured with `npm run benchmark` across **120 simulated tools** spanning **8 MCP servers** (`github`, `postgres`, `docker`, `filesystem`, `slack`, `jira`, `aws`, `browser`) and **20 realistic developer intent queries**:

| Total Tools | Baseline Prompt Tokens | `mcp-sieve` Prompt Tokens | Token Reduction % | Top-5 Recall % | Avg Search Latency (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 120 | 13,798 | 718 | 94.8% | 100% (20/20) | 0.102 ms |

- **Upfront footprint:** `368` tokens for the 3 meta-tools (**97.33% upfront reduction** vs. `13,798` baseline schema tokens).
- **Active turn footprint:** `718` tokens (`368` upfront meta-tools + `~214` top-5 `search_tools` results + `~136` lazy-loaded `get_tool_schema` payload).
- **Zero external APIs:** Pure local BM25 indexing, SHA-256 verification, and poisoning scanning in Node.js with zero runtime dependencies.

---

## Quick Start

### 1. Create an upstream `mcp.servers.json`

Use the standard `mcpServers` format (compatible with Claude Desktop, Cursor, and Antigravity):

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..."
      }
    },
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost:5432/app"]
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"]
    }
  }
}
```

### 2. Point your AI client to `mcp-sieve`

Drop this into your Cursor (`.cursor/mcp.json`), Claude Desktop (`claude_desktop_config.json`), or Antigravity MCP config:

```json
{
  "mcpServers": {
    "mcp-sieve": {
      "command": "npx",
      "args": ["-y", "@mehmetrusen/mcp-sieve", "--config", "/absolute/path/to/mcp.servers.json"]
    }
  }
}
```

### 3. CLI Usage

```bash
# Start the STDIO MCP proxy (auto-enforces if mcp-sieve.lock.json is present)
npx @mehmetrusen/mcp-sieve --config mcp.servers.json

# Pin upstream tools into mcp-sieve.lock.json and verify later
npx @mehmetrusen/mcp-sieve lock --config mcp.servers.json
npx @mehmetrusen/mcp-sieve verify --config mcp.servers.json

# Run the live local rug-pull & poisoning firewall attack demo
npx @mehmetrusen/mcp-sieve demo

# Override security mode explicitly (enforce | audit | off)
npx @mehmetrusen/mcp-sieve --config mcp.servers.json --security=enforce

# Inspect connected upstream servers and baseline vs. mcp-sieve token counts
npx @mehmetrusen/mcp-sieve --config mcp.servers.json --stats

# Run the reproducible 120-tool / 20-query BM25 benchmark
npx @mehmetrusen/mcp-sieve --benchmark
```

---

## Project Layout

- `src/cli.ts` & `src/index.ts` — CLI commands (`lock`, `verify`, `demo`, `--config`, `--security`, `--stats`, `--benchmark`) and public exports
- `src/security/lockfile.ts` — RFC 8785-style canonical JSON serialization and `node:crypto` SHA-256 lockfile manager
- `src/security/poisoning.ts` — Precision static analyzer for invisible Unicode, directive tags, credential exfiltration, and cross-tool shadowing
- `src/security/firewall.ts` — Runtime fail-closed / audit firewall and structured JSON-RPC violation reporting
- `src/demo.ts` & `src/demo-server.ts` — Self-contained local rug-pull and tool-poisoning attack demonstration
- `src/config.ts` — `mcpServers` JSON loader and schema validator
- `src/indexer.ts` — Multi-field Okapi BM25 engine with identifier tokenizer
- `src/upstream.ts` — Upstream STDIO MCP process manager with pagination, `list_changed` interception, collision namespacing, and error isolation
- `src/proxy.ts` — Downstream STDIO MCP server exposing the 3 meta-tools
- `src/telemetry.ts` — Token estimator (`chars / 4 + JSON framing overhead`) and session savings tracker
- `src/jsonrpc.ts` — Shared newline-delimited JSON-RPC 2.0 STDIO framing
- `benchmarks/run.ts` — 120-tool / 8-server / 20-query benchmark suite
- `tests/` — Unit, adversarial security, and end-to-end STDIO tests built on `node:test`

---

## Development

```bash
npm install
npm run build         # Compile TypeScript to dist/ and generate dist/cli.js
npm test              # Build and run offline hermetic unit, security, and STDIO tests
npm run test:e2e-real # Run live E2E test against @modelcontextprotocol/server-filesystem
npm run benchmark     # Build and run the 120-tool BM25 benchmark
npm run demo:attack   # Run the live local rug-pull & poisoning attack demo
```

> **Real-World Verification:** `mcp-sieve` is verified end-to-end (`npm run test:e2e-real`) over STDIO against the official [`@modelcontextprotocol/server-filesystem`](https://www.npmjs.com/package/@modelcontextprotocol/server-filesystem) server (`search_tools` discovery, `get_tool_schema` lazy-loading, and live `call_tool` file reads).

---

## License

MIT — Copyright (c) 2026 [Mehmet Ruşen Ayvaz](LICENSE).
