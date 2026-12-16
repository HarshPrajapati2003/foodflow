import { createHash } from "node:crypto";

/**
 * Stable JSON: object keys sorted at every depth, so `{a:1,b:2}` and
 * `{b:2,a:1}` fingerprint the same. JSON.stringify alone would not, and a
 * client that serialises fields in a different order on retry would be told
 * it "reused" its key. Arrays keep their order: order is meaning there.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

/**
 * What "the same request" means: same method, same path, same body. The
 * customer is already the other half of the unique key, so it is not hashed
 * here. Headers are not part of it either: a retry through a different proxy
 * or with a fresh request id is still the same request.
 */
export function fingerprint(method: string, path: string, body: unknown): string {
  return createHash("sha256").update(`${method.toUpperCase()} ${path}\n${canonicalize(body ?? null)}`).digest("hex");
}
