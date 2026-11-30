// API keys let scripts call the same REST API as the browser: Authorization: Bearer qr_...
// Only a SHA-256 hash is stored, so a key can be shown once and never recovered.
import { createHash, randomBytes } from "node:crypto";

export const KEY_PREFIX = "qr_";

export function generateKey(): string {
    return KEY_PREFIX + randomBytes(32).toString("base64url"); // 256 bits of randomness
}

/** Keys are random, not passwords, so an unsalted hash is fine and lets us look them up directly. */
export function hashKey(key: string): string {
    return createHash("sha256").update(key).digest("hex");
}

export const isApiKey = (token: string) => token.startsWith(KEY_PREFIX);

/** What the UI shows to identify a key: "qr_" plus its first 8 characters. */
export const keyPrefix = (key: string) => key.slice(0, KEY_PREFIX.length + 8);