// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Secrets (plan section 9: "API keys are stored encrypted with
 * RCSEARCH_SECRET_KEY").
 *
 * AES-256-GCM with a key derived from the key per secret: the salt is random and
 * lives in the envelope, so the same plaintext does not become the same
 * ciphertext twice. GCM brings the integrity check along, which is why decryption
 * throws on a wrong key or tampered data instead of returning nonsense.
 *
 *   v1:<salt b64>:<iv b64>:<tag b64>:<ciphertext b64>
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const VERSION = "v1";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

function deriveKey(key: string, salt: Buffer): Buffer {
  // scrypt instead of a plain hash function: the key comes from an environment
  // variable and is therefore guessable if somebody reads the store.
  return scryptSync(key, salt, KEY_BYTES);
}

export function encryptSecret(plain: string, key: string): string {
  if (!key) throw new Error("Encryption without a key: RCSEARCH_SECRET_KEY is missing.");
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(key, salt), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [
    VERSION,
    salt.toString("base64"),
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    encrypted.toString("base64"),
  ].join(":");
}

export function decryptSecret(cipherText: string, key: string): string {
  if (!key) throw new Error("Decryption without a key: RCSEARCH_SECRET_KEY is missing.");
  // Cache per ciphertext (K-016): `scryptSync` costs around 40 ms per call and
  // blocks the event loop while doing so, but the service reads the settings on
  // every request. A ciphertext carries its salt, so it always yields the same
  // plaintext — the entry stays valid until somebody stores the value anew (new
  // ciphertext) or the key changes.
  const cached = PLAIN_CACHE.get(cipherText);
  if (cached !== undefined && cached.key !== key) {
    // A changed key must not leave the old plaintext in memory: the ciphertext
    // is not readable with it, and the service should not be able to either.
    PLAIN_CACHE.delete(cipherText);
  }
  if (cached !== undefined && cached.key === key && cached.expiresAt > Date.now()) {
    // LRU: the entry in use moves to the end.
    PLAIN_CACHE.delete(cipherText);
    PLAIN_CACHE.set(cipherText, cached);
    return cached.plain;
  }
  const plain = decryptUncached(cipherText, key);
  if (PLAIN_CACHE.size >= MAX_PLAIN_ENTRIES) {
    const oldest = PLAIN_CACHE.keys().next().value;
    if (oldest !== undefined) PLAIN_CACHE.delete(oldest);
  }
  PLAIN_CACHE.set(cipherText, { key, plain, expiresAt: Date.now() + PLAIN_TTL_MS });
  return plain;
}

/**
 * Upper bound and lifetime of the cache. The deadline is the price for not
 * keeping the old plaintext in memory until the process ends after a secret was
 * changed or deleted (the LRU only kicks in beyond 64 entries). 60 s are enough
 * for the calls per request and match the login cache.
 */
const MAX_PLAIN_ENTRIES = 64;
const PLAIN_TTL_MS = 60_000;
const PLAIN_CACHE = new Map<string, { key: string; plain: string; expiresAt: number }>();

function decryptUncached(cipherText: string, key: string): string {
  const malformed = (): Error =>
    new Error("Decryption failed: the value is no valid ciphertext (format v1:salt:iv:tag:data).");

  const parts = cipherText.split(":");
  if (parts.length !== 5 || parts[0] !== VERSION) throw malformed();
  const [, salt, iv, tag, data] = parts as [string, string, string, string, string];

  const decipher = createDecipheriv("aes-256-gcm", deriveKey(key, Buffer.from(salt, "base64")), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    // The GCM tag is the only honest answer: wrong key and tampered data look
    // identical, and neither may slip through.
    throw new Error("Decryption failed: wrong key or tampered data.");
  }
}
