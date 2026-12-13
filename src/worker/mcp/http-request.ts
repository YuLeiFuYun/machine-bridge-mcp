import { MCP_REMOVED_PROTOCOL_MESSAGE, MCP_PROTOCOL_VERSIONS } from "../../shared/mcp-protocol.mjs";
import { GEMINI_MCP_PATH, type McpResourcePath, HttpError, discardRequestBody, json, parseJsonRequest } from "../core/http.ts";
import type { AuthorizedToken } from "../oauth/authority.ts";
import { MCP_2025_PROTOCOL_VERSION, type McpController } from "./controller.ts";
import { McpHttpContractError, httpHeaderContractError, removedProtocolResponse, validateHttpRequest } from "./http-contract.ts";
import { isJsonRpcRequest, isJsonRpcResponse, rpcError } from "./jsonrpc.ts";
import type { StreamProxyMode } from "./response-proxy.ts";
import { workerCatalogForRole } from "./tool-authority.ts";

// Called only after origin/method checks, private-control routing and OAuth/DPoP.
export async function handleAuthorizedMcpRequest(input: {
  request: Request; base: string; path: McpResourcePath; proxyMode: StreamProxyMode;
  authorized: AuthorizedToken; bodyLimitBytes: number; controller: McpController;
}): Promise<Response> {
  const { request, base, path, proxyMode, authorized, bodyLimitBytes, controller } = input;
  const headerContractError = httpHeaderContractError(request);
  if (headerContractError) {
    await discardRequestBody(request, bodyLimitBytes);
    return json(rpcError(null, headerContractError.code, headerContractError.message, headerContractError.data), headerContractError.status);
  }

  if (path === GEMINI_MCP_PATH) {
    if (request.headers.has("Mcp-Session-Id") || request.headers.has("Last-Event-ID")) {
      await discardRequestBody(request, bodyLimitBytes);
      return json(rpcError(null, -32600, "This endpoint has no session or replay support"), 400);
    }
    const headerVersion = request.headers.get("MCP-Protocol-Version");
    if (headerVersion !== null && headerVersion !== MCP_2025_PROTOCOL_VERSION) {
      await discardRequestBody(request, bodyLimitBytes);
      return json(rpcError(null, -32600, "Unsupported MCP-Protocol-Version"), 400);
    }
  }

  let body: unknown;
  try { body = await parseJsonRequest(request, bodyLimitBytes); }
  catch (error) {
    if (error instanceof HttpError && error.code === "invalid_json") {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }
    throw error;
  }
  if (isJsonRpcResponse(body)) {
    if (path === GEMINI_MCP_PATH) return new Response(null, { status: 202 });
    return json(rpcError(null, -32600, "Clients must not send JSON-RPC responses"), 400);
  }
  if (!isJsonRpcRequest(body)) {
    return json(rpcError(null, -32600, "Invalid JSON-RPC request"), 400);
  }
  if (path === GEMINI_MCP_PATH) {
    return await controller.handleRequest({
      request, body, base, authorized, proxyMode: "", protocolMode: MCP_2025_PROTOCOL_VERSION, mcpPath: path,
    });
  }

  try {
    if (request.headers.has("Last-Event-ID")) {
      return json(rpcError(body.id ?? null, -32601, MCP_REMOVED_PROTOCOL_MESSAGE, { supported: [...MCP_PROTOCOL_VERSIONS] }), 400);
    }
    const removed = removedProtocolResponse(request, body, MCP_PROTOCOL_VERSIONS);
    if (removed) return removed;
    const mcpMetadata = validateHttpRequest({
      request, body, lookupTool: (name) => workerCatalogForRole(authorized.role).get(name),
    });
    return await controller.handleRequest({
      request, body, base, authorized, proxyMode, progressToken: mcpMetadata.progressToken,
      protocolMode: "2026-07-28", mcpPath: path,
    });
  } catch (error) {
    if (error instanceof McpHttpContractError) {
      if (body.id === undefined) return new Response(null, { status: error.status });
      return json(rpcError(body.id, error.code, error.message, error.data), error.status);
    }
    throw error;
  }
}
