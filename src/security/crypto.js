// AES-256-GCM envelope for data at rest (provider hashes, raw payloads, guest PII).
// Format: "v1:" + base64(iv[12] | tag[16] | ciphertext)
import crypto from 'node:crypto';

export class DataCipher {
  constructor(key) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('DataCipher requires a 32-byte key');
    this.key = key;
  }

  encrypt(plain) {
    if (plain === null || plain === undefined) return null;
    const data = typeof plain === 'string' ? plain : JSON.stringify(plain);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
    return `v1:${Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64')}`;
  }

  decrypt(token) {
    if (token === null || token === undefined) return null;
    if (!token.startsWith('v1:')) throw new Error('Unknown ciphertext version');
    const buf = Buffer.from(token.slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
  }

  decryptJson(token) {
    const s = this.decrypt(token);
    return s === null ? null : JSON.parse(s);
  }
}
