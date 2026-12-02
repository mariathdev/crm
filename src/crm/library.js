// Biblioteca da conta: respostas rápidas, etiquetas nativas do WhatsApp e fluxos salvos.
export function createLibrary({ db, getQuick, withAttachment, transaction, storeAttachment, upsert }) {
  const nativeCatalog = db.prepare('SELECT id, name FROM native_labels WHERE account = ? ORDER BY name COLLATE NOCASE, id');
  const nativeForLead = db.prepare(`
    SELECT n.id, n.name FROM native_label_leads a JOIN native_labels n
      ON n.account = a.account AND n.id = a.label_id
    WHERE a.account = ? AND a.lead_id = ? ORDER BY n.name COLLATE NOCASE, n.id
  `);
  const readFlow = db.prepare('SELECT * FROM saved_flows WHERE id = ?');
  const parseFlow = row => row && { ...row, steps: JSON.parse(row.steps) };

  return {
    quickReply: id => getQuick.get(id),
    quickReplies: () => db.prepare('SELECT * FROM quick_replies ORDER BY title COLLATE NOCASE, id').all().map(withAttachment),
    addQuickReply(title, body, audio) {
      return transaction(() => {
        const audioId = storeAttachment(audio);
        const { lastInsertRowid } = db.prepare('INSERT INTO quick_replies (title, body, audio_id) VALUES (?, ?, ?)').run(title, body, audioId);
        return withAttachment(getQuick.get(lastInsertRowid));
      });
    },
    deleteQuickReply: id => db.prepare('DELETE FROM quick_replies WHERE id = ?').run(id),
    nativeLabels: account => nativeCatalog.all(account),
    nativeForLead: (account, id) => nativeForLead.all(account, id),
    editNativeLabel(account, { id, name, deleted }) {
      transaction(() => {
        if (deleted) {
          db.prepare('DELETE FROM native_labels WHERE account = ? AND id = ?').run(account, id);
          db.prepare('DELETE FROM native_label_leads WHERE account = ? AND label_id = ?').run(account, id);
        } else {
          db.prepare('INSERT INTO native_labels VALUES (?, ?, ?) ON CONFLICT(account, id) DO UPDATE SET name = excluded.name').run(account, id, name);
        }
      });
    },
    associateNativeLabel(account, { address, alternate, id, active, channelId }) {
      transaction(() => {
        const lead = upsert({ channel: 'whatsapp', address, alternate, account, channelId, existingOnly: !active });
        if (!lead) return;
        if (active) db.prepare('INSERT OR IGNORE INTO native_label_leads VALUES (?, ?, ?)').run(account, id, lead.id);
        else db.prepare('DELETE FROM native_label_leads WHERE account = ? AND label_id = ? AND lead_id = ?').run(account, id, lead.id);
      });
    },
    flows: () => db.prepare('SELECT * FROM saved_flows ORDER BY title COLLATE NOCASE, id').all().map(parseFlow),
    flow: id => parseFlow(readFlow.get(id)),
    addFlow(title, steps) {
      return parseFlow(db.prepare('INSERT INTO saved_flows (title, steps) VALUES (?, ?) RETURNING *').get(title, JSON.stringify(steps)));
    },
    deleteFlow: id => db.prepare('DELETE FROM saved_flows WHERE id = ?').run(id),
  };
}
