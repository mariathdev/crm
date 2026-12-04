import { createHmac, timingSafeEqual } from 'node:crypto';
import { hashAuthToken } from '../../auth/session.js';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const period = 30_000;
const owner = 'owner';

export function createOwnerTotp(config, clock = Date.now) {
  if (typeof config?.secret !== 'string' || !/^[A-Z2-7]{32}$/.test(config.secret)) {
    throw new Error('Confira o segredo privado do autenticador do titular.');
  }
  const key = Buffer.alloc(20);
  let pending = 0;
  let bits = 0;
  let offset = 0;
  for (const digit of config.secret) {
    pending = (pending << 5) | alphabet.indexOf(digit);
    bits += 5;
    if (bits < 8) continue;
    bits -= 8;
    key[offset++] = pending >> bits;
    pending &= (1 << bits) - 1;
  }
  const credentialHash = hashAuthToken('owner-totp:' + config.secret);

  function codeFor(step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac('sha1', key).update(counter).digest();
    const index = digest[digest.length - 1] & 15;
    return Buffer.from(String((digest.readUInt32BE(index) & 0x7fffffff) % 1_000_000).padStart(6, '0'));
  }

  return {
    credentialHash,
    async verify(tx, userId, code) {
      if (userId !== owner || typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return null;
      const verifiedAt = clock();
      const current = Math.floor(verifiedAt / period);
      const received = Buffer.from(code);
      const step = [current, current - 1].find(step => step >= 0 && timingSafeEqual(codeFor(step), received));
      if (step === undefined) return null;
      await tx.query("SELECT pg_catalog.set_config('crm.auth_actor', $1, true)", [owner]);
      const result = await tx.query(`INSERT INTO crm.auth_owner_totp_steps (credential_hash, last_step) VALUES ($1,$2)
        ON CONFLICT (credential_hash) DO UPDATE SET last_step=EXCLUDED.last_step
        WHERE crm.auth_owner_totp_steps.last_step < EXCLUDED.last_step`, [credentialHash, step]);
      return result.rowCount === 1 ? { credentialHash, verifiedAt, factor: 'totp' } : null;
    },
  };
}
