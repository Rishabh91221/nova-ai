/**
 * Encryption at rest for stored originals and backups: AES-256-GCM with a random
 * 96-bit nonce per object. Each object carries its own magic header, nonce and
 * authentication tag, so tampering or a wrong key is detected, not silently decoded.
 *
 * Key: NOVA_ENCRYPTION_KEY = 64 hex characters (32 bytes). Generate one with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('NOVA1\0');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class CipherError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CipherError';
  }
}

/**
 * @param {string|null|undefined} hexKey
 * @returns {Cipher|null} null when no key is configured
 */
export function createCipher(hexKey) {
  if (!hexKey) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey.trim())) {
    throw new CipherError('NOVA_ENCRYPTION_KEY must be 64 hexadecimal characters (32 bytes).');
  }
  return new Cipher(Buffer.from(hexKey.trim(), 'hex'));
}

export class Cipher {
  /** @param {Buffer} key 32 bytes */
  constructor(key) {
    if (key.length !== 32) throw new CipherError('Key must be 32 bytes.');
    this.key = key;
  }

  /** @param {Buffer} plain @returns {Buffer} */
  encrypt(plain) {
    const iv = randomBytes(NONCE_BYTES);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
  }

  /** @param {Buffer} data @returns {Buffer} */
  decrypt(data) {
    if (!isEncrypted(data)) throw new CipherError('Not an encrypted Nova object.');
    const start = MAGIC.length;
    const iv = data.subarray(start, start + NONCE_BYTES);
    const tag = data.subarray(start + NONCE_BYTES, start + NONCE_BYTES + TAG_BYTES);
    const body = data.subarray(start + NONCE_BYTES + TAG_BYTES);
    const d = createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAuthTag(tag);
    try {
      return Buffer.concat([d.update(body), d.final()]);
    } catch {
      throw new CipherError('Decryption failed: wrong key, or the data was modified.');
    }
  }
}

export function isEncrypted(data) {
  return data.length >= MAGIC.length + NONCE_BYTES + TAG_BYTES && data.subarray(0, MAGIC.length).equals(MAGIC);
}
