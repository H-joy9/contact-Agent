import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../app.js";
import { nowIso } from "../util/time.js";
import { aggregateCard, agentCard } from "./agent-card.js";
import type { A2AExecutor } from "./executor.js";
import { GATEWAY_EXTENSIONS } from "./extensions.js";
import {
  A2AError,
  A2A_METHODS,
  JSON_RPC_ERRORS,
  type A2AListParams,
  type A2AMessage,
  type A2ATaskQueryParams,
} from "./types.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: JsonRpcRequest["id"], error: A2AError): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}

function baseUrlOf(request: FastifyRequest): string {
  const host = request.headers.host ?? "127.0.0.1:8787";
  return `http://${host}`;
}

function unknownMethod(method: string): A2AError {
  return new A2AError(JSON_RPC_ERRORS.methodNotFound, `method not found: ${method}`);
}

/**
 * `A2A-Extensions` negotiation (spec §extensions):
 *  - unknown requested URI  → reject
 *  - required extension not requested → reject
 * Accepted URIs are echoed back in the response header.
 */
function negotiateExtensions(request: FastifyRequest): string[] {
  const raw = request.headers["a2a-extensions"];
  const header = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  const requested = header
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const known = new Set(GATEWAY_EXTENSIONS.map((item) => item.uri));
  for (const uri of requested) {
    if (!known.has(uri)) {
      throw new A2AError(JSON_RPC_ERRORS.unsupportedOperation, `unsupported extension: ${uri}`, {
        supported: [...known],
      });
    }
  }
  for (const extension of GATEWAY_EXTENSIONS) {
    if (extension.required && !requested.includes(extension.uri)) {
      throw new A2AError(
        JSON_RPC_ERRORS.unsupportedOperation,
        `required extension not requested: ${extension.uri}`,
      );
    }
  }
  return [...new Set(requested)];
}

export function registerA2ARoutes(
  app: FastifyInstance,
  ctx: AppContext,
  executor: A2AExecutor,
): void {
  app.get("/.well-known/agent-card.json", async (request) =>
    aggregateCard(ctx.catalog, {
      baseUrl: baseUrlOf(request),
      tokenEnabled: Boolean(ctx.config.token),
    }),
  );

  app.get("/agents/:id/.well-known/agent-card.json", async (request) => {
    const { id } = request.params as { id: string };
    const entry = ctx.catalog.find((agent) => agent.id === id);
    if (!entry) {
      throw new A2AError(JSON_RPC_ERRORS.invalidParams, `unknown agent: ${id}`);
    }
    return agentCard(entry, {
      baseUrl: baseUrlOf(request),
      models: ctx.models.modelsOf(entry.id),
      tokenEnabled: Boolean(ctx.config.token),
    });
  });

  app.post("/agents/:id/a2a", async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string };
    const entry = ctx.catalog.find((agent) => agent.id === id);
    if (!entry) {
      reply.status(200);
      return rpcError(null, new A2AError(JSON_RPC_ERRORS.invalidParams, `unknown agent: ${id}`));
    }

    const body = (request.body ?? {}) as JsonRpcRequest;
    if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      reply.status(200);
      return rpcError(body.id ?? null, new A2AError(JSON_RPC_ERRORS.invalidRequest, "invalid JSON-RPC request"));
    }

    try {
      const accepted = negotiateExtensions(request);
      if (accepted.length > 0) reply.header("a2a-extensions", accepted.join(","));

      switch (body.method) {
        case A2A_METHODS.send: {
          const message = (body.params?.message ?? null) as A2AMessage | null;
          if (!message || message.kind !== "message") {
            throw new A2AError(JSON_RPC_ERRORS.invalidParams, "params.message is required");
          }
          const task = await executor.send(entry.id, message);
          return rpcResult(body.id, task);
        }

        case A2A_METHODS.stream: {
          const message = (body.params?.message ?? null) as A2AMessage | null;
          if (!message || message.kind !== "message") {
            throw new A2AError(JSON_RPC_ERRORS.invalidParams, "params.message is required");
          }
          return streamRpc(reply, body.id, executor.stream(entry.id, message), accepted);
        }

        case A2A_METHODS.list: {
          const params = (body.params ?? {}) as unknown as A2AListParams;
          return rpcResult(body.id, executor.listTasks(params));
        }

        case A2A_METHODS.get: {
          const params = (body.params ?? {}) as unknown as A2ATaskQueryParams;
          if (!params.id) throw new A2AError(JSON_RPC_ERRORS.invalidParams, "params.id is required");
          return rpcResult(body.id, executor.get(params.id));
        }

        case A2A_METHODS.cancel: {
          const params = (body.params ?? {}) as { id?: string };
          if (!params.id) throw new A2AError(JSON_RPC_ERRORS.invalidParams, "params.id is required");
          return rpcResult(body.id, await executor.cancel(params.id));
        }

        case A2A_METHODS.resubscribe: {
          const params = (body.params ?? {}) as { id?: string };
          if (!params.id) throw new A2AError(JSON_RPC_ERRORS.invalidParams, "params.id is required");
          return streamRpc(reply, body.id, executor.resubscribe(params.id), accepted);
        }

        default:
          throw unknownMethod(body.method);
      }
    } catch (err) {
      const error = err instanceof A2AError ? err : new A2AError(JSON_RPC_ERRORS.internalError, (err as Error).message);
      reply.status(200);
      return rpcError(body.id ?? null, error);
    }
  });
}

/** Streams A2A events as JSON-RPC responses over SSE. */
async function streamRpc(
  reply: FastifyReply,
  id: JsonRpcRequest["id"],
  source: AsyncGenerator<unknown>,
  acceptedExtensions: string[] = [],
): Promise<void> {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...(acceptedExtensions.length > 0
      ? { "a2a-extensions": acceptedExtensions.join(",") }
      : {}),
  });

  let closed = false;
  const heartbeat = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 15_000);

  try {
    for await (const payload of source) {
      if (closed) break;
      res.write(`data: ${JSON.stringify(rpcResult(id, payload))}\n\n`);
    }
  } catch (err) {
    const error = err instanceof A2AError ? err : new A2AError(JSON_RPC_ERRORS.internalError, (err as Error).message);
    if (!closed) res.write(`data: ${JSON.stringify(rpcError(id, error))}\n\n`);
  } finally {
    closed = true;
    clearInterval(heartbeat);
    try {
      res.end();
    } catch {
      /* ignore */
    }
    void nowIso();
  }
}
