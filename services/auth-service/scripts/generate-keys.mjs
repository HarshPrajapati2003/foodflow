#!/usr/bin/env node
// Generate the RS256 signing key pair for local development.
//   pnpm --filter @foodflow/auth-service keys:generate
// Writes keys/private.pem (PKCS#8) and keys/public.pem (SPKI). The keys/ folder is
// git-ignored and docker-ignored: a private key must never be committed or baked
// into an image. Production keys come from a secrets manager / KMS (Phase 11).
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const keysDir = join(dirname(fileURLToPath(import.meta.url)), "..", "keys");
const privatePath = join(keysDir, "private.pem");
const publicPath = join(keysDir, "public.pem");

if (existsSync(privatePath) && !process.argv.includes("--force")) {
  console.log(`keys already exist at ${keysDir} (use --force to overwrite; existing tokens would stop verifying)`);
  process.exit(0);
}

// 2048 bits is the current minimum for RSA signatures; 3072 if you want margin past 2030.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
mkdirSync(keysDir, { recursive: true });
// mode 0o600: owner read/write only (respected on Linux/macOS; Windows ignores it).
writeFileSync(privatePath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
writeFileSync(publicPath, publicKey.export({ type: "spki", format: "pem" }));
console.log(`wrote ${privatePath}\nwrote ${publicPath}`);
