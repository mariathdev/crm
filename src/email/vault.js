import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const context = workspaceId => Buffer.from('follow-leadz-email:' + workspaceId);

export function sealEmailConfiguration(workspaceId, key, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(context(workspaceId));
  const plaintext = Buffer.from(JSON.stringify(value));
  try {
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return JSON.stringify({ iv: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
  } finally { plaintext.fill(0); }
}

/** Authenticate the workspace-bound SQLite envelope. The caller owns the returned buffer. */
export function openEmailConfiguration(workspaceId, key, envelope) {
  const { iv, tag, data } = JSON.parse(envelope);
  const nonce = Buffer.from(iv, 'base64');
  if (nonce.length !== 12) throw new Error('O envelope de e-mail tem um nonce inválido.');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(context(workspaceId));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  let part, final;
  try {
    part = decipher.update(Buffer.from(data, 'base64'));
    final = decipher.final();
    return Buffer.concat([part, final]);
  } finally {
    part?.fill(0);
    final?.fill(0);
  }
}
