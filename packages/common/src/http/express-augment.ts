import type { Logger } from "@foodflow/logger";
import type { AuthenticatedUser } from "./user-context.js";

/**
 * Fields our middleware attaches to every Express request.
 *
 * This is TypeScript "module augmentation": we add properties to Express's
 * own Request interface so `req.id` and `req.log` are typed everywhere.
 *
 * Why "express-serve-static-core" and not "express"?
 * The `req` parameter of RequestHandler is typed from express-serve-static-core,
 * and @types/express merely re-exports it. Augmenting "express" would only
 * affect code that names the `express.Request` type explicitly.
 */
declare module "express-serve-static-core" {
  interface Request {
    /** Correlation id: taken from `x-request-id` if the caller sent one, else generated. */
    id: string;
    /** Child logger that already carries requestId, method, url. */
    log: Logger;
    /** Output of the validate() middleware. */
    validated?: { body: unknown; query: unknown; params: unknown };
    /** Identity forwarded by the API Gateway (x-user-id / x-user-role). Absent for anonymous calls. */
    user?: AuthenticatedUser;
  }
}

export {};
