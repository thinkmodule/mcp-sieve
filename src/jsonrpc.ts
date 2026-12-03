import type { Readable, Writable } from "node:stream";
import type { JsonRpcId, JsonRpcMessage, JsonRpcResponse } from "./types.js";

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;
export const JSON_RPC_SECURITY_ERROR = -32001;

/**
 * Serializes and writes a newline-delimited JSON-RPC 2.0 message to a writable stream.
 */
export function writeJsonRpcMessage(stream: Writable, message: JsonRpcMessage): void {
  if (stream.destroyed || !stream.writable) {
    return;
  }
  stream.write(`${JSON.stringify(message)}\n`);
}

/**
 * Builds a JSON-RPC 2.0 success response object.
 */
export function makeJsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

/**
 * Builds a JSON-RPC 2.0 error response object.
 */
export function makeJsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export interface LineReaderHandlers {
  onLine: (line: string) => void;
  onClose?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Attaches a buffered UTF-8 line reader to a readable STDIO stream.
 * Handles both LF and CRLF line endings cleanly without splitting multi-byte chunks.
 */
export function attachLineReader(stream: Readable, handlers: LineReaderHandlers): () => void {
  let buffer = "";
  stream.setEncoding("utf8");

  const onData = (chunk: string): void => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      if (rawLine.trim().length > 0) {
        handlers.onLine(rawLine);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  };

  const onEnd = (): void => {
    const trailing = buffer.replace(/\r$/, "").trim();
    buffer = "";
    if (trailing.length > 0) {
      handlers.onLine(trailing);
    }
    handlers.onClose?.();
  };

  const onError = (err: Error): void => {
    handlers.onError?.(err);
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("close", onEnd);
  stream.on("error", onError);

  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.off("close", onEnd);
    stream.off("error", onError);
  };
}
