import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyCompanyMaterialMaxBytes, legacyCompanyProfilePlanSha256, planLegacyCompanyProfile, prepareLegacyCompanyImport,
  readLegacyPrivateCompanyMaterial, readLegacyPrivateCompanyProfile, readPreparedLegacyCompanyLogoId, readPreparedLegacyCompanyProfile,
  withPreparedLegacyCompanyMaterial } from '../../src/db/legacy/company-profile.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { at } from '../fixtures/legacy-calendar-fixture.js';
import { companyProfileFixture as fixture, document, documentId, marker, operationEdit, operationsFile, png, selectedId, selectMaterial,
  selectProfile, website } from '../fixtures/legacy-company-profile-fixture.js';

async function plan(directory) {
  const manifest = await inventoryLegacyCopy(directory);
  return { manifest, report: await planLegacyCompanyProfile(directory, manifest) };
}

const find = (report, workspaceId = 'default') => report.workspaces.find(workspace => workspace.workspaceId === workspaceId);
const profile = (directory, sql, ...args) => operationEdit(directory, db => db.prepare(sql).run(...args));

function assertPrivate(report, extra = []) {
  const serialized = JSON.stringify(report);
  const hash = createHash('sha256').update(document).digest('hex');
  for (const secret of [marker, document.toString(), website, selectedId, documentId, hash, png.toString('base64'), ...extra]) {
    assert.ok(!serialized.includes(secret));
  }
}

test('inventory keeps legacy profile and current logo scoped to each company with a technical-only report', async t => {
  const { directory, peer, absent, unprovisioned, member, prior, imageDocument } = await fixture(t);
  const { manifest, report } = await plan(directory);
  assert.equal(report.formatVersion, 1);
  assert.equal(report.manifestSha256, createHash('sha256').update(JSON.stringify(manifest)).digest('hex'));
  assert.equal(report.planSha256, legacyCompanyProfilePlanSha256(report.manifestSha256));
  assert.notEqual(report.planSha256, report.manifestSha256);
  const root = find(report);
  assert.equal(root.origin, 'custody_required');
  assert.deepEqual(root.totals, { profiles: 1, files: 4, logos: 2, documents: 2 });
  assert.deepEqual(root.profile, { ordinal: 1, updatedAt: at(1, 6), shareWithAgents: true, sharing: 'explicit',
    author: 'inactive', logo: 'linked', logoOrdinal: 4 });
  assert.deepEqual(root.files.map(file => [file.ordinal, file.role, file.mime, file.hasExtractedText, file.recovery]), [
    [1, 'retained_logo', 'image/jpeg', false, 'metadata_consistent'],
    [2, 'document', 'image/jpeg', false, 'metadata_consistent'],
    [3, 'document', 'text/plain', true, 'metadata_consistent'],
    [4, 'selected_logo', 'image/png', false, 'metadata_consistent']
  ]);
  assert.deepEqual(root.files[2], { ordinal: 3, kind: 'document', mime: 'text/plain', declaredBytes: document.length,
    storedBytes: document.length, hasExtractedText: true, createdAt: at(1, 4), role: 'document', recovery: 'metadata_consistent' });
  assert.deepEqual(root.diagnostics, []);
  const other = find(report, peer);
  assert.deepEqual(other.totals, { profiles: 1, files: 2, logos: 1, documents: 1 });
  assert.deepEqual(other.profile, { ordinal: 1, updatedAt: at(1, 3), shareWithAgents: false, sharing: 'explicit',
    author: 'active', logo: 'linked', logoOrdinal: 2 });
  assert.deepEqual(other.diagnostics, []);
  assert.deepEqual(find(report, absent), { workspaceId: absent, status: 'absent' });
  assert.deepEqual(find(report, unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned' });
  assertPrivate(report, [member.id, prior.id, imageDocument.id]);
  assert.deepEqual(await planLegacyCompanyProfile(directory, manifest), report);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});

test('inventory reports inconsistent files and profile links with scoped ordinals', async t => {
  const { directory, peerDirectory, peer, member, prior, imageDocument } = await fixture(t);
  const mime = 'other/' + marker;
  operationEdit(directory, db => {
    db.prepare('UPDATE op_company_files SET name = ?, mime = ?, size = size + 1 WHERE id = ?')
      .run('😀'.repeat(121), mime, documentId);
    db.prepare("INSERT INTO op_company_files SELECT ?,name,mime,kind,size,bytes,extracted,hash,? FROM op_company_files WHERE id = ?")
      .run('mig39-private-duplicate', at(1, 6), documentId);
    db.prepare('UPDATE op_company_files SET name = ?, hash = ?, bytes = ? WHERE id = ?').run('file\tname', marker, marker, prior.id);
    db.prepare('UPDATE op_company_files SET name = ? WHERE id = ?').run('😀'.repeat(120), imageDocument.id);
    db.prepare("UPDATE op_company SET payload = json_set(payload, '$.logoId', ?)").run(documentId);
  });
  operationEdit(peerDirectory, db => {
    db.prepare('UPDATE op_company_files SET bytes = zeroblob(size) WHERE id = ?').run(selectedId);
    db.prepare("UPDATE op_company SET payload = json_set(payload, '$.updatedBy', ?)").run(member.id);
  });
  const { report } = await plan(directory);
  const root = find(report);
  const fileIssues = ordinal => root.diagnostics.filter(d => d.domain === 'files' && d.ordinal === ordinal).map(d => d.code).sort();
  assert.deepEqual(fileIssues(1), ['file_hash_invalid', 'file_logo_signature_mismatch', 'file_name_invalid', 'file_storage_invalid']);
  assert.deepEqual(fileIssues(2), []);
  for (const index of [3, 5]) {
    assert.deepEqual(fileIssues(index), ['file_hash_duplicate', 'file_mime_unrecognized', 'file_name_invalid', 'file_size_mismatch']);
    const file = root.files[index - 1];
    assert.equal(file.mime, 'other');
    assert.equal(file.recovery, 'requires_review');
    assert.equal(file.declaredBytes, file.storedBytes + 1);
  }
  assert.deepEqual(root.diagnostics.at(-1), { code: 'profile_logo_wrong_kind', domain: 'profile', ordinal: 1 });
  assert.equal(root.profile.logoOrdinal, null);
  const other = find(report, peer);
  assert.equal(other.profile.author, 'outside_scope');
  assert.equal(other.profile.logo, 'requires_review');
  assert.deepEqual(other.diagnostics.map(d => d.code), ['file_logo_signature_mismatch', 'profile_author_outside_scope', 'profile_logo_requires_review']);
  assertPrivate(report, [mime, 'mig39-private-duplicate', member.id]);
});

test('older shapes preserve default privacy, distinguish missing tables and reject ambiguous governance', async t => {
  const { directory, peerDirectory, peer } = await fixture(t);
  operationEdit(directory, db => db.exec("DROP TABLE op_company; DELETE FROM op_meta WHERE key = 'meeting_webhook'"));
  operationEdit(peerDirectory, db => db.exec('DROP TABLE op_company_files; UPDATE op_company SET payload = \'{}\''));
  const older = await plan(directory);
  const root = find(older.report);
  assert.equal(root.profile, null);
  assert.equal(root.origin, 'marker_absent');
  assert.deepEqual(root.files.map(file => file.recovery), ['requires_review', 'metadata_consistent', 'metadata_consistent', 'requires_review']);
  assert.deepEqual(root.diagnostics.map(d => d.code), ['file_logo_without_profile', 'file_logo_without_profile']);
  const other = find(older.report, peer);
  assert.deepEqual(other.profile, { ordinal: 1, updatedAt: at(1, 3), shareWithAgents: false, sharing: 'default_private',
    author: 'unattributed', logo: 'none', logoOrdinal: null });
  assert.deepEqual(other.files, []);
  operationEdit(directory, db => db.exec('DROP TABLE op_company_files'));
  const set = payload => profile(peerDirectory, 'UPDATE op_company SET payload = ?', payload);
  set(JSON.stringify({ shareWithAgents: false, logoId: 0 }));
  const noLogo = await plan(directory);
  assert.equal(find(noLogo.report).status, 'absent');
  assert.equal(find(noLogo.report, peer).profile.logo, 'none');
  set(JSON.stringify({ shareWithAgents: true, logoId: selectedId }));
  const missing = await plan(directory);
  assert.deepEqual(find(missing.report, peer).diagnostics, [{ code: 'profile_logo_missing', domain: 'profile', ordinal: 1 }]);
  for (const [payload, expected] of [
    [String.raw`{"shareWithAgents":true,"shareWith\u0041gents":false}`, 'profile_governance_duplicate'],
    [marker, 'profile_payload_invalid'],
    [JSON.stringify({ shareWithAgents: marker }), 'profile_sharing_invalid']
  ]) {
    set(payload);
    const invalid = await plan(directory);
    assert.equal(find(invalid.report, peer).profile.sharing, 'requires_review');
    assert.equal(find(invalid.report, peer).profile.shareWithAgents, null);
    assert.deepEqual(find(invalid.report, peer).diagnostics, [{ code: expected, domain: 'profile', ordinal: 1 }]);
    assertPrivate(invalid.report);
  }
});

test('inventory checks extraction limits and image documents without returning their contents', async t => {
  const { directory, peerDirectory, peer, imageDocument } = await fixture(t);
  const divergentText = '😀'.repeat(100001);
  operationEdit(directory, db => {
    const extracted = db.prepare('UPDATE op_company_files SET extracted = ? WHERE id = ?');
    extracted.run(divergentText, documentId);
    extracted.run(marker, imageDocument.id);
    db.prepare('UPDATE op_company_files SET bytes = zeroblob(size) WHERE id = ?').run(imageDocument.id);
  });
  operationEdit(peerDirectory, db => db.prepare('UPDATE op_company_files SET extracted = ? WHERE id = ?')
    .run('é'.repeat(200000), documentId));
  const { report } = await plan(directory);
  const root = find(report);
  assert.deepEqual(root.diagnostics, [
    { code: 'file_extraction_invalid', domain: 'files', ordinal: 2 },
    { code: 'file_document_signature_mismatch', domain: 'files', ordinal: 2 },
    { code: 'file_extraction_invalid', domain: 'files', ordinal: 3 }
  ]);
  assert.equal(root.files[2].hasExtractedText, true);
  assert.equal(root.files[2].recovery, 'requires_review');
  assert.deepEqual(find(report, peer).diagnostics, []);
  assertPrivate(report, [divergentText.slice(0, 10), 'é'.repeat(10)]);
});

test('inventory rejects a swapped snapshot and a view posing as the material table', async t => {
  const { directory, peerDirectory, peer } = await fixture(t);
  const { manifest } = await plan(directory);
  copyFileSync(join(peerDirectory, operationsFile), join(directory, operationsFile));
  await assert.rejects(planLegacyCompanyProfile(directory, manifest), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const chronological = await plan(directory);
  assert.equal(find(chronological.report, peer).profile.logo, 'linked');
  operationEdit(peerDirectory, db => db.prepare('UPDATE op_company SET updated_at = ?').run(at(0)));
  const divergent = await plan(directory);
  assert.deepEqual(find(divergent.report, peer).diagnostics, [{ code: 'profile_logo_chronology_unverified', domain: 'profile', ordinal: 1 }]);
  operationEdit(peerDirectory, db => db.exec("DROP TABLE op_company_files; CREATE VIEW op_company_files AS SELECT payload FROM op_company"));
  const spoofed = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyCompanyProfile(directory, spoofed), error => {
    assert.equal(error.code, 'LEGACY_COMPANY_PROFILE_INVALID');
    assert.equal(error.cause, undefined);
    assertPrivate(error.message);
    return true;
  });
});

test('private read authenticates the accepted root and workspace before returning the original profile bytes', async t => {
  const { directory, peerDirectory, peer, absent, unprovisioned, keys, member } = await fixture(t);
  const rawTime = '2026-11-28T22:06:00-03:00';
  const rawPayload = `{ "name": "${marker}", "shareWithAgents": true, "updatedBy": "${member.id}", "logoId": "${selectedId}" }\n`;
  profile(directory, 'UPDATE op_company SET payload = ?, updated_at = ?', rawPayload, rawTime);
  const { manifest, report } = await plan(directory);
  const selected = selectProfile('default', report);
  const getLegacyKey = t.mock.fn(({ workspaceId }) => keys.get(workspaceId));
  const result = await readLegacyPrivateCompanyProfile(directory, manifest, selected, { getLegacyKey });
  assert.equal(result.status, 'ready');
  const { source, authorId, diagnostics, ...projected } = result.profile;
  assert.equal(authorId, member.id);
  assert.deepEqual(projected, find(report).profile);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(source, { encoding: 'UTF-8', payload: { type: 'text', base64: Buffer.from(rawPayload).toString('base64') },
    updatedAt: { type: 'text', base64: Buffer.from(rawTime).toString('base64') } });
  assert.deepEqual(getLegacyKey.mock.calls.map(call => call.arguments), [[{
    workspaceId: 'default', sourceManifestSha256: report.manifestSha256
  }]]);

  for (const [workspaceId, status] of [[absent, 'absent'], [unprovisioned, 'unprovisioned']]) {
    assert.deepEqual(await readLegacyPrivateCompanyProfile(directory, manifest, selectProfile(workspaceId, report)),
      { status, profile: null });
  }
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, manifest, selected, { getLegacyKey: () => keys.get(peer) }),
    { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, manifest, selected, { getLegacyKey: () => { throw new Error(marker); } }),
    error => error.code === 'LEGACY_OPERATION_KEY_UNAVAILABLE' && !error.message.includes(marker) && error.cause === undefined);
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, manifest, { ...selected, companyProfilePlanSha256: 'e'.repeat(64) }, { getLegacyKey }),
    { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  copyFileSync(join(peerDirectory, operationsFile), join(directory, operationsFile));
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, manifest, selected, { getLegacyKey }),
    { code: 'LEGACY_INVENTORY_MISMATCH' });
  const moved = await plan(directory);
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, moved.manifest, selectProfile('default', moved.report),
    { getLegacyKey: () => keys.get(peer) }), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  assert.equal(getLegacyKey.mock.callCount(), 1);
});

test('private read retains pending profile evidence byte for byte with exposure handled by the archive', async t => {
  const { directory, custody, peer, peerDirectory } = await fixture(t);
  const malformed = Buffer.from([0, 255, 195, 0, 97]);
  const updatedAt = 'instante ainda sem conciliação';
  profile(directory, 'UPDATE op_company SET payload = ?, updated_at = ?', malformed, updatedAt);
  const { manifest, report } = await plan(directory);
  const recovered = await readLegacyPrivateCompanyProfile(directory, manifest, selectProfile('default', report), custody);
  assert.equal(recovered.status, 'requires_review');
  assert.equal(recovered.profile.shareWithAgents, null);
  assert.equal(recovered.profile.authorId, null);
  assert.equal(recovered.profile.logoOrdinal, null);
  assert.deepEqual(recovered.profile.source.payload, { type: 'blob', base64: malformed.toString('base64') });
  assert.deepEqual(recovered.profile.source.updatedAt, { type: 'text', base64: Buffer.from(updatedAt).toString('base64') });
  assert.deepEqual(recovered.profile.diagnostics.map(issue => issue.code), ['profile_update_invalid', 'profile_payload_invalid']);
  operationEdit(peerDirectory, db => db.exec("DELETE FROM op_meta WHERE key = 'meeting_webhook'"));
  const withoutMarker = await plan(directory);
  const lookup = t.mock.fn(custody.getLegacyKey);
  await assert.rejects(readLegacyPrivateCompanyProfile(directory, withoutMarker.manifest, selectProfile(peer, withoutMarker.report),
    { getLegacyKey: lookup }), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  assert.equal(lookup.mock.callCount(), 0);
  operationEdit(peerDirectory, db => db.exec('DELETE FROM op_company'));
  const empty = await plan(directory);
  assert.deepEqual(await readLegacyPrivateCompanyProfile(directory, empty.manifest, selectProfile(peer, empty.report)),
    { status: 'absent', profile: null });
});

test('private material read binds one ordinal to custody and preserves text, logos and content independently of a profile', async t => {
  const { directory, peerDirectory, peer, absent, unprovisioned, keys, custody, prior, imageDocument } = await fixture(t);
  const text = 'Revisão interna\0com emoji 😀';
  const name = 'Nome privado 😀.txt';
  const originalAt = '2026-11-28T22:01:00-03:00';
  profile(peerDirectory, 'UPDATE op_company_files SET name = ?, extracted = ?, created_at = ? WHERE id = ?', name, text, originalAt, documentId);
  operationEdit(peerDirectory, db => db.exec('DELETE FROM op_company'));
  const { manifest, report } = await plan(directory);
  const read = (workspaceId, ordinal, authorization = custody) =>
    readLegacyPrivateCompanyMaterial(directory, manifest, selectMaterial(workspaceId, report, ordinal), authorization);
  const getLegacyKey = t.mock.fn(custody.getLegacyKey);
  const root = await read('default', 3, { getLegacyKey });
  assert.equal(root.material.id, documentId);
  assert.deepEqual(root.material.bytes, document);
  assert.equal(root.material.hash, createHash('sha256').update(document).digest('hex'));
  assert.equal(root.material.extracted, document.toString());
  assert.deepEqual(getLegacyKey.mock.calls[0].arguments, [{ workspaceId: 'default', sourceManifestSha256: report.manifestSha256 }]);
  const other = await read(peer, 1);
  assert.equal(other.material.id, documentId);
  assert.deepEqual([other.material.role, other.material.name, other.material.extracted, other.material.sourceCreatedAt, other.material.createdAt],
    ['document', name, text, originalAt, at(1, 1)]);
  const [retained, original, image] = await Promise.all([1, 4, 2].map(ordinal => read('default', ordinal)));
  assert.deepEqual([retained.material.role, retained.material.id], ['retained_logo', prior.id]);
  assert.deepEqual([image.material.role, image.material.id, image.material.extracted], ['document', imageDocument.id, '']);
  assert.deepEqual([original.material.role, original.material.id, original.material.bytes], ['selected_logo', selectedId, png]);
  assert.deepEqual(await read(peer, 2), { ordinal: 2, material: null, status: 'requires_review',
    diagnostics: [{ code: 'file_logo_without_profile', domain: 'files', ordinal: 2 }] });
  for (const [workspaceId, status] of [[absent, 'absent'], [unprovisioned, 'unprovisioned']]) {
    const missing = await read(workspaceId, 1, { getLegacyKey });
    assert.deepEqual(missing, { status, ordinal: 1, diagnostics: [], material: null });
  }
  await assert.rejects(read('default', 3, { getLegacyKey: () => keys.get(peer) }), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  await assert.rejects(read('default', 9), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
  await assert.rejects(read('default', 0), TypeError);
  assert.equal(getLegacyKey.mock.callCount(), 1);
  assertPrivate(report, [name, text, prior.id, imageDocument.id]);
  copyFileSync(join(peerDirectory, operationsFile), join(directory, operationsFile));
  await assert.rejects(read('default', 3), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('private material read checks the actual digest and enforces the file size boundary', async t => {
  const { directory, peerDirectory, peer, custody, imageDocument } = await fixture(t);
  const privateDigest = createHash('sha256').update('MIG41_DIVERGENCIA_PRIVADA').digest('hex');
  profile(directory, 'UPDATE op_company_files SET hash = ? WHERE id = ?', privateDigest, selectedId);
  const allowed = Buffer.alloc(legacyCompanyMaterialMaxBytes, 61);
  allowed.set([0xff, 0xd8, 0xff]);
  profile(directory, 'UPDATE op_company_files SET size=?, bytes=?, hash=? WHERE id=?', allowed.length, allowed,
    createHash('sha256').update(allowed).digest('hex'), imageDocument.id);
  operationEdit(peerDirectory, db => db.prepare('UPDATE op_company_files SET size=?, bytes=zeroblob(?) WHERE id=?')
    .run(legacyCompanyMaterialMaxBytes + 1, legacyCompanyMaterialMaxBytes + 1, documentId));
  const { manifest, report } = await plan(directory);
  const read = (workspaceId, ordinal) => readLegacyPrivateCompanyMaterial(directory, manifest, selectMaterial(workspaceId, report, ordinal), custody);
  const checked = await read('default', 2);
  assert.equal(checked.status, 'ready');
  assert.equal(checked.material.extracted, '');
  assert.ok(checked.material.bytes.equals(allowed));
  const changed = await read('default', 4);
  assert.deepEqual(changed, { status: 'requires_review', ordinal: 4, material: null,
    diagnostics: [{ code: 'file_hash_mismatch', domain: 'files', ordinal: 4 }] });
  const outside = await read(peer, 1);
  assert.deepEqual(outside, { status: 'requires_review', ordinal: 1, material: null,
    diagnostics: [{ code: 'file_size_outside_runtime', domain: 'files', ordinal: 1 }] });
  assertPrivate([changed, outside], [privateDigest]);
  checked.material.bytes.fill(0);
});

test('private material read archives an ambiguous logo without making it a verified selection', async t => {
  const { directory, custody } = await fixture(t);
  const ambiguous = String.raw`{"logoId":"mig39-private-selected-id","logo\u0049d":"unknown"}`;
  profile(directory, 'UPDATE op_company SET payload = ?', ambiguous);
  const { manifest, report } = await plan(directory);
  const result = await readLegacyPrivateCompanyMaterial(directory, manifest, selectMaterial('default', report, 4), custody);
  assert.equal(result.status, 'ready');
  assert.equal(result.material.role, 'unresolved_logo');
  assert.deepEqual(result.material.bytes, png);
});

test('prepared company reads reuse narrow custody and clear material bytes when the callback ends', async t => {
  const { directory, peer, custody } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const prepared = await prepareLegacyCompanyImport(directory, manifest);
  const chosen = selectMaterial('default', prepared.plan, 3);
  const invalid = { code: 'LEGACY_COMPANY_PROFILE_INVALID' };
  const getLegacyKey = t.mock.fn(custody.getLegacyKey);
  let expired, source, buffer;
  await prepared.authorize(['default'], { getLegacyKey }, async open => {
    expired = open;
    await assert.rejects(open(peer, () => assert.fail('A empresa sem autorização foi aberta.')), invalid);
    await open('default', async current => {
      source = current;
      assert.equal(readPreparedLegacyCompanyProfile(source, chosen).profile.shareWithAgents, true);
      assert.throws(() => readPreparedLegacyCompanyProfile(source, { ...chosen, workspaceId: peer }), invalid);
      await withPreparedLegacyCompanyMaterial(source, chosen, async result => {
        buffer = result.material.bytes;
        assert.deepEqual(buffer, document);
        await assert.rejects(withPreparedLegacyCompanyMaterial(source, chosen, () => assert.fail('Foi aberta uma segunda leitura.')), invalid);
        result.material.bytes = Buffer.from('outra referência');
      });
      assert.ok(buffer.every(byte => byte === 0));
    });
    await open('default', second => assert.equal(readPreparedLegacyCompanyProfile(second, chosen).profile.logoOrdinal, 4));
    assert.throws(() => readPreparedLegacyCompanyProfile(source, chosen), invalid);
  });
  await assert.rejects(expired('default', () => assert.fail('A origem expirada foi aberta.')), invalid);
  await assert.rejects(withPreparedLegacyCompanyMaterial(source, chosen, () => assert.fail('A origem expirada foi lida.')), invalid);
  await assert.rejects(prepared.authorize(['MIG42_FORA_DO_ESCOPO'], { getLegacyKey }, () => assert.fail('Foi autorizada outra empresa.')),
    error => error.code === invalid.code && prepared.reportedOriginWorkspace(error) === undefined);
  assert.equal(getLegacyKey.mock.callCount(), 1);
});

test('prepared diagnostics stay immutable across readers and the original logo can be verified independently', async t => {
  const { directory, custody } = await fixture(t);
  const malformed = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]),
    Buffer.from(`","shareWithAgents":"ambiguous","logoId":"${selectedId}"}`)]);
  profile(directory, 'UPDATE op_company SET payload=CAST(? AS TEXT)', malformed);
  profile(directory, "UPDATE op_company_files SET name='invalid/file.txt' WHERE id=?", documentId);
  const manifest = await inventoryLegacyCopy(directory);
  const prepared = await prepareLegacyCompanyImport(directory, manifest);
  const selection = selectMaterial('default', prepared.plan, 3);
  await prepared.authorize(['default'], custody, open => open('default', async source => {
    assert.equal(readPreparedLegacyCompanyLogoId(source, selection), selectedId);
    const first = readPreparedLegacyCompanyProfile(source, selection);
    first.profile.diagnostics[0].domain = 'changed';
    const second = readPreparedLegacyCompanyProfile(source, selection);
    assert.equal(second.profile.diagnostics[0].domain, 'profile');
    assert.equal(second.profile.source.payload.base64, malformed.toString('base64'));
    await withPreparedLegacyCompanyMaterial(source, selection, result => {
      assert.equal(result.status, 'requires_review');
      result.diagnostics[0].domain = 'changed';
    });
    await withPreparedLegacyCompanyMaterial(source, selection, result => {
      assert.equal(result.status, 'requires_review');
      assert.equal(result.material, null);
      assert.equal(result.diagnostics[0].domain, 'files');
    });
  }));
});
