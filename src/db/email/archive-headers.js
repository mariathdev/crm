import { legacyUtcMillis } from '../legacy/snapshot.js';

const atom = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+$/;
const timestamp = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})[Tt ]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function exactMessageId(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[^\x21-\x7e]/.test(value)
    || !value.startsWith('<') || !value.endsWith('>')) return false;
  const parts = value.slice(1, -1).split('@');
  return parts.length === 2 && parts.every(part => part.split('.').every(value => atom.test(value)));
}

export function emailArchiveInstant(value) {
  const match = typeof value === 'string' && timestamp.exec(value);
  if (!match || /[\x00-\x1f\x7f]/.test(value)) throw new TypeError('Informe o horário da mensagem.');
  const [, day, clock, fraction = '', offset] = match;
  return BigInt(legacyUtcMillis(`${day}T${clock}${offset}`)) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}
