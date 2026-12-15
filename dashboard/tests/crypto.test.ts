import assert from "node:assert/strict";
import test from "node:test";
import blakejs from "blakejs";
import nacl from "tweetnacl";
import {
  decryptSecretAtRest,
  decryptSessionCookie,
  encryptSecretAtRest,
  encryptSessionCookie,
  sealGitHubActionsSecret,
  type SessionData,
} from "../src/crypto.ts";

test("encryptSecretAtRest roundtrips AES-256-GCM and rejects wrong key", async () => {
  const enc = await encryptSecretAtRest("AIzaSy-kv-stored-key", "master-session-secret");
  assert.ok(!enc.includes("AIzaSy"));
  assert.equal(await decryptSecretAtRest(enc, "master-session-secret"), "AIzaSy-kv-stored-key");
  assert.equal(await decryptSecretAtRest(enc, "wrong-secret"), null);
});

test("sealGitHubActionsSecret matches libsodium crypto_box_seal decryption", () => {
  const recipient = nacl.box.keyPair();
  const recipientPkB64 = Buffer.from(recipient.publicKey).toString("base64");
  const plaintext = "AIzaSy-test-gemini-secret-12345";

  const sealedB64 = sealGitHubActionsSecret(plaintext, recipientPkB64);
  const sealed = new Uint8Array(Buffer.from(sealedB64, "base64"));

  // First 32 bytes = ephemeral public key; remainder = nacl.box ciphertext
  const ephPk = sealed.subarray(0, 32);
  const boxed = sealed.subarray(32);
  const nonceInput = new Uint8Array(64);
  nonceInput.set(ephPk, 0);
  nonceInput.set(recipient.publicKey, 32);
  const nonce = blakejs.blake2b(nonceInput, undefined, 24);

  const opened = nacl.box.open(boxed, nonce, ephPk, recipient.secretKey);
  assert.ok(opened, "Sealed box must decrypt cleanly with recipient secret key");
  assert.equal(new TextDecoder().decode(opened), plaintext);
});

test("encryptSessionCookie roundtrips and rejects tampered or expired sessions", async () => {
  const secret = "super-secret-session-key-for-tests";
  const payload: SessionData = {
    token: "gho_test_user_token",
    login: "TakehiroT",
    name: "Takehiro Tanaka",
    avatarUrl: "https://github.com/TakehiroT.png",
    role: "admin",
    exp: Date.now() + 60_000,
  };

  const cookie = await encryptSessionCookie(payload, secret);
  assert.ok(!cookie.includes("gho_test_user_token"), "Token must not appear in plaintext");

  const restored = await decryptSessionCookie(cookie, secret);
  assert.deepEqual(restored, payload);

  // Wrong secret rejected
  assert.equal(await decryptSessionCookie(cookie, "wrong-secret"), null);

  // Tampered ciphertext rejected
  const tampered = `${cookie.slice(0, -2)}AA`;
  assert.equal(await decryptSessionCookie(tampered, secret), null);

  // Expired session rejected
  const expiredCookie = await encryptSessionCookie({ ...payload, exp: Date.now() - 1000 }, secret);
  assert.equal(await decryptSessionCookie(expiredCookie, secret), null);
});
