import type { RequestHandler } from "express";
import type { ZodType } from "zod";
import { ValidationError } from "../errors.js";

export interface ValidationSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validate body / query / params with Zod and expose the parsed result on
 * `req.validated`. Why not mutate req.body in place?
 *  - Express 5 makes req.query a getter (read-only), so we cannot overwrite it.
 *  - Keeping raw and validated separate makes it obvious which one handlers
 *    should use: always `req.validated`.
 *
 * Security note: validation is the first line of defence against injection.
 * A Zod schema with `.strict()` rejects unknown keys, so a client cannot
 * smuggle `{ "role": "admin" }` into a profile update.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    const issues: Array<{ location: string; path: string; message: string }> = [];
    const out: { body: unknown; query: unknown; params: unknown } = {
      body: req.body,
      query: req.query,
      params: req.params,
    };

    for (const location of ["body", "query", "params"] as const) {
      const schema = schemas[location];
      if (!schema) continue;
      const result = schema.safeParse(req[location]);
      if (result.success) {
        out[location] = result.data;
      } else {
        for (const issue of result.error.issues) {
          issues.push({ location, path: issue.path.join("."), message: issue.message });
        }
      }
    }

    if (issues.length > 0) {
      next(new ValidationError(issues));
      return;
    }

    req.validated = out;
    next();
  };
}
