import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openCrm } from '../../src/crm.js';
import { withLegacyHistorySnapshot } from '../../src/db/legacy/history.js';
import { maximumAttachmentBytes } from '../../src/db/inbox/message-attachments.js';

const secondWorkspace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const createdAt = '2026-11-28T12:03:00.000Z';
const actor = { userId: 'atendente-teste', userName: 'Lúcia do Teste', senderKind: 'human' };
const docName = 'Proposta de teste — São Luís.pdf';
const firstAddress = 'teste-historico';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'follow-crm-legacy-history-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function seededHistory(filename, label, count = 85) {
  const crm = openCrm(filename, { externalAutomations: true });
  try {
    const lead = crm.receive({ channel: 'demo', address: firstAddress, name: label, body: 'Primeira mensagem',
      externalId: 'entrada-demo', createdAt, channelId: 'demo-a', account: 'demo-conta', suppressAutomation: true });
    const document = { kind: 'document', name: docName, mime: 'application/pdf', bytes: Buffer.from(`%PDF-${label}`) };
    const audio = Buffer.from(`OggS-${label}`);
    const shared = crm.addQuickReply('Sintético', 'Anexo', document);
    for (let offset = 1; offset < count; offset += 1) {
      const media = offset === 2 || offset === 3 ? shared.audio_id : offset === 4 ? audio : null;
      crm.recordOutbound(lead.id, `saída-demo-${offset}`, `Olá, mensagem ${offset}`, false, media, 'demo-conta',
        { ...actor, createdAt, channelId: offset % 2 ? 'demo-b' : 'demo-a' });
    }
    const other = crm.receive({ channel: 'demo', address: 'outra-pessoa', name: 'Outro lead', body: 'Mensagem particular de teste',
      externalId: 'outra-entrada', createdAt, channelId: 'demo-a', account: 'demo-conta', suppressAutomation: true });
    return { contactId: lead.id, otherId: other.id, otherMessage: crm.messages(other.id)[0].id,
      rows: crm.messages(lead.id), document, audio };
  } finally {
    crm.close();
  }
}

function sourceDigest(filename) {
  return digest(readFileSync(filename));
}

test('lê 85 mensagens de duas empresas com IDs iguais, autoria, canais e mídia sem alterar as cópias SQLite', async t => {
  const directory = temporary(t);
  const filename = join(directory, 'a.sqlite');
  const otherFile = join(directory, 'b.sqlite');
  const base = seededHistory(filename, 'Empresa Sintética A');
  const otherBase = seededHistory(otherFile, 'Empresa Sintética B');
  assert.equal(base.contactId, otherBase.contactId);
  assert.deepEqual(base.rows.map(row => row.id), otherBase.rows.map(row => row.id));
  const copies = [sourceDigest(filename), sourceDigest(otherFile)];
  const firstSource = { filename, workspaceId: 'default', contactId: base.contactId };
  const secondSource = { filename: otherFile, workspaceId: secondWorkspace, contactId: otherBase.contactId };

  async function verify(source, fixture) {
    const visited = await withLegacyHistorySnapshot(source, async snapshot => {
      const { contact } = snapshot;
      assert.equal(contact.address, firstAddress);
      assert.equal(contact.id, String(fixture.contactId));
      const first = snapshot.listMessages();
      assert.equal(first.messages.length, 80);
      assert.equal(first.hasMore, true);
      const final = snapshot.listMessages({ after: first.messages.at(-1).id });
      assert.equal(final.messages.length, 5);
      assert.equal(final.hasMore, false);
      const messages = [...first.messages, ...final.messages];
      assert.deepEqual(messages.map(({ id, direction, body, externalId, metadata }) =>
        [id, direction, body, externalId, metadata.account, metadata.channelId, metadata.senderKind, metadata.senderUserName]),
      fixture.rows.map(row => [String(row.id), row.direction, row.body, row.external_id, row.account, row.channel_id,
        row.sender_kind, row.sender_user_name]));
      assert.equal(messages[1].metadata.rawExternalId, 'saída-demo-1');
      assert.equal(messages[1].metadata.senderUserId, actor.userId);
      assert.equal(messages[1].metadata.pipelineId, 'default');
      assert.equal(messages[1].metadata.receivedKind, 'live');
      assert.deepEqual(snapshot.listMessages({ after: fixture.otherMessage }), { messages: [], hasMore: false });
      assert.deepEqual(snapshot.readAttachment(fixture.otherMessage), { status: 'missing_message' });
      assert.deepEqual(snapshot.readAttachment(messages[0].id), { status: 'none' });

      const references = [messages[2].attachment, messages[3].attachment];
      assert.equal(references[0].status, 'ready');
      assert.equal(references[0].legacyAttachmentId, references[1].legacyAttachmentId);
      assert.notEqual(references[0].id, references[1].id);
      assert.match(references[0].id, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.equal('bytes' in references[0], false);
      const attachment = snapshot.readAttachment(messages[2].id);
      assert.equal(attachment.id, references[0].id);
      assert.equal(attachment.name, docName);
      assert.equal(attachment.kind, 'document');
      assert.equal(attachment.mime, fixture.document.mime);
      assert.deepEqual(attachment.bytes, fixture.document.bytes);
      assert.equal(attachment.sha256, digest(fixture.document.bytes));
      const oldAudio = snapshot.readAttachment(messages[4].id);
      assert.equal(oldAudio.name, 'Áudio.ogg');
      assert.equal(oldAudio.mime, 'audio/ogg');
      assert.equal(oldAudio.kind, 'audio');
      assert.deepEqual(oldAudio.bytes, fixture.audio);
      return { id: attachment.id, digest: attachment.sha256, name: contact.name };
    });
    assert.equal(visited.status, 'ready');
    return visited.result;
  }

  const a = await verify(firstSource, base);
  const b = await verify(secondSource, otherBase);
  assert.equal(a.name, 'Empresa Sintética A');
  assert.equal(b.name, 'Empresa Sintética B');
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.digest, b.digest);
  assert.deepEqual(await verify(firstSource, base), a);
  assert.deepEqual([sourceDigest(filename), sourceDigest(otherFile)], copies);
});

test('preserva a ordem legada e o timestamp original quando dois formatos representam o mesmo instante', async t => {
  const filename = join(temporary(t), 'dates.sqlite');
  const { contactId, rows } = seededHistory(filename, 'Datas sintéticas', 3);
  const writer = new DatabaseSync(filename);
  try {
    // O segundo ID vem antes do primeiro na ordenação textual do legado.
    writer.prepare('UPDATE messages SET created_at=? WHERE id=?').run('2026-11-28T12:03:00.000+00:00', rows[1].id);
  } finally {
    writer.close();
  }
  await withLegacyHistorySnapshot({ filename, workspaceId: 'default', contactId }, async snapshot => {
    const { messages } = snapshot.listMessages();
    assert.deepEqual(messages.map(message => message.id), [rows[1].id, rows[0].id, rows[2].id].map(String));
    assert.deepEqual(messages.map(message => message.createdAt), [createdAt, createdAt, createdAt]);
    assert.equal(messages[0].metadata.sourceCreatedAt, '2026-11-28T12:03:00.000+00:00');
    assert.equal(messages[1].metadata.sourceCreatedAt, createdAt);
  });
});

test('distingue referência ausente, mídia inválida e limite antes de ler bytes', async t => {
  const filename = join(temporary(t), 'invalid.sqlite');
  const { contactId, rows, otherId } = seededHistory(filename, 'Erros sintéticos', 9);
  const editor = new DatabaseSync(filename, { enableForeignKeyConstraints: false });
  try {
    const add = editor.prepare('INSERT INTO audio_clips(bytes) VALUES(?)');
    const addSized = editor.prepare('INSERT INTO audio_clips(bytes) VALUES(zeroblob(?))');
    const attach = editor.prepare('UPDATE messages SET audio_id=? WHERE id=?');
    const detail = editor.prepare('INSERT INTO attachment_details VALUES(?,?,?,?)');
    const invalidMime = add.run(Buffer.from('não deve ser lido')).lastInsertRowid;
    detail.run(invalidMime, 'image', 'Arquivo.txt', 'text/plain');
    const invalidName = add.run(Buffer.from('não deve ser lido')).lastInsertRowid;
    detail.run(invalidName, 'document', 'Nome\r\ninválido.txt', 'text/plain');
    const unsupportedInline = add.run(Buffer.from('não deve ser lido')).lastInsertRowid;
    detail.run(unsupportedInline, 'image', 'Imagem.svg', 'image/svg+xml');
    attach.run(800000, rows[1].id);
    attach.run(addSized.run(maximumAttachmentBytes + 1).lastInsertRowid, rows[2].id);
    attach.run(add.run('conteúdo SQLite do tipo texto').lastInsertRowid, rows[3].id);
    attach.run(addSized.run(0).lastInsertRowid, rows[4].id);
    attach.run(invalidMime, rows[5].id);
    attach.run(invalidName, rows[6].id);
    attach.run(unsupportedInline, rows[7].id);
    attach.run(addSized.run(maximumAttachmentBytes).lastInsertRowid, rows[8].id);
  } finally {
    editor.close();
  }
  const unchanged = sourceDigest(filename);
  const input = { filename, workspaceId: 'default', contactId };
  assert.deepEqual(await withLegacyHistorySnapshot({ ...input, contactId: otherId + 1 }, () => assert.fail('Contato ausente')), { status: 'missing_contact' });
  await withLegacyHistorySnapshot(input, async snapshot => {
    const { messages } = snapshot.listMessages();
    assert.deepEqual(messages.map(({ attachment }) => attachment.status),
      ['none', 'missing', 'unsupported', 'unsupported', 'unsupported', 'unsupported', 'unsupported', 'unsupported', 'ready']);
    assert.deepEqual(messages.map(({ attachment }) => attachment.reason ?? null),
      [null, null, 'size_limit', 'invalid_bytes', 'invalid_bytes', 'invalid_metadata', 'invalid_metadata', 'invalid_metadata', null]);
    for (const message of messages.slice(0, 8)) {
      assert.deepEqual(snapshot.readAttachment(message.id), message.attachment);
    }
    assert.equal(snapshot.readAttachment(messages[8].id).bytesLength, maximumAttachmentBytes);
  });
  assert.equal(sourceDigest(filename), unchanged);
});

test('mantém mensagens e bytes no mesmo snapshot SQLite durante o consumo', async t => {
  const filename = join(temporary(t), 'snapshot.sqlite');
  const { contactId, rows, document } = seededHistory(filename, 'Snapshot sintético', 5);
  const message = rows[2];
  const input = { filename, workspaceId: 'default', contactId };
  const updated = Buffer.from('%PDF-Documento alterado na fixture');
  await withLegacyHistorySnapshot(input, async snapshot => {
    const before = snapshot.listMessages();
    const writer = new DatabaseSync(filename);
    try {
      writer.exec('BEGIN');
      writer.prepare('UPDATE messages SET body=? WHERE id=?').run('Texto alterado', message.id);
      writer.prepare('UPDATE audio_clips SET bytes=? WHERE id=?').run(updated, message.audio_id);
      writer.exec('COMMIT');
    } finally {
      writer.close();
    }
    assert.deepEqual(snapshot.listMessages(), before);
    assert.deepEqual(snapshot.readAttachment(message.id).bytes, document.bytes);
  });
  await withLegacyHistorySnapshot(input, async snapshot => {
    assert.equal(snapshot.listMessages().messages[2].body, 'Texto alterado');
    assert.deepEqual(snapshot.readAttachment(message.id).bytes, updated);
  });
});
