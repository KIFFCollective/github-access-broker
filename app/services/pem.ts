/**
 * Turn the private key an operator pastes into Executor's account form into PKCS#8 DER bytes,
 * the only RSA private key format WebCrypto imports.
 *
 * GitHub hands out keys as PKCS#1 PEM ("BEGIN RSA PRIVATE KEY"). App code runs in a Worker, so
 * there is no `node:crypto` to read PKCS#1 directly; we wrap the PKCS#1 bytes in a PKCS#8
 * envelope ourselves. That envelope is a fixed ASN.1 structure, small enough to build by hand.
 *
 * Single-line form fields often lose the PEM's line breaks, or people paste the key with literal
 * "\n" sequences or base64-encode the whole file. All three are accepted.
 */

import { BrokerError } from "./errors.js";

const PEM_PATTERN = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END (RSA )?PRIVATE KEY-----/;

/** Return PKCS#8 DER bytes for the pasted key, or throw `invalid_private_key`. */
export function privateKeyToPkcs8(input: string): Uint8Array<ArrayBuffer> {
  const pem = findPem(input.trim());
  const match = PEM_PATTERN.exec(pem);
  if (!match) {
    throw invalidKey("expected a PEM private key from the GitHub App settings page");
  }
  if (match[1] !== match[3]) {
    throw invalidKey("the BEGIN and END lines of the PEM do not match");
  }
  const body = (match[2] ?? "").replace(/\\n/g, "").replace(/\s+/g, "");
  const der = decodeBase64(body);
  const isPkcs1 = match[1] === "RSA ";
  return isPkcs1 ? wrapPkcs1InPkcs8(der) : der;
}

/** Accept the PEM itself, or a base64 encoding of the whole PEM file. */
function findPem(input: string): string {
  if (input.includes("-----BEGIN")) {
    return input;
  }
  try {
    const decoded = new TextDecoder().decode(decodeBase64(input.replace(/\s+/g, "")));
    if (decoded.includes("-----BEGIN")) {
      return decoded;
    }
  } catch {
    // Fall through to the error below.
  }
  throw invalidKey("expected a PEM private key from the GitHub App settings page");
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    throw invalidKey("the key body is not valid base64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * PrivateKeyInfo ::= SEQUENCE {
 *   version             INTEGER 0,
 *   privateKeyAlgorithm SEQUENCE { OID rsaEncryption, NULL },
 *   privateKey          OCTET STRING (the PKCS#1 RSAPrivateKey)
 * }
 */
export function wrapPkcs1InPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  // SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }
  const algorithm = Uint8Array.of(
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  );
  const privateKey = derElement(0x04, pkcs1);
  return derElement(0x30, concat(version, algorithm, privateKey));
}

function derElement(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(Uint8Array.of(tag), derLength(content.length), content);
}

/** DER length: one byte below 128, otherwise 0x80 + byte count, then big-endian bytes. */
function derLength(length: number): Uint8Array {
  if (length < 0x80) {
    return Uint8Array.of(length);
  }
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return Uint8Array.of(0x80 + bytes.length, ...bytes);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function invalidKey(reason: string): BrokerError {
  return new BrokerError(
    "invalid_private_key",
    `The linked GitHub App private key could not be read: ${reason}. Reconnect the GitHub App account in Executor with the .pem file contents.`,
  );
}
