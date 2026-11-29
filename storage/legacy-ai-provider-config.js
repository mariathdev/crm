import { createDecipheriv, createHash } from 'node:crypto';
import { validAiProviderCredential } from '../ai-platform.js';
import { legacyAiProviderIds } from './legacy-ai-agent-config.js';
import { lookupLegacyAiProviderEnvelopeConflicts, readLegacyAiProviderRows } from './legacy-ai.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyAiProviders } from './legacy-inventory.js';

const invalid = () => Object.assign(new Error('A origem das credenciais de IA diverge da cópia aceita.'), { code: 'LEGACY_AI_PROVIDER_INVALID' });
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const issues = ['provider_configuration_ambiguous', 'provider_envelope_invalid', 'provider_schema_incomplete',
  'provider_source_has_unrecognized_rows', 'provider_disabled_with_credential', 'provider_envelope_reused', 'provider_envelope_other_purpose'];
const paused = { providersPaused: true, generationPaused: true, effectsPaused: true };
export const maxAiProviderArchiveBytes = 65536;

export function legacyAiProviderPlanSha256(sourceManifestSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ai-provider-configurations', 1, sourceManifestSha256])).digest('hex');
}

export function legacyAiProviderMetadata(payload, ordinal) {
  if (!payload || payload.provider !== legacyAiProviderIds[ordinal - 1] || !legacyAiProviderIds.includes(payload.provider)
    || !Array.isArray(payload.issues) || payload.issues.length > issues.length
    || new Set(payload.issues).size !== payload.issues.length || !payload.issues.every(issue => issues.includes(issue))) return null;
  const { state, credential } = payload;
  if (state === 'disabled' && Object.keys(payload).length === 3 && !Object.hasOwn(payload, 'credential')) {
    return { state, provenance: 'recorded_disable', reviewRequired: payload.issues.length > 0, ...paused };
  }
  if (state === 'stored' && Object.keys(payload).length === 4 && validAiProviderCredential(credential) && credential === credential.trim()
    && payload.issues.every(issue => issue === 'provider_source_has_unrecognized_rows')) {
    return { state, provenance: 'vault_unbound', reviewRequired: true, ...paused };
  }
  return null;
}

function openCredential(envelope, key) {
  // The writer's 8192 UTF-16 units can occupy at most 24576 UTF-8 bytes.
  if (envelope.data.length > 32768) return { code: 'provider_credential_requires_review' };
  const iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64'), data = Buffer.from(envelope.data, 'base64');
  let part, final, opened;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    part = decipher.update(data);
    final = decipher.final();
  } catch { return { code: 'provider_authentication_failed' }; }
  finally { iv.fill(0); tag.fill(0); data.fill(0); if (!final) part?.fill(0); }
  try {
    opened = Buffer.concat([part, final]);
    const credential = decoder.decode(opened);
    return validAiProviderCredential(credential) && credential === credential.trim()
      ? { credential } : { code: 'provider_credential_requires_review' };
  } catch { return { code: 'provider_credential_requires_review' }; }
  finally { opened?.fill(0); part.fill(0); final.fill(0); }
}

function withProviderScan(directory, { selection, source }, custody, use) {
  const { workspaceId, sourceManifestSha256 } = selection;
  return inspectAcceptedLegacyAiProviders(directory, workspaceId, source, async database => {
    const { rows, unknown } = readLegacyAiProviderRows(database);
    const envelopeConflicts = lookupLegacyAiProviderEnvelopeConflicts(database);
    let active = true, busy = false, requestedKey = false, key, borrowed;
    async function custodyKey() {
      if (!requestedKey) {
        requestedKey = true;
        let provided;
        try { provided = await custody?.getLegacyAiProviderKey?.({ workspaceId, sourceManifestSha256 }); }
        catch { /* Custody failures may contain private details. */ }
        if (!active) throw invalid();
        if (Buffer.isBuffer(provided) && provided.length === 32) key = Buffer.from(provided);
      }
      return key;
    }
    const scan = async consume => {
      if (!active || busy || typeof consume !== 'function') throw invalid();
      busy = true;
      const emit = async item => {
        if (!active) throw invalid();
        await consume(item);
        if (!active) throw invalid();
      };
      try {
        for (const row of rows) {
          const { ordinal } = row;
          const codes = [...row.codes];
          if (row.envelope) codes.push(...envelopeConflicts(row.key, row.envelope));
          const needsReview = codes.length > 0;
          if (unknown > 0) codes.push('provider_source_has_unrecognized_rows');
          const pending = code => emit({ ordinal, codes, code });
          if (source.status === 'missing') {
            await pending('provider_source_missing');
            continue;
          }
          let payload;
          if (row.disabled > 0) {
            if (row.stored > 0) codes.push('provider_disabled_with_credential');
            payload = { provider: row.key, state: 'disabled', issues: codes };
          } else {
            if (needsReview) { await pending('provider_configuration_requires_review'); continue; }
            if (!row.envelope) {
              await pending(workspaceId === 'default' ? 'provider_environment_unverified' : 'provider_unconfigured');
              continue;
            }
            const candidate = await custodyKey();
            if (!active) throw invalid();
            if (!candidate) { await pending('provider_key_unavailable'); continue; }
            const { credential, code } = openCredential(row.envelope, candidate);
            if (code) { await pending(code); continue; }
            payload = { provider: row.key, state: 'stored', credential, issues: codes };
          }
          const metadata = legacyAiProviderMetadata(payload, ordinal);
          const bytes = metadata ? Buffer.from(JSON.stringify(payload)) : null;
          borrowed = bytes;
          try {
            if (!bytes || bytes.length > maxAiProviderArchiveBytes) throw invalid();
            await emit({ ordinal, metadata, bytes });
          } finally { bytes?.fill(0); borrowed = null; }
        }
      } finally { busy = false; }
    };
    try { return await use(scan); }
    finally { active = false; borrowed?.fill(0); key?.fill(0); }
  });
}

export async function prepareLegacyAiProviderSource(directory, inventory, workspaceId, custody) {
  const manifest = structuredClone(inventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw invalid();
  const source = company.databases.find(({ file }) => file === 'ai.sqlite' || file.endsWith('/ai.sqlite'));
  const selection = Object.freeze({ workspaceId, sourceManifestSha256, aiProviderPlanSha256: legacyAiProviderPlanSha256(sourceManifestSha256) });
  const status = !company.provisioned ? 'unprovisioned' : source?.status === 'present' ? 'ready'
    : workspaceId === 'default' && source?.status === 'missing' ? 'unrecorded' : 'absent';
  const readable = status === 'ready' || status === 'unrecorded';
  return { selection, status, count: readable ? legacyAiProviderIds.length : 0, withRecords(use) {
    if (!readable || typeof use !== 'function') throw invalid();
    return withProviderScan(directory, { selection, source }, custody, use);
  } };
}
