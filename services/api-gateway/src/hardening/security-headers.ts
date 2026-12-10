import helmet from "helmet";
import type { RequestHandler } from "express";

/**
 * Response headers that tell the browser what it may NOT do with our answers.
 *
 * Helmet's defaults are tuned for servers that render HTML. A JSON API needs
 * a smaller, stricter set, so every option below is explicit:
 *
 *   Content-Security-Policy: default-src 'none'; frame-ancestors 'none'
 *     If an error page or a JSON body is ever rendered as a document, it may
 *     load nothing and may not be framed. Nothing else applies to an API.
 *   X-Frame-Options: DENY
 *     The pre-CSP spelling of frame-ancestors 'none', for older browsers.
 *   X-Content-Type-Options: nosniff
 *     A browser must trust our Content-Type and never "sniff" JSON as HTML.
 *     This is the one header that closes a real class of XSS on APIs.
 *   Strict-Transport-Security
 *     Browsers ignore it over plain HTTP, so it is harmless in dev and takes
 *     effect by itself the day nginx terminates TLS (Phase 11).
 *   Referrer-Policy: no-referrer
 *     Our URLs may contain ids; they must not leak to third parties.
 *   Cross-Origin-Resource-Policy: same-origin
 *     Blocks <img>/<script> style (no-cors) embedding of our responses.
 *     fetch() with CORS is unaffected: CORS, not CORP, governs that.
 *
 * These are set BEFORE the proxy. Node merges headers set with setHeader()
 * into writeHead(), so they ride along on streamed upstream responses too.
 */
export function securityHeaders(): RequestHandler {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { "default-src": ["'none'"], "frame-ancestors": ["'none'"] },
    },
    xFrameOptions: { action: "deny" },
    strictTransportSecurity: { maxAge: 180 * 24 * 60 * 60, includeSubDomains: true },
    referrerPolicy: { policy: "no-referrer" },
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginOpenerPolicy: false, // only meaningful for documents that open windows
  });
}
