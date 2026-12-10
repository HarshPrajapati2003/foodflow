import { UnauthorizedError } from "@foodflow/common";

/**
 * RFC 6750: `Authorization: Bearer <token>`. Scheme is case-insensitive,
 * exactly one token, nothing after it.
 *
 * Returns undefined when the header is absent (anonymous caller) and throws
 * when it is present but unusable: a client that SENT credentials and got
 * them wrong must hear about it, not be silently treated as anonymous.
 */
export function extractBearerToken(header: string | undefined): string | undefined {
  if (header === undefined || header === "") return undefined;

  const parts = header.trim().split(/\s+/);
  const [scheme, token] = parts;
  if (parts.length !== 2 || scheme?.toLowerCase() !== "bearer" || !token) {
    throw new UnauthorizedError("Malformed Authorization header, expected: Bearer <token>");
  }
  return token;
}
