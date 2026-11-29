import { createDecipheriv } from 'node:crypto';

/** Read the legacy nonce, tag and ciphertext format used by the SQLite Ads vault. */
export function openLegacyAdRecord(key, encoded) {
  let plaintext, recovered, final;
  try {
    if (!Buffer.isBuffer(key) || key.length !== 32 || typeof encoded !== 'string') throw new Error();
    const envelope = Buffer.from(encoded, 'base64');
    if (envelope.length < 29 || envelope.toString('base64') !== encoded) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(envelope.subarray(12, 28));
    recovered = decipher.update(envelope.subarray(28));
    final = decipher.final();
    plaintext = Buffer.concat([recovered, final]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw Object.assign(new Error('O registro cifrado de conversões é inválido.'), { code: 'LEGACY_AD_VAULT_INVALID' });
  } finally {
    plaintext?.fill(0);
    recovered?.fill(0);
    final?.fill(0);
  }
}
