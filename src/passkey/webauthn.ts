import crypto from "node:crypto";
import { p256 } from "@noble/curves/nist.js";

/**
 * Checks WebAuthn assertions, so an approval proves the authenticator signed
 * this ceremony's challenge, not just that someone knows the approval key
 * (audit M10). The approval key comes from PRF, which gives the same output
 * every time; a signature over a fresh challenge can't be replayed or forged
 * without the authenticator's private key, which never leaves it.
 */

/** What the passkey page returns for an `approve` ceremony. */
export interface Assertion {
  /** PRF output for the approval salt: the enrolled approval key. */
  prf: Uint8Array;
  credentialId: Uint8Array;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
}

/** COSE algorithm ids WebAuthn credentials use. */
export const ES256 = -7;
export const EDDSA = -8;
export const RS256 = -257;

export interface Expected {
  challenge: Uint8Array;
  /** Origin the page is served from, e.g. https://bitdrum.xyz or http://localhost:4123. */
  origin: string;
  rpId: string;
}

/**
 * The challenge for one approval: binds a fresh nonce to exactly what the
 * human is shown, so the signature covers this prompt and no other.
 */
export function approvalChallenge(nonce: Uint8Array, shown: unknown): Uint8Array {
  return new Uint8Array(
    crypto
      .createHash("sha256")
      .update(`bitdrum/approval/v1\n${Buffer.from(nonce).toString("hex")}\n${JSON.stringify(shown)}`)
      .digest(),
  );
}

/**
 * Checks that the assertion answers this ceremony: the challenge we issued,
 * from our origin, for our relying party, with the user present and
 * verified (Face ID, Touch ID, PIN). Throws with the reason if not.
 * Returns the bytes the authenticator signed.
 */
export function checkCeremony(a: Assertion, expected: Expected): Uint8Array {
  let client: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    client = JSON.parse(Buffer.from(a.clientDataJSON).toString("utf8"));
  } catch {
    throw new Error("its client data is unreadable");
  }
  if (client.type !== "webauthn.get") throw new Error("it isn't an assertion");
  if (client.challenge !== Buffer.from(expected.challenge).toString("base64url")) throw new Error("it answers a different challenge");
  if (client.origin !== expected.origin || client.crossOrigin === true) throw new Error(`it came from ${String(client.origin)}`);
  const auth = Buffer.from(a.authenticatorData);
  if (auth.length < 37) throw new Error("its authenticator data is too short");
  if (!auth.subarray(0, 32).equals(crypto.createHash("sha256").update(expected.rpId).digest())) throw new Error("it is for another site");
  const flags = auth[32]!;
  if (!(flags & 0x01) || !(flags & 0x04)) throw new Error("the user wasn't verified");
  return new Uint8Array(Buffer.concat([auth, crypto.createHash("sha256").update(a.clientDataJSON).digest()]));
}

/** True if `signature` over `signed` verifies under `spki` (DER, base64) for COSE algorithm `alg`. */
export function verifySignature(spki: string, alg: number, signed: Uint8Array, signature: Uint8Array): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spki, "base64"), format: "der", type: "spki" });
    if (alg === EDDSA) return crypto.verify(null, signed, key, signature);
    if (alg === ES256 || alg === RS256) return crypto.verify("sha256", signed, key, signature);
    return false;
  } catch {
    return false;
  }
}

/** A public key from registration (`getPublicKey()`), if it's one we can check signatures with. */
export function acceptablePublicKey(spki: Uint8Array | undefined, alg: number | undefined): string | undefined {
  // The largest key WebAuthn uses here (RSA-4096) is well under this. These get stored.
  if (!spki || spki.length > 2048 || (alg !== ES256 && alg !== EDDSA && alg !== RS256)) return undefined;
  try {
    crypto.createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
    return Buffer.from(spki).toString("base64");
  } catch {
    return undefined;
  }
}

/** SPKI DER prefix for an uncompressed P-256 point. */
const P256_SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

/**
 * The public keys an ES256 (P-256) signature could have come from: ECDSA
 * lets you recover them from one signature and its message. Of the (usually
 * two) candidates only one is the authenticator's key, and nobody knows the
 * private key of the other, so trusting both is safe; a second signature
 * tells them apart. Empty if the signature isn't ES256.
 */
export function recoverP256Keys(signature: Uint8Array, signed: Uint8Array): string[] {
  let sig: ReturnType<typeof p256.Signature.fromBytes>;
  try {
    sig = p256.Signature.fromBytes(signature, "der");
  } catch {
    return [];
  }
  const digest = crypto.createHash("sha256").update(signed).digest();
  const keys: string[] = [];
  for (const bit of [0, 1]) {
    try {
      const point = sig.addRecoveryBit(bit).recoverPublicKey(digest);
      const spki = Buffer.concat([P256_SPKI_PREFIX, Buffer.from(point.toBytes(false))]).toString("base64");
      // Never trust the arithmetic alone: keep a key only if Node verifies the signature with it.
      if (verifySignature(spki, ES256, signed, signature) && !keys.includes(spki)) keys.push(spki);
    } catch {
      // No point for this recovery bit.
    }
  }
  return keys;
}
