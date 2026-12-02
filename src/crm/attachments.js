// Anexos: os bytes ficam em audio_clips (nome herdado de quando só havia áudio) e os detalhes em attachment_details; um id sem detalhes é tratado como áudio OGG.
export function createAttachments({ db }) {
  // Existing audio_id references are also used for new attachment types.
  const getAudio = db.prepare('SELECT bytes FROM audio_clips WHERE id = ?');
  const details = db.prepare('SELECT kind, name, mime FROM attachment_details WHERE id = ?');
  const addBytes = db.prepare('INSERT INTO audio_clips (bytes) VALUES (?)');
  const addDetails = db.prepare('INSERT INTO attachment_details VALUES (?, ?, ?, ?)');
  const attachmentDetails = id => details.get(id) ?? { kind: 'audio', name: 'Áudio.ogg', mime: 'audio/ogg' };
  const withAttachment = row => row.audio_id ? { ...row, attachment: attachmentDetails(row.audio_id) } : row;
  function storeAttachment(value) {
    if (!value || typeof value === 'number') return value ?? null;
    const id = addBytes.run(value.bytes ?? value).lastInsertRowid;
    if (value.kind) addDetails.run(id, value.kind, value.name, value.mime);
    return id;
  }

  return { getAudio, addDetails, attachmentDetails, withAttachment, storeAttachment };
}
