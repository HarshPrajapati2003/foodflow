import { Router } from "express";
import { validate } from "@foodflow/common";
import type { AuthService } from "./auth-service.js";
import { type LoginInput, loginSchema, type RegisterInput, registerSchema } from "./schemas.js";

/**
 * HTTP layer only: validate, call the use case, shape the response.
 * Express 5 forwards rejected promises to the error handler, so no try/catch.
 */
export function authRouter(auth: AuthService): Router {
  const router = Router();

  // 201 Created. Body deliberately excludes the hash (toPublicUser).
  router.post("/register", validate({ body: registerSchema }), async (req, res) => {
    const input = req.validated?.body as RegisterInput; // populated by validate()
    const user = await auth.register(input);
    res.status(201).json({ data: { user } });
  });

  // 200 with the user and a short-lived access token. Milestone 3.3 adds the
  // refresh-token cookie; the request contract does not change.
  router.post("/login", validate({ body: loginSchema }), async (req, res) => {
    const input = req.validated?.body as LoginInput;
    const result = await auth.login(input);
    // Tokens are credentials: never let a shared cache store this response.
    res.set("Cache-Control", "no-store");
    res.json({ data: result });
  });

  return router;
}
