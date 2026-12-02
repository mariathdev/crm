import { operationText } from '../../operations/validation.js';

export const companyProfileFields = Object.freeze({ name: 160, description: 6000, website: 2048, services: 12000,
  billingModels: 6000, prospectingGoals: 10000, idealCustomer: 10000, differentiators: 8000, objections: 8000,
  tone: 4000, guidelines: 10000 });

function readSource(profile) {
  const { encoding, payload } = profile?.source ?? {};
  if (payload?.type !== 'text' || typeof payload.base64 !== 'string' || payload.base64.length > 4 * Math.ceil(1024 * 1024 / 3)
    || !['UTF-8', 'UTF-16le', 'UTF-16be'].includes(encoding)) return null;
  const data = Buffer.from(payload.base64, 'base64');
  try {
    if (data.toString('base64') !== payload.base64) return null;
    const decoded = JSON.parse(new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data));
    return decoded && Object.getPrototypeOf(decoded) === Object.prototype ? decoded : null;
  } catch { return null; }
  finally { data.fill(0); }
}

function visibleProfileText(source, key, max) {
  if (!Object.hasOwn(source, key)) return '';
  try {
    const text = operationText(source[key], max, 'Informações da empresa');
    if (!text.isWellFormed()) return '';
    if (key !== 'website' || !text) return text;
    const website = new URL(text);
    return website.protocol === 'https:' && !website.username && !website.password && website.href.length <= max ? website.href : '';
  } catch { return ''; }
}

export function presentArchivedCompanyProfile(profile, logoId) {
  const source = readSource(profile);
  const fields = Object.fromEntries(Object.entries(companyProfileFields).map(([key, max]) => [key, visibleProfileText(source ?? {}, key, max)]));
  const needsReview = Boolean(profile && (!source || profile.diagnostics?.length));
  return { ...fields, shareWithAgents: false, originalShareWithAgents: profile?.shareWithAgents ?? null,
    logoId: profile?.logo === 'linked' && source?.logoId === logoId ? logoId : null, updatedAt: profile?.updatedAt ?? null,
    archiveOnly: true, needsReview };
}
