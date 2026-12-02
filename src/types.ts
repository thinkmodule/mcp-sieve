export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpServerCapabilities {
  tools?: {
    listChanged?: boolean;
  };
  [key: string]: unknown;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: McpServerCapabilities;
  serverInfo: {
    name: string;
    version: string;
  };
}

export interface IndexedTool {
  /** Canonical name exposed by mcp-sieve (namespaced on collision). */
  name: string;
  /** Original tool name declared by the upstream server. */
  rawName: string;
  /** Configured upstream server key. */
  serverName: string;
  description: string;
  summary: string;
  inputSchema: Record<string, unknown>;
  parameterKeys: string[];
}

export interface SearchResult {
  name: string;
  server: string;
  summary: string;
  score: number;
}

export interface UpstreamServerStatus {
  name: string;
  status: "ready" | "failed" | "stopped";
  toolCount: number;
  error?: string;
}
