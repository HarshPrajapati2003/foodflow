import { describe, expect, it } from "vitest";
import { extractBearerToken } from "./bearer.js";

describe("extractBearerToken", () => {
  it("returns undefined when no header is present", () => {
    expect(extractBearerToken(undefined)).toBeUndefined();
    expect(extractBearerToken("")).toBeUndefined();
  });

  it("accepts a case-insensitive scheme and trims whitespace", () => {
    expect(extractBearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    expect(extractBearerToken("  bearer   abc  ")).toBe("abc");
  });

  it("rejects other schemes, missing tokens and extra parts", () => {
    for (const bad of ["Basic dXNlcjpwdw==", "Bearer", "Bearer a b", "abc.def.ghi"]) {
      expect(() => extractBearerToken(bad)).toThrow(/Malformed Authorization/);
    }
  });
});
