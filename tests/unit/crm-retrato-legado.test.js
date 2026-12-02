// Retrato da migração: um banco no esquema antigo (sem colunas de funil, origem, atribuição) é aberto
// pelo crm e o esquema e os dados resultantes precisam permanecer idênticos ao gravado.
// Para regravar de propósito: CRM_RETRATO_GRAVAR=1 node --test tests/unit/crm-retrato-legado.test.js
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';

const FIXTURE = new URL('../fixtures/crm-retrato-legado.json', import.meta.url);
const realYear = new Date().getUTCFullYear();
const mask = text => text.replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?/g, found => (found.startsWith(String(realYear)) ? '<relogio-real>' : found));

function legacyDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'novo', handoff INTEGER NOT NULL DEFAULT 0, draft TEXT, UNIQUE(channel, address));
    CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id), external_id TEXT NOT NULL, direction TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), UNIQUE(lead_id, direction, external_id));
    CREATE TABLE pipeline_stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL);
    CREATE TABLE scheduled_messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id), due_at TEXT NOT NULL, body TEXT NOT NULL, audio_id INTEGER, account TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
    INSERT INTO pipeline_stages VALUES ('novo','Novo lead',0),('ganho','Fechado',1);
    INSERT INTO leads(id,channel,address,name,stage) VALUES (1,'whatsapp','5511@s.whatsapp.net','Ana','ganho'),(2,'demo','joana','Joana','novo'),(3,'whatsapp','99@lid','Lid','novo');
    INSERT INTO messages(lead_id,external_id,direction,body,created_at) VALUES (1,'a','in','Oi','2030-02-01T10:00:00.000Z'),(1,'b','out','Olá','2030-02-01T10:01:00.000Z'),(2,'c','in','Preço?','2030-02-02T10:00:00.000Z');
    INSERT INTO scheduled_messages(lead_id,due_at,body,account) VALUES (2,'2030-03-01T00:00:00.000Z','Depois','demo');
  `);
  db.close();
}

function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const result = {
    schema: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(),
    tables: {}
  };
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    result.tables[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
  }
  db.close();
  return result;
}

test('retrato da migração de um banco legado e da reabertura idempotente', () => {
  const folder = mkdtempSync(join(tmpdir(), 'crm-legado-'));
  const file = join(folder, 'legado.sqlite');
  try {
    legacyDatabase(file);
    const crm = openCrm(file);
    const leads = crm.leads().map(({ id, stage, outcome, pipeline_id, pipeline_routing_state, created_at }) => ({ id, stage, outcome, pipeline_id, pipeline_routing_state, created_at }));
    const stages = crm.pipeline();
    crm.close();
    const first = snapshot(file);
    openCrm(file).close();
    const second = snapshot(file);
    assert.deepEqual(second.schema, first.schema);
    const text = mask(JSON.stringify({ leads, stages, schema: first.schema, tables: first.tables }, null, 1));
    if (process.env.CRM_RETRATO_GRAVAR === '1') { writeFileSync(FIXTURE, text + '\n'); return; }
    assert.deepEqual(JSON.parse(text), JSON.parse(readFileSync(FIXTURE, 'utf8')));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
