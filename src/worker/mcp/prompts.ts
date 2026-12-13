import { resolveSharedPromptOperation } from "../../shared/prompt-projection.mjs";
import type { AuthorizedToken } from "../oauth/authority.ts";
import { publicWorkerToolError } from "../core/errors.ts";
import { cacheableResult, completeResult } from "../../shared/mcp-protocol.mjs";
import { rpcError, rpcResult, type JsonRpcRequest } from "./jsonrpc.ts";

export type PromptToolInvoker = (input: {
  name: string;
  args: Record<string, unknown>;
  base: string;
  authorized: AuthorizedToken;
  signal: AbortSignal;
  requestKey?: string;
}) => Promise<unknown>;

export async function dispatchWorkerPromptOperation(
  request: JsonRpcRequest,
  invoker: PromptToolInvoker,
  base: string,
  authorized: AuthorizedToken,
  signal: AbortSignal,
  requestKey?: string,
  serverInfo?: Record<string, unknown>,
): Promise<{ status: number; message: Record<string, unknown> } | null> {
  const method = request.method;
  if (method !== "prompts/list" && method !== "prompts/get") return null;
  try {
    const resolved = await resolveSharedPromptOperation(
      method,
      request.params,
      (name, args) => invoker({ name, args, base, authorized, signal, requestKey }),
    );
    if (!resolved.ok) {
      return { status: 200, message: rpcError(request.id, resolved.code, resolved.message) };
    }
    const result = method === "prompts/list"
      ? cacheableResult(resolved.value, { ttlMs: 0, cacheScope: "private", serverInfo })
      : completeResult(resolved.value, serverInfo);
    return { status: 200, message: rpcResult(request.id, result)! };
  } catch (error) {
    return { status: 200, message: rpcError(request.id, -32603, "Prompt operation failed", publicWorkerToolError(error)) };
  }
}
