import { createHash } from 'node:crypto';

export function adsTargetKey(config) {
  if (config.provider === 'meta') return `meta:${config.datasetId}`;
  if (config.provider === 'google') return `google:${config.customerId}:${config.conversionActionId}`;
  return `webhook:${createHash('sha256').update(String(config.webhookUrl)).digest('hex')}`;
}
