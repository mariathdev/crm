const secondaryId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$(?!\s)/;
const account = /^[0-9]+@(?:s\.whatsapp\.net|lid)$(?!\s)/;

export const isLegacyChannelId = value => value === 'primary' || (typeof value === 'string' && secondaryId.test(value));
export const isLegacyWhatsAppAccount = value => typeof value === 'string' && account.test(value);

export const boundedLegacyChannelText = (field, bytes) =>
  `CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=${bytes} THEN ${field} END`;

export function legacyChannelTable(database, schema, name) {
  const objects = database.prepare(`SELECT name, type FROM pragma_table_list WHERE schema=? AND lower(name)=?`).all(schema, name);
  if (objects.length !== 1 || objects[0].name !== name || objects[0].type !== 'table') return null;
  return new Set(database.prepare(`PRAGMA ${schema}.table_info(${name})`).all().map(row => row.name));
}

/** SQLite channel coordinates shared by automation and installation inventories. */
export function readLegacyChannelRows(database, schema, { configuration = false } = {}) {
  const table = legacyChannelTable(database, schema, 'whatsapp_channels');
  if (!table || !['id', 'account', 'archived', 'paused', 'created_at', 'updated_at'].every(key => table.has(key))) return null;
  const bounded = (field, maximum) => {
    const expression = boundedLegacyChannelText(field, maximum);
    return configuration ? `CAST(${expression} AS BLOB)` : expression;
  };
  const config = configuration ? `, ${table.has('name') ? bounded('name', 320) : 'NULL'} AS name,
    account IS NULL AS account_missing` : '';
  const rows = database.prepare(`SELECT ${bounded('id', 144)} AS id, ${bounded('account', 480)} AS account,
    archived, paused, ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at${config}
    FROM ${schema}.whatsapp_channels ORDER BY whatsapp_channels.id COLLATE BINARY`);
  rows.setReadBigInts(true);
  if (!configuration) return rows.iterate();
  const decoder = new TextDecoder(database.prepare(`PRAGMA ${schema}.encoding`).get().encoding, { fatal: true, ignoreBOM: true });
  return decodeConfigurationRows(rows.iterate(), decoder);
}

function* decodeConfigurationRows(rows, decoder) {
  for (const row of rows) {
    for (const field of ['id', 'name', 'account', 'created_at', 'updated_at']) {
      const bytes = row[field];
      if (!bytes) continue;
      try { row[field] = decoder.decode(bytes); }
      catch { row[field] = null; }
      finally { bytes.fill(0); }
    }
    yield row;
  }
}
