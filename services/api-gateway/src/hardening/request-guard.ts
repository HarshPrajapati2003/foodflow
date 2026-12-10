import type { RequestHandler } from "express";
import { AppError } from "@foodflow/common";

export interface RequestGuardOptions {
  /** Largest request body we will forward. Bodies without Content-Length are capped in the proxy stream. */
  maxBodyBytes: number;
  /** Path + query. Browsers manage ~2k; anything longer is a probe or a bug. */
  maxUrlLength?: number;
}

const ALLOWED_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const METHOD_SET = new Set(ALLOWED_METHODS);
/** Backslash, control characters and DEL have no place in a URL we are willing to route. */
const FORBIDDEN_CHARS = /[\\\u0000-\u001f\u007f]/;

/**
 * The gateway never parses a body, so "validation" here means validating the
 * ENVELOPE: method, path, size and media type. Each check is a cheap rejection
 * of something no legitimate client sends, done once at the edge instead of
 * in every service.
 *
 *   405  a method we never route (TRACE echoes requests, CONNECT opens tunnels)
 *   414  URL longer than any browser would send
 *   400  path with dot-segments ("/a/../b"), raw or percent-encoded, or junk
 *        characters. The route decision is made on the path the CLIENT sent;
 *        if an upstream normalised it differently, the route check and the
 *        request would disagree. Refusing ambiguity is cheaper than resolving it.
 *   413  Content-Length above the cap, refused before a single body byte is read
 *   415  a body that is not JSON. Every FoodFlow endpoint speaks JSON, and an
 *        HTML <form> cannot send application/json, which closes form-based CSRF.
 */
export function requestGuard(opts: RequestGuardOptions): RequestHandler {
  const maxUrl = opts.maxUrlLength ?? 2048;
  return (req, res, next) => {
    if (!METHOD_SET.has(req.method)) {
      res.setHeader("Allow", ALLOWED_METHODS.join(", "));
      next(new AppError(405, "METHOD_NOT_ALLOWED", `Method ${req.method} is not supported`));
      return;
    }
    if (req.originalUrl.length > maxUrl) {
      next(new AppError(414, "URI_TOO_LONG", `URL exceeds ${maxUrl} characters`));
      return;
    }
    if (!isCleanPath(req.path)) {
      next(new AppError(400, "INVALID_PATH", "Request path contains disallowed segments"));
      return;
    }

    const lengthHeader = req.headers["content-length"];
    const declared = lengthHeader === undefined ? 0 : Number(lengthHeader);
    if (declared > opts.maxBodyBytes) {
      next(
        new AppError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${opts.maxBodyBytes} bytes`),
      );
      return;
    }

    const hasBody = declared > 0 || req.headers["transfer-encoding"] !== undefined;
    if (hasBody && !isJson(req.headers["content-type"])) {
      next(
        new AppError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Request bodies must be application/json",
        ),
      );
      return;
    }
    next();
  };
}

function isJson(contentType: string | undefined): boolean {
  return contentType !== undefined && /^application\/json\s*(;|$)/i.test(contentType.trim());
}

function isCleanPath(path: string): boolean {
  if (FORBIDDEN_CHARS.test(path)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false; // malformed percent-encoding such as "%zz"
  }
  if (FORBIDDEN_CHARS.test(decoded)) return false;
  return !decoded.split("/").some((segment) => segment === "." || segment === "..");
}
