const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');

const MAGIC = Buffer.from('CLFENC1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function getEncryptionKey() {
  const raw = process.env.FILE_ENCRYPTION_KEY;
  if (!raw) return null;
  if (!/^[a-f0-9]{64}$/i.test(raw)) {
    throw Object.assign(new Error('FILE_ENCRYPTION_KEY must be a 64-character hex string (256-bit)'), {
      status: 500,
      code: 'INVALID_FILE_ENCRYPTION_KEY',
    });
  }
  return Buffer.from(raw, 'hex');
}

function isEncryptedBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= MAGIC.length + IV_BYTES + TAG_BYTES && buf.subarray(0, MAGIC.length).equals(MAGIC);
}

function encryptBuffer(plaintext, key = getEncryptionKey()) {
  if (!key) return plaintext;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, ciphertext, tag]);
}

function decryptBuffer(encrypted, key = getEncryptionKey()) {
  if (!isEncryptedBuffer(encrypted)) return encrypted;
  if (!key) {
    throw Object.assign(new Error('FILE_ENCRYPTION_KEY is required to decrypt contract PDF'), {
      status: 500,
      code: 'FILE_ENCRYPTION_KEY_MISSING',
    });
  }
  const ivStart = MAGIC.length;
  const tagStart = encrypted.length - TAG_BYTES;
  const iv = encrypted.subarray(ivStart, ivStart + IV_BYTES);
  const ciphertext = encrypted.subarray(ivStart + IV_BYTES, tagStart);
  const tag = encrypted.subarray(tagStart);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function encryptFileInPlace(filePath) {
  const key = getEncryptionKey();
  if (!key) return false;
  const plaintext = await fs.readFile(filePath);
  if (isEncryptedBuffer(plaintext)) return true;
  const encrypted = encryptBuffer(plaintext, key);
  await fs.writeFile(filePath, encrypted);
  return true;
}

module.exports = {
  MAGIC,
  getEncryptionKey,
  isEncryptedBuffer,
  encryptBuffer,
  decryptBuffer,
  encryptFileInPlace,
};
