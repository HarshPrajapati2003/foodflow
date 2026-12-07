import { describe, expect, it } from "vitest";
import { createLogger } from "./index.js";

describe("createLogger", () => {
  it("creates a logger bound to the service name", () => {
    const logger = createLogger({ serviceName: "test-service", pretty: false, level: "debug" });
    expect(logger.level).toBe("debug");
    expect(logger.bindings()).toMatchObject({ service: "test-service" });
  });

  it("child loggers inherit bindings and add their own", () => {
    const logger = createLogger({ serviceName: "test-service", pretty: false });
    const child = logger.child({ requestId: "abc" });
    expect(child.bindings()).toMatchObject({ service: "test-service", requestId: "abc" });
  });
});
