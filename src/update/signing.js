// Release signatures. The update server is plain FTP, so a downloaded release
// is trusted only if its manifest carries an Ed25519 signature from the
// release key. The private key stays with whoever publishes releases
// (~/.edith-release); the public key ships in release-key.js.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { RELEASE_PUBLIC_KEYS } from "./release-key.js";

export const MAX_SIGNATURE_CHARS = 512;

export function generateReleaseKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

export function signRelease(bytes, privateKeyPem) {
  return sign(null, bytes, createPrivateKey(privateKeyPem)).toString("base64");
}

// True when any trusted key signed these exact bytes. Several keys allow a
// new key to be introduced by a release signed with the old one.
export function verifyRelease(bytes, signatureText, publicKeys = RELEASE_PUBLIC_KEYS) {
  const text = String(signatureText ?? "").trim();
  if (!text || text.length > MAX_SIGNATURE_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  const signature = Buffer.from(text, "base64");
  return publicKeys.some((pem) => {
    try { return verify(null, bytes, createPublicKey(pem), signature); }
    catch { return false; }
  });
}
