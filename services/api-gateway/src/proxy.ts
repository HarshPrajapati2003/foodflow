import http, {
  type Agent,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from "node:http";
import { pipeline, Transform } from "node:stream";
import type { RequestHandler } from "express";
import { AppError } from "@foodflow/common";
import "./express-augment.js";

export interface ProxyOptions {
  /** Shared keep-alive agent: pooled TCP connections to every upstream. */
  agent: Agent;
  /** Idle time (connect, waiting for headers, or between body chunks) before we answer 504. */
  timeoutMs: number;
  /**
   * Hard cap on forwarded body bytes. Content-Length is checked up front by the
   * request guard; this catches chunked bodies, which declare no length at all.
   */
  maxBodyBytes?: number;
}

/**
 * RFC 9110 §7.6.1: these headers describe ONE TCP hop, not the message. A
 * proxy must drop them and let its own client/server layer set its own.
 * Forwarding "Connection: keep-alive" or "Transfer-Encoding: chunked" from the
 * client to the upstream produces corrupt or hung requests.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * A streaming reverse proxy in one function. Why hand-rolled, not a library?
 *   - It is ~80 lines and every line is a concept worth owning: streaming
 *     bodies without buffering, hop-by-hop headers, timeouts, error mapping.
 *   - Later phases wrap exactly this call site with a circuit breaker (9.1),
 *     retries (9.2) and per-upstream bulkheads (9.4). Owning it keeps those
 *     additions small and readable.
 *   - No body parser runs in the gateway. A parsed body would have to be
 *     re-serialised, and would cap uploads at whatever the parser allows.
 *     The request body is piped straight through: bytes in, bytes out.
 */
export function proxy(opts: ProxyOptions): RequestHandler {
  return (req, res, next) => {
    const route = res.locals.route;
    if (!route) {
      next(); // no route matched: fall through to the 404 handler
      return;
    }

    const target = new URL(route.target);
    const upstreamReq = http.request({
      agent: opts.agent,
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: req.originalUrl, // full path + query, exactly as the client sent it
      headers: outgoingHeaders(req.headers, target.host),
      timeout: opts.timeoutMs,
    });

    let settled = false; // once true, the outcome (response or error) is decided
    const fail = (
      status: number,
      code: string,
      message: string,
      cause: string,
    ): void => {
      if (settled) return;
      settled = true;
      if (res.headersSent) {
        // Already streaming the upstream's answer; nothing coherent can follow. Cut the connection.
        res.destroy();
        return;
      }
      // Upstream host and socket error code go to the log, never to the client:
      // internal topology is not the caller's business.
      req.log.error({ upstream: target.host, cause, status }, message);
      next(new AppError(status, code, message));
    };

    upstreamReq.on("timeout", () => {
      // Node only EMITS timeout; it does not abort. We must.
      upstreamReq.destroy(new UpstreamTimeoutError());
    });

    upstreamReq.on("error", (err: NodeJS.ErrnoException) => {
      if (err instanceof UpstreamTimeoutError) {
        fail(
          504,
          "GATEWAY_TIMEOUT",
          "Upstream did not respond in time",
          "timeout",
        );
      } else if (err instanceof BodyTooLargeError) {
        fail(413, "PAYLOAD_TOO_LARGE", err.message, "body cap");
      } else {
        // ECONNREFUSED (process down), ENOTFOUND (DNS), ECONNRESET (died mid-request)...
        fail(
          502,
          "BAD_GATEWAY",
          "Upstream is unavailable",
          err.code ?? err.message,
        );
      }
    });

    upstreamReq.on("response", (upstreamRes) => {
      settled = true;
      res.writeHead(
        upstreamRes.statusCode ?? 502,
        incomingHeaders(upstreamRes.headers),
      );
      pipeline(upstreamRes, res, (err) => {
        // Upstream died mid-body or the client hung up. The status is already
        // on the wire, so the only honest outcome is a truncated response.
        if (err)
          req.log.warn(
            { err, upstream: target.host },
            "response stream interrupted",
          );
      });
    });

    // The client went away before we finished: do not leave the upstream
    // working on a request nobody will read.
    res.on("close", () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });

    // Stream the request body (if any) to the upstream, counting bytes on the
    // way. For GET this just ends the request.
    pipeline(req, byteCap(opts.maxBodyBytes ?? Infinity), upstreamReq, (err) => {
      if (err && !settled) {
        if (err instanceof BodyTooLargeError) {
          fail(413, "PAYLOAD_TOO_LARGE", err.message, "body cap");
        } else {
          fail(
            502,
            "BAD_GATEWAY",
            "Failed to forward request",
            (err as NodeJS.ErrnoException).code ?? err.message,
          );
        }
      }
    });
  };
}

class UpstreamTimeoutError extends Error {
  constructor() {
    super("upstream timeout");
    this.name = "UpstreamTimeoutError";
  }
}

class BodyTooLargeError extends Error {
  constructor(max: number) {
    super(`Request body exceeds ${max} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/**
 * Pass-through stream that fails once more than `max` bytes have gone by.
 * Destroying it mid-pipeline tears down the upstream request as well: the
 * service sees a truncated body and discards it, and the client gets 413.
 */
function byteCap(max: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > max) callback(new BodyTooLargeError(max));
      else callback(null, chunk);
    },
  });
}

/** Client → upstream: drop hop-by-hop, point Host at the upstream, remember the public host. */
function outgoingHeaders(
  headers: IncomingHttpHeaders,
  upstreamHost: string,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === "host")
      continue;
    out[name] = value;
  }
  // Nginx already sets X-Forwarded-For/Proto at the edge; we pass them through
  // untouched. X-Forwarded-Host is ours to add: the upstream sees Host=its own name.
  if (headers.host && out["x-forwarded-host"] === undefined)
    out["x-forwarded-host"] = headers.host;
  out["host"] = upstreamHost;
  return out;
}

/** Upstream → client: drop hop-by-hop; everything else (incl. set-cookie arrays) is relayed as-is. */
function incomingHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    out[name] = value;
  }
  return out;
}
