import { Buffer } from 'buffer';
import { scrypt } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
export const scryptSync = (pin, salt, length) => Buffer.from(scrypt(pin, salt, { N: 16384, r: 8, p: 1, dkLen: length }));
export const randomBytes = length => Buffer.from(crypto.getRandomValues(new Uint8Array(length)));
export const randomUUID = () => crypto.randomUUID();
export const timingSafeEqual = (a, b) => { if (a.length !== b.length) return false; let delta = 0; for (let i = 0; i < a.length; i++) delta |= a[i] ^ b[i]; return delta === 0; };
export function createHash(name) {
  if (name !== 'sha256') throw new Error('Unsupported digest');
  let bytes;
  return { update(value) { bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value; return this; }, digest(encoding) { return Buffer.from(sha256(bytes)).toString(encoding); } };
}
