import type { Logger } from "@foodflow/logger";
import { Kafka, logLevel, type KafkaConfig, type logCreator } from "kafkajs";

export interface KafkaConnectionOptions {
  /** Shown in broker logs and Kafka UI as the client's name. Use the service name. */
  clientId: string;
  /** host:port list. Inside compose: kafka:9092. From the host: localhost:29092. */
  brokers: string[];
  logger: Logger;
  /** Override kafkajs's connection retry. Defaults suit a service that must outlive a broker restart. */
  retry?: KafkaConfig["retry"];
}

/** kafkajs levels to pino levels, so broker chatter lands in the same JSON stream with the same `service` field. */
const PINO_LEVEL: Record<number, "error" | "warn" | "info" | "debug"> = {
  [logLevel.ERROR]: "error",
  [logLevel.WARN]: "warn",
  [logLevel.INFO]: "info",
  [logLevel.DEBUG]: "debug",
};

function pinoLogCreator(logger: Logger): logCreator {
  const kafkaLog = logger.child({ component: "kafkajs" });
  return () =>
    ({ level, log }) => {
      const { message, timestamp: _ts, logger: _namespace, ...rest } = log;
      const method = PINO_LEVEL[level] ?? "info";
      kafkaLog[method](rest, message);
    };
}

/**
 * One Kafka handle per process. Producers and consumers are created from it;
 * it holds no connection itself until one of them connects.
 *
 * Why kafkajs (ADR-035): pure JavaScript, no native binary to build on three
 * operating systems, and the API every tutorial and most teams already know.
 * Its weakness, no releases since 2023, is contained here: nothing outside
 * this package imports it.
 */
export function createKafka(opts: KafkaConnectionOptions): Kafka {
  return new Kafka({
    clientId: opts.clientId,
    brokers: opts.brokers,
    logLevel: logLevel.INFO,
    logCreator: pinoLogCreator(opts.logger),
    // A broker restart takes seconds; a deploy of the whole stack, longer.
    // 10 attempts with exponential backoff from 300 ms covers roughly a minute.
    retry: opts.retry ?? { initialRetryTime: 300, maxRetryTime: 10_000, retries: 10 },
  });
}

export type { Kafka } from "kafkajs";
