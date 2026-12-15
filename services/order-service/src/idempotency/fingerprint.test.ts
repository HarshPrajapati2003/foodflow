import { describe, expect, it } from "vitest";
import { canonicalize, fingerprint } from "./fingerprint.js";

describe("fingerprint", () => {
  it("canonicalizes key order at every depth and drops undefined, but keeps array order", () => {
    expect(canonicalize({ b: 1, a: { d: [2, 1], c: undefined } })).toBe('{"a":{"d":[2,1]},"b":1}');
    expect(canonicalize([{ z: 1, y: 2 }, null, "s"])).toBe('[{"y":2,"z":1},null,"s"]');
    expect(canonicalize(undefined)).toBe("null");
  });

  it("is the same for the same request however the client serialised it, and differs by method, path or body", () => {
    const a = fingerprint("post", "/orders", { addressId: "x", note: "n" });
    expect(fingerprint("POST", "/orders", { note: "n", addressId: "x" })).toBe(a);
    expect(a).toHaveLength(64);
    expect(fingerprint("PUT", "/orders", { addressId: "x", note: "n" })).not.toBe(a);
    expect(fingerprint("POST", "/orders/1/cancel", { addressId: "x", note: "n" })).not.toBe(a);
    expect(fingerprint("POST", "/orders", { addressId: "y", note: "n" })).not.toBe(a);
  });
});
