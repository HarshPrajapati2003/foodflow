import pino, { type Logger, type LoggerOptions } from "pino";

export type { Logger };

export interface LoggerConfig {
  /** Appears on every line as `service`. Lets you filter one service in Grafana/Loki. */
  serviceName: string;
  /** fatal | error | warn | info | debug | trace. Default: info */
  level?: string;
  /** Default: process.env.NODE_ENV ?? "development" */
  env?: string;
  /** Human-readable output. Default: true unless env === "production" */
  pretty?: boolean;
}

/**
 * Fields that must never reach a log file. Pino replaces them before serialising.
 * Paths use pino's redact syntax: `*` matches one level.
 */
const REDACT_PATHS = [
  "password",
  "*.password",
  "passwordHash",
  "*.passwordHash",
  "token",
  "*.token",
  "accessToken",
  "*.accessToken",
  "refreshToken",
  "*.refreshToken",
  "secret",
  "*.secret",
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers[\"set-cookie\"]",
];

/**
 * Create the root logger for a service.
 *
 * Why Pino, why JSON?
 *  - In production, logs are not read by humans in a terminal. They are shipped
 *    to a log store (Loki, Elasticsearch, CloudWatch) and *queried*. JSON with
 *    stable field names is queryable; "User 42 logged in from 1.2.3.4" is not.
 *  - Pino serialises on the hot path as cheaply as possible and offloads
 *    pretty-printing/transport to a worker thread. Winston formats in-process
 *    and is several times slower per line. At 1,000 req/s with 3 lines per
 *    request, that difference is measurable CPU.
 *  - Child loggers (`logger.child({ requestId })`) let every line in a request
 *    carry the same correlation id without passing it around by hand.
 */
export function createLogger(cfg: LoggerConfig): Logger {
  const env = cfg.env ?? process.env["NODE_ENV"] ?? "development";
  const pretty = cfg.pretty ?? env !== "production";

  const options: LoggerOptions = {
    level: cfg.level ?? "info",
    base: { service: cfg.serviceName, env, pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    // Emit `"level":"info"` instead of pino's default numeric `"level":30`.
    // Numeric is marginally faster; string is what every log UI expects.
    formatters: {
      level: (label) => ({ level: label }),
    },
  };

  if (pretty) {
    options.transport = {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss.l",
        ignore: "pid,hostname,service,env",
        messageFormat: "[{service}] {msg}",
      },
    };
  }

  return pino(options);
}
