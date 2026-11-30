import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKey, hashKey, isApiKey, keyPrefix } from "../server/apikeys";

test("keys look like qr_ plus 43 url-safe characters and are unique", () => {
    const a = generateKey(), b = generateKey();
    assert.match(a, /^qr_[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
});
test("the hash is stable, differs per key, and does not contain the key", () => {
    const k = generateKey();
    assert.equal(hashKey(k), hashKey(k));
    assert.notEqual(hashKey(k), hashKey(generateKey()));
    assert.match(hashKey(k), /^[0-9a-f]{64}$/);
    assert.ok(!hashKey(k).includes(k.slice(3, 20)));
});
test("isApiKey tells keys from Auth0 tokens, and the prefix is short and safe to show", () => {
    assert.equal(isApiKey(generateKey()), true);
    assert.equal(isApiKey("eyJhbGciOiJSUzI1NiJ9.payload.sig"), false);
    const k = generateKey();
    assert.equal(keyPrefix(k).length, 11);
    assert.ok(k.startsWith(keyPrefix(k)));
});