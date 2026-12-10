import type { Route } from "./routes.js";

declare module "express-serve-static-core" {
  interface Locals {
    /** Set by the route matcher; read by the proxy. */
    route?: Route;
  }
}

export {};
