import { randomUUID } from "node:crypto";
import {
  calculateJwkThumbprint,
  type CryptoKey,
  exportJWK,
  importPKCS8,
  type JWK,
  type KeyObject,
  SignJWT,
} from "jose";

/**
 * Access tokens, signed with RS256 (RSA + SHA-256).
 *
 * Why asymmetric (RS256) and not HS256 (shared secret)?
 *   HS256: whoever can VERIFY can also FORGE, because it is one secret. Every
 *   service that checks tokens would hold the key that mints them. One leak
 *   anywhere = attacker mints admin tokens.
 *   RS256: only Auth Service holds the private key. Everyone else gets the
 *   public key from /.well-known/jwks.json and can verify but never sign.
 *
 * Claims (RFC 7519):
 *   iss  who issued it            (gateway rejects tokens from anyone else)
 *   aud  who it is for            (a token for another audience is rejected)
 *   sub  the user id
 *   iat / exp  issued-at / expiry (short: 15 min; refresh tokens handle longevity)
 *   jti  unique token id          (lets us deny-list a specific token later)
 *   role our custom claim         (gateway enforces RBAC without calling Auth)
 *
 * kid = RFC 7638 thumbprint of the public key. Deterministic, so the same key
 * always gets the same id, and rotating keys means publishing two kids for a while.
 */
export interface TokenServiceOptions {
  privateKeyPem: string; // PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----")
  issuer: string;
  audience: string;
  accessTokenTtlSeconds: number;
}

export interface AccessTokenSubject {
  id: string;
  role: string;
}

export interface IssuedToken {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: number; // seconds
}

export class TokenService {
  private constructor(
    private readonly privateKey: CryptoKey | KeyObject,
    private readonly publicJwk: JWK,
    private readonly kid: string,
    private readonly opts: TokenServiceOptions,
  ) {}

  /** Async because key import is async (WebCrypto). Called once at boot. */
  static async create(opts: TokenServiceOptions): Promise<TokenService> {
    // extractable: we need to EXPORT the public half for JWKS. The private half
    // stays in this process regardless; "extractable" only governs the export API.
    const privateKey = await importPKCS8(opts.privateKeyPem, "RS256", { extractable: true });
    const publicJwk = await derivePublicJwk(privateKey);
    const kid = await calculateJwkThumbprint(publicJwk);
    return new TokenService(privateKey, publicJwk, kid, opts);
  }

  async issueAccessToken(subject: AccessTokenSubject): Promise<IssuedToken> {
    const accessToken = await new SignJWT({ role: subject.role })
      .setProtectedHeader({ alg: "RS256", kid: this.kid, typ: "JWT" })
      .setIssuer(this.opts.issuer)
      .setAudience(this.opts.audience)
      .setSubject(subject.id)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${this.opts.accessTokenTtlSeconds}s`)
      .sign(this.privateKey);

    return { accessToken, tokenType: "Bearer", expiresIn: this.opts.accessTokenTtlSeconds };
  }

  /** The JWKS document: public material only. Safe to serve to anyone. */
  jwks(): { keys: JWK[] } {
    return { keys: [{ ...this.publicJwk, kid: this.kid, use: "sig", alg: "RS256" }] };
  }

  get issuer(): string {
    return this.opts.issuer;
  }
  get audience(): string {
    return this.opts.audience;
  }
}

/** Export only the public parts (n, e, kty). The private exponent never leaves the process. */
async function derivePublicJwk(privateKey: CryptoKey | KeyObject): Promise<JWK> {
  const full = await exportJWK(privateKey);
  if (full.kty !== "RSA" || !full.n || !full.e) {
    throw new Error("JWT private key must be an RSA key");
  }
  return { kty: full.kty, n: full.n, e: full.e };
}
