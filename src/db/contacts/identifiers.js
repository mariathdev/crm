import { createHmac } from 'node:crypto';
import { InvalidContactIdentifier, isCanonicalWhatsAppPhoneAddress, normalizeContactEmail, normalizeContactPhone } from '../../leads/contacts.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

export const contactLookupPurpose = 'contact-lookup';
const phoneAddressSuffix = '@s.whatsapp.net';
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const maxReadableVersions = 4;

export function normalizeContactIdentifier(kind, raw) {
  if (typeof raw !== 'string' || !raw.trim() || !['email', 'phone'].includes(kind)) {
    throw new TypeError('Informe um e-mail ou telefone para a busca exata.');
  }
  if (kind === 'email') return normalizeContactEmail(raw);
  const trimmed = raw.trim();
  const phone = isCanonicalWhatsAppPhoneAddress(trimmed) ? trimmed.slice(0, -phoneAddressSuffix.length) : trimmed;
  const normalized = normalizeContactPhone(phone);
  if (!normalized) throw new InvalidContactIdentifier('Informe um telefone para a busca exata.');
  return normalized;
}

export function contactIdentifiers({ channel, address, email }) {
  const identities = [];
  for (const raw of new Set([email, channel === 'email' ? address : null])) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      const value = normalizeContactIdentifier('email', raw);
      if (!identities.some(item => item.value === value)) identities.push({ kind: 'email', value });
    } catch (error) {
      // Um endereço legado inválido permanece no envelope e não recebe índice.
      if (!(error instanceof InvalidContactIdentifier)) throw error;
    }
  }
  if (channel === 'whatsapp' && isCanonicalWhatsAppPhoneAddress(address)) {
    identities.push({ kind: 'phone', value: normalizeContactIdentifier('phone', address) });
  }
  return identities;
}

function unavailable() {
  return Object.assign(new Error('Chave de índice indisponível para este contato.'), { code: 'RECORD_KEY_UNAVAILABLE' });
}

function scopeOf(workspaceId) {
  if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe uma empresa válida para a busca exata.');
  return { workspaceId, purpose: contactLookupPurpose };
}

function checkedKeyId(id) {
  if (typeof id !== 'string' || !keyIdPattern.test(id)) throw unavailable();
  return id;
}

function digest(scope, { id, key }, { kind, value }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw unavailable();
  const context = JSON.stringify(['follow-leadz.crm.contact-identifier', 1, scope.workspaceId, scope.purpose, kind, id, value]);
  return createHmac('sha256', key).update(context).digest();
}

export function createContactLookup(keyProvider, readLookupKeyIds) {
  if (typeof readLookupKeyIds !== 'function') throw new TypeError('Informe o catálogo de versões do índice.');

  async function getActive(scope) {
    try {
      const active = await keyProvider.getActiveKey(scope);
      checkedKeyId(active?.id);
      return active;
    } catch {
      throw unavailable();
    }
  }

  return {
    async toWrite(workspaceId, identities) {
      if (!identities.length) return [];
      const scope = scopeOf(workspaceId);
      const active = await getActive(scope);
      return identities.map(item => ({ kind: item.kind, keyId: active.id, digest: digest(scope, active, item) }));
    },

    async toSearch(workspaceId, identity) {
      const scope = scopeOf(workspaceId);
      try {
        // A nova versão entra no catálogo de leitura antes de se tornar ativa.
        const active = await getActive(scope);
        const readable = await readLookupKeyIds(scope);
        if (!Array.isArray(readable) || readable.length > maxReadableVersions || !readable.includes(active.id)) {
          throw unavailable();
        }
        const digests = [{ keyId: active.id, digest: digest(scope, active, identity) }];
        for (const id of new Set(readable)) {
          checkedKeyId(id);
          if (id === active.id) continue;
          const key = await keyProvider.getKey({ ...scope, keyId: id });
          digests.push({ keyId: id, digest: digest(scope, { id, key }, identity) });
        }
        return digests;
      } catch {
        throw unavailable();
      }
    }
  };
}
