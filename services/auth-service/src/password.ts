import { hash, verify } from "@node-rs/argon2";

/**
 * Password hashing with argon2id.
 *
 * Why not bcrypt? bcrypt is fine but caps input at 72 bytes and is not
 * memory-hard. argon2id (winner of the Password Hashing Competition, 2015) costs
 * attackers RAM as well as CPU, which is what makes GPU cracking expensive.
 *
 * Parameters follow the OWASP minimum (2024): 19 MiB memory, 2 iterations,
 * 1 lane. On a laptop one hash takes ~40-80 ms. That is deliberate: a login
 * costs us 50 ms once; a brute-force attacker pays it per guess.
 *
 * The output is a PHC string that embeds algorithm, parameters and salt, e.g.
 *   $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
 * so parameters can be raised later and old hashes still verify.
 */
// Variant: argon2id is the library default (the exported `Algorithm` enum is a
// const enum, which our verbatimModuleSyntax setting forbids importing).
// The test asserts the "$argon2id$" prefix, so a silent default change would fail CI.
const PARAMS = {
  memoryCost: 19_456, // KiB
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(plain: string): Promise<string> {
  return hash(plain, PARAMS);
}

/**
 * Returns false for a wrong password AND for a malformed hash. Never throws:
 * a login route must not leak "hash corrupt" vs "wrong password" to a caller.
 */
export async function verifyPassword(storedHash: string, plain: string): Promise<boolean> {
  try {
    return await verify(storedHash, plain);
  } catch {
    return false;
  }
}
