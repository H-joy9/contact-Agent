import type { FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import { GatewayError } from "../core/errors.js";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hostnameOf(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    return end > 0 ? hostHeader.slice(0, end + 1) : hostHeader;
  }
  return hostHeader.replace(/:\d+$/, "");
}

export function checkRequest(request: FastifyRequest, config: Config): void {
  const host = request.headers.host ?? "";
  if (!host || !LOCAL_HOSTS.has(hostnameOf(host))) {
    throw new GatewayError("FORBIDDEN", "invalid Host header", { host });
  }

  const origin = request.headers.origin;
  if (origin) {
    try {
      const url = new URL(origin);
      if (!LOCAL_HOSTS.has(url.hostname)) {
        throw new GatewayError("FORBIDDEN", "invalid Origin", { origin });
      }
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw new GatewayError("FORBIDDEN", "invalid Origin", { origin });
    }
  }

  if (config.token) {
    const auth = request.headers.authorization ?? "";
    if (auth !== `Bearer ${config.token}`) {
      throw new GatewayError("UNAUTHORIZED", "missing or invalid bearer token");
    }
  }

  if (origin && WRITE_METHODS.has(request.method) && request.headers["x-requested-with"] !== "agent-gateway") {
    throw new GatewayError("FORBIDDEN", "missing X-Requested-With header", {
      hint: "set X-Requested-With: agent-gateway for browser requests",
    });
  }
}
