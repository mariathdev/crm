import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractKnowledge } from '../../src/ai/platform.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { at, edit, owner } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const marker = 'MIG39_PERFIL_PRIVADO';
const document = Buffer.from('MIG39_DOCUMENTO_PRIVADO');
const website = 'https://mig39-private.example.test/';
const selectedId = 'mig39-private-selected-id';
const documentId = 'mig39-private-document-id';
const operationsFile = 'operations.sqlite';
const png = Buffer.from('89504e470d0a1a0a01', 'hex');
const jpeg = Buffer.from('ffd8ff01', 'hex');
const upload = (name, bytes, kind) => ({ name, data: bytes.toString('base64'), kind });
const operationEdit = (directory, callback) => edit(directory, operationsFile, callback);

async function seed(directory, workspaceId, actor, shareWithAgents) {
  openCrm(join(directory, 'inbox.sqlite')).close();
  let minute = 0;
  const operations = createOperations({ directory, workspaceId, extractKnowledge, now: () => Date.parse(at(1, minute++)) });
  let selected;
  let textFile;
  let prior;
  let imageDocument;
  try {
    operations.updateCompany({ name: marker, guidelines: marker, website, shareWithAgents }, actor);
    if (shareWithAgents) {
      prior = await operations.addCompanyFile(upload(marker + '.jpg', jpeg, 'logo'), actor);
      imageDocument = await operations.addCompanyFile(upload(marker + '.jpg', jpeg), actor);
    }
    textFile = await operations.addCompanyFile(upload(marker + '.txt', document), actor);
    assert.equal((await operations.addCompanyFile(upload('duplicate.txt', document), actor)).id, textFile.id);
    selected = await operations.addCompanyFile(upload(marker + '.png', png, 'logo'), actor);
    const context = operations.companyContext();
    if (shareWithAgents) assert.ok(context.includes(document.toString()));
    else assert.equal(context, '');
  } finally { operations.close(); }
  operationEdit(directory, database => {
    const rename = database.prepare('UPDATE op_company_files SET id = ? WHERE id = ?');
    rename.run(selectedId, selected.id);
    rename.run(documentId, textFile.id);
    database.prepare("UPDATE op_company SET payload = json_set(payload, '$.logoId', ?)").run(selectedId);
  });
  return { prior, imageDocument };
}

async function companyProfileFixture(t, { includePending = false } = {}) {
  const { directory } = temporaryDirectory(t, 'follow-crm-company-profile-');
  const email = 'owner@example.test';
  const password = 'Senha sintética de empresa';
  const auth = createAuth({ directory, ownerEmail: email });
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const member = auth.createTeamMember({ name: marker, email: 'member@example.test', password, jobRole: 'sdr' }, request).member;
    const workspace = name => auth.createWorkspace({ name }, request).workspace.id;
    const peer = workspace('Segunda empresa');
    const absent = workspace('Empresa sem operações');
    const unprovisioned = workspace('Empresa sem caixa');
    const peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
    const empty = auth.workspaceDirectory(absent);
    mkdirSync(empty, { recursive: true });
    openCrm(join(empty, 'inbox.sqlite')).close();
    const root = await seed(directory, 'default', member, true);
    await seed(peerDirectory, peer, owner, false);
    const pending = includePending ? workspace('Empresa com perfil pendente') : null;
    const pendingDirectory = pending ? auth.workspaceDirectory(pending) : null;
    const sources = [['default', directory], [peer, peerDirectory]];
    if (pending) {
      mkdirSync(pendingDirectory, { recursive: true });
      await seed(pendingDirectory, pending, member, false);
      sources.push([pending, pendingDirectory]);
    }
    const keys = new Map(sources.map(([id, location]) => [id, readFileSync(join(location, 'operations-vault.key'))]));
    const custody = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId) };
    auth.updateTeamMember(member.id, { active: false }, request);
    return { directory, peerDirectory, peer, absent, unprovisioned, member, pending, pendingDirectory, keys, custody, ...root };
  } finally { auth.close(); }
}

const selectProfile = (workspaceId, report) => ({
  workspaceId, sourceManifestSha256: report.manifestSha256, companyProfilePlanSha256: report.planSha256
});

const selectMaterial = (workspaceId, report, ordinal) => ({ ...selectProfile(workspaceId, report), ordinal });

export { companyProfileFixture, document, documentId, marker, operationEdit, operationsFile, png, selectedId, selectMaterial,
  selectProfile, website };
