import { createRecordEncryption } from '../core/record-encryption.js';
import { RequestError } from '../../http/utils.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const context = workspaceId => ({ workspaceId, purpose: 'whatsapp-channel-configuration', recordId: 'catalog' });
const channelLimit = 20;
const archiveLimit = 50;
const missing = () => new RequestError(404, 'Canal de WhatsApp não encontrado.');
const validName = value => typeof value === 'string' && value.length > 0 && value.length <= 80 &&
  value.trim() === value && value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);
const available = channel => !channel.archived && !channel.paused;

function validateCatalog(catalog) {
  if (catalog && Array.isArray(catalog.channels) && catalog.channels.length <= archiveLimit &&
    catalog.channels.filter(channel => channel && !channel.archived).length <= channelLimit &&
    catalog.channels.every(channel => channel && uuid.test(channel.id) && validName(channel.name) && validName(channel.originalName) &&
      typeof channel.archived === 'boolean' && typeof channel.paused === 'boolean' && (!channel.archived || channel.paused)) &&
    new Set(catalog.channels.map(channel => channel.id)).size === catalog.channels.length &&
    (catalog.channels.some(available)
      ? catalog.channels.some(channel => available(channel) && channel.id === catalog.defaultChannelId)
      : catalog.defaultChannelId === null)) return catalog;
  throw new RequestError(409, 'A configuração de canais requer verificação.');
}

function view(channel, defaultChannelId) {
  return {
    id: channel.id, name: channel.name, number: null, state: channel.archived ? 'archived' : 'offline',
    archived: channel.archived, paused: channel.paused, isDefault: channel.id === defaultChannelId, native: true
  };
}

function inputName(value) {
  const name = typeof value === 'string' ? value.trim() : value;
  if (!validName(name)) throw new RequestError(400, 'Informe um nome de canal de até 80 caracteres.');
  return name;
}

export function createWhatsAppChannelConfiguration(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function read(tx, workspaceId) {
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext
      FROM crm.whatsapp_channel_configuration WHERE workspace_id=$1`, [workspaceId]);
    return row ? validateCatalog(await encryption.open(context(workspaceId), row)) : null;
  }

  return {
    async requireAvailable(tx, workspaceId, channelId) {
      const catalog = await read(tx, workspaceId);
      if (!catalog?.channels.some(channel => channel.id === channelId && available(channel))) {
        throw new RequestError(409, 'O canal de WhatsApp está indisponível.');
      }
    },

    async list(tx, workspaceId, { includeArchived }) {
      const catalog = await read(tx, workspaceId);
      return catalog && { defaultChannelId: catalog.defaultChannelId,
        channels: catalog.channels.filter(channel => includeArchived || !channel.archived)
          .map(channel => view(channel, catalog.defaultChannelId)) };
    },

    async mutate(tx, workspaceId, { action, id, input }, historicalIds) {
      if (typeof id !== 'string' || !uuid.test(id)) {
        if (action === 'create') throw new RequestError(400, 'Informe a chave de repetição do cadastro.');
        throw missing();
      }
      const catalog = await read(tx, workspaceId) ?? { defaultChannelId: null, channels: [] };
      let channel = catalog.channels.find(record => record.id === id);
      if (action === 'create') {
        if (Object.keys(input).some(key => key !== 'name')) throw new RequestError(400, 'Informe apenas o nome do canal.');
        const name = inputName(input.name);
        if (channel) {
          if (channel.originalName !== name) throw new RequestError(409, 'A chave já pertence a outro cadastro.');
          return view(channel, catalog.defaultChannelId);
        }
        if (historicalIds.has(id)) throw new RequestError(409, 'A chave já pertence a um canal histórico.');
        if (catalog.channels.filter(record => !record.archived).length >= channelLimit || catalog.channels.length >= archiveLimit) {
          throw new RequestError(409, 'A capacidade de canais desta empresa foi atingida.');
        }
        channel = { id, name, originalName: name, paused: false, archived: false };
        catalog.channels.push(channel);
      } else if (action === 'archive') {
        if (!channel) throw missing();
        if (channel.archived) return view(channel, catalog.defaultChannelId);
        channel.archived = true;
        channel.paused = true;
      } else {
        if (!channel || channel.archived) throw missing();
        const fields = Object.keys(input);
        if (!fields.length || fields.some(key => !['name', 'paused', 'isDefault'].includes(key)) ||
          (Object.hasOwn(input, 'paused') && typeof input.paused !== 'boolean') ||
          (Object.hasOwn(input, 'isDefault') && input.isDefault !== true)) {
          throw new RequestError(400, 'Informe a configuração válida do canal.');
        }
        if (Object.hasOwn(input, 'name')) channel.name = inputName(input.name);
        if (Object.hasOwn(input, 'paused')) channel.paused = input.paused;
        if (input.isDefault) {
          if (!available(channel)) throw new RequestError(409, 'Retome o canal antes de defini-lo como padrão.');
          catalog.defaultChannelId = channel.id;
        }
      }

      if (!catalog.channels.some(record => record.id === catalog.defaultChannelId && available(record))) {
        catalog.defaultChannelId = catalog.channels.find(available)?.id ?? null;
      }
      const data = await encryption.seal(context(workspaceId), catalog);
      await tx.query(`INSERT INTO crm.whatsapp_channel_configuration (workspace_id, envelope_version, key_id, nonce, tag, ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id) DO UPDATE
        SET envelope_version=EXCLUDED.envelope_version, key_id=EXCLUDED.key_id, nonce=EXCLUDED.nonce,
          tag=EXCLUDED.tag, ciphertext=EXCLUDED.ciphertext`,
      [workspaceId, data.version, data.keyId, data.nonce, data.tag, data.ciphertext]);
      return view(channel, catalog.defaultChannelId);
    }
  };
}
