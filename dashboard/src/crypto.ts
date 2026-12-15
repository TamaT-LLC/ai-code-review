import blakejs from "blakejs";
import nacl from "tweetnacl";

export interface SessionData {
  v?: number;
  token: string;
  login: string;
  name: string;
  avatarUrl: string;
  role: string;
  exp: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return base64ToBytes(padded + "=".repeat(padLen));
}

/**
 * Pure-JS implementation of libsodium `crypto_box_seal` required by
 * GitHub Actions Secrets API (`PUT /repos/{owner}/{repo}/actions/secrets/{name}`).
 *
 * Spec:
 *   ephemeral = crypto_box_keypair()
 *   nonce = blake2b(ephemeral_pk || recipient_pk, outlen = 24)
 *   ciphertext = crypto_box_easy(plaintext, nonce, recipient_pk, ephemeral_sk)
 *   output = base64(ephemeral_pk || ciphertext)
 */
export function sealGitHubActionsSecret(
  secretPlaintext: string,
  recipientPublicKeyBase64: string
): string {
  const recipientPk = base64ToBytes(recipientPublicKeyBase64);
  if (recipientPk.length !== nacl.box.publicKeyLength) {
    throw new Error(`Invalid GitHub Actions public key length: ${recipientPk.length}`);
  }

  const ephemeral = nacl.box.keyPair();
  const nonceInput = new Uint8Array(ephemeral.publicKey.length + recipientPk.length);
  nonceInput.set(ephemeral.publicKey, 0);
  nonceInput.set(recipientPk, ephemeral.publicKey.length);

  const nonce = blakejs.blake2b(nonceInput, undefined, nacl.box.nonceLength);
  const messageBytes = new TextEncoder().encode(secretPlaintext);
  const boxed = nacl.box(messageBytes, nonce, recipientPk, ephemeral.secretKey);

  const sealed = new Uint8Array(ephemeral.publicKey.length + boxed.length);
  sealed.set(ephemeral.publicKey, 0);
  sealed.set(boxed, ephemeral.publicKey.length);

  return bytesToBase64(sealed);
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(secret);
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Encrypts session data (containing user's GitHub OAuth token) using AES-256-GCM
 * so the token is unreadable even client-side and tamper-proof without a database.
 */
export async function encryptSessionCookie(
  data: SessionData,
  sessionSecret: string
): Promise<string> {
  const key = await deriveAesKey(sessionSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const cipherBytes = new Uint8Array(cipherBuf);

  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return bytesToBase64Url(combined);
}

export async function decryptSessionCookie(
  cookieVal: string,
  sessionSecret: string
): Promise<SessionData | null> {
  try {
    const combined = base64UrlToBytes(cookieVal);
    if (combined.length < 28) return null;
    const iv = combined.slice(0, 12);
    const cipher = combined.slice(12);
    const key = await deriveAesKey(sessionSecret);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf)) as SessionData;
    if (!parsed || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    if (!parsed.token || !parsed.login) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function generateRandomState(): string {
  const buf = crypto.getRandomValues(new Uint8Array(24));
  return bytesToBase64Url(buf);
}

/**
 * Encrypts an arbitrary secret string (such as DEFAULT_GEMINI_API_KEY stored in KV)
 * with AES-256-GCM derived from SESSION_SECRET so KV never holds plaintext secrets.
 */
export async function encryptSecretAtRest(
  plaintext: string,
  masterSecret: string
): Promise<string> {
  const key = await deriveAesKey(masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const cipherBytes = new Uint8Array(cipherBuf);

  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return bytesToBase64Url(combined);
}

export async function decryptSecretAtRest(
  encrypted: string,
  masterSecret: string
): Promise<string | null> {
  try {
    const combined = base64UrlToBytes(encrypted);
    if (combined.length < 16) return null;
    const iv = combined.slice(0, 12);
    const cipher = combined.slice(12);
    const key = await deriveAesKey(masterSecret);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return new TextDecoder().decode(plainBuf);
  } catch {
    return null;
  }
}
