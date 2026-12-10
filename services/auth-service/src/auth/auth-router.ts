import { type CookieOptions, type Response, Router } from "express";
import { requireRole, requireUser, UnauthorizedError, validate } from "@foodflow/common";
import type { AuthService, SessionResult } from "./auth-service.js";
import { type LoginInput, loginSchema, type RegisterInput, registerSchema } from "./schemas.js";

export const REFRESH_COOKIE = "foodflow_refresh";

export interface AuthRouterOptions {
  /** true in production: cookie only over HTTPS. false locally (plain http://localhost). */
  secureCookies: boolean;
}

/**
 * HTTP layer only: validate, call the use case, shape the response.
 * Express 5 forwards rejected promises to the error handler, so no try/catch.
 *
 * Where each token lives, and why:
 *   access token  -> JSON body. The SPA keeps it in memory and sends it as
 *                    `Authorization: Bearer`. Short-lived, never persisted.
 *   refresh token -> HttpOnly cookie. JavaScript cannot read it, so an XSS
 *                    bug cannot steal the long-lived credential. Path-scoped to
 *                    /auth so the browser never sends it to other routes.
 */
export function authRouter(auth: AuthService, opts: AuthRouterOptions): Router {
  const router = Router();

  const cookieOptions = (maxAgeMs: number): CookieOptions => ({
    httpOnly: true, // not readable from document.cookie
    secure: opts.secureCookies, // HTTPS only (production)
    sameSite: "strict", // never sent on cross-site requests: CSRF defence for free
    path: "/auth", // only /auth/* requests carry it
    maxAge: maxAgeMs,
  });

  const sendSession = (res: Response, session: SessionResult): void => {
    const { refreshToken, ...body } = session;
    const maxAgeMs = refreshToken.record.expiresAt.getTime() - Date.now();
    res.cookie(REFRESH_COOKIE, refreshToken.raw, cookieOptions(maxAgeMs));
    // Tokens are credentials: never let a shared cache store this response.
    res.set("Cache-Control", "no-store");
    res.json({ data: body });
  };

  const readRefreshCookie = (cookies: unknown): string => {
    const value = (cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
    if (typeof value !== "string" || value.length === 0) {
      throw new UnauthorizedError("Missing refresh token");
    }
    return value;
  };

  // 201 Created. Body deliberately excludes the hash (toPublicUser).
  router.post("/register", validate({ body: registerSchema }), async (req, res) => {
    const input = req.validated?.body as RegisterInput; // populated by validate()
    const user = await auth.register(input);
    res.status(201).json({ data: { user } });
  });

  router.post("/login", validate({ body: loginSchema }), async (req, res) => {
    const input = req.validated?.body as LoginInput;
    sendSession(res, await auth.login(input));
  });

  // No body: the only input is the cookie. Rotates it on every call.
  router.post("/refresh", async (req, res) => {
    sendSession(res, await auth.refresh(readRefreshCookie(req.cookies)));
  });

  // The first route that needs an identity. No token parsing here: the gateway
  // did that and forwarded x-user-id (read by userContext() in app.ts).
  router.get("/me", requireUser(), async (req, res) => {
    const user = await auth.me(req.user!.id);
    res.set("Cache-Control", "no-store");
    res.json({ data: { user } });
  });

  // Admin-only. The gateway's route table already says roles: ["ADMIN"] for
  // /auth/admin; this check is the service's own guarantee (defence in depth).
  router.get("/admin/users", requireRole("ADMIN"), async (_req, res) => {
    const users = await auth.listUsers();
    res.set("Cache-Control", "no-store");
    res.json({ data: { users } });
  });

  // Idempotent: logging out twice is fine. Always clears the cookie.
  router.post("/logout", async (req, res) => {
    const raw = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
    if (typeof raw === "string" && raw.length > 0) {
      await auth.logout(raw);
    }
    res.clearCookie(REFRESH_COOKIE, cookieOptions(0));
    res.status(204).end();
  });

  return router;
}
