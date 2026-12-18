const fs = require('node:fs');
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');

// Windows protects the data key asynchronously at startup. Individual SQLite
// writes use authenticated encryption synchronously, keeping each transaction
// durable without calling deprecated synchronous Electron encryption methods.
async function encryptedCodec(safeStorage, keyPath) {
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Windows secure storage is unavailable. HRMS cannot open encrypted local records.');
  let key;
  if (fs.existsSync(keyPath)) {
    const decrypted = await safeStorage.decryptStringAsync(fs.readFileSync(keyPath));
    key = Buffer.from(decrypted.result, 'hex');
    if (decrypted.shouldReEncrypt) {
      const renewed = await safeStorage.encryptStringAsync(decrypted.result);
      fs.writeFileSync(keyPath + '.new', renewed, { mode: 0o600, flush: true });
      fs.renameSync(keyPath + '.new', keyPath);
    }
  } else {
    key = randomBytes(32);
    const protectedKey = await safeStorage.encryptStringAsync(key.toString('hex'));
    fs.writeFileSync(keyPath, protectedKey, { flag: 'wx', mode: 0o600, flush: true });
  }
  if (key.length !== 32) throw new Error('The local storage key is invalid. Preserve your app data and contact support.');
  return {
    encode(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const content = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), content]);
    },
    decode(value) {
      const data = Buffer.from(value);
      if (data.length < 29 || data[0] !== 1) throw new Error('Unrecognized local encrypted record.');
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(1, 13));
      cipher.setAuthTag(data.subarray(13, 29));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]).toString('utf8'));
    },
  };
}
module.exports = { encryptedCodec };
