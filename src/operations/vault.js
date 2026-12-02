import { createDecipheriv } from 'node:crypto';

function withPlaintext(key, workspaceId, encoded, read) {
  const envelope = Buffer.from(encoded, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from('follow-leadz-operations:' + workspaceId));
  decipher.setAuthTag(envelope.subarray(-16));
  let recovered, final;
  try {
    recovered = decipher.update(envelope.subarray(12, -16));
    final = decipher.final();
    return read(recovered, final);
  } finally {
    recovered?.fill(0);
    final?.fill(0);
  }
}

export function openLegacyOperationRecord(key, workspaceId, encoded) {
  return withPlaintext(key, workspaceId, encoded, (recovered, final) => {
    const plaintext = Buffer.concat([recovered, final]);
    try { return JSON.parse(plaintext.toString('utf8')); }
    finally { plaintext.fill(0); }
  });
}

/** Authenticate the operations vault marker without decoding the webhook token. */
export function authenticateLegacyOperationRecord(key, workspaceId, encoded) {
  if (typeof encoded !== 'string' || encoded.length > 512) throw new TypeError('Marcador de operações inválido.');
  return withPlaintext(key, workspaceId, encoded, () => true);
}
