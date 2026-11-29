import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyCompanyProfilePlanSha256, planLegacyCompanyProfile, readLegacyPrivateCompanyProfile } from './storage/legacy-company-profile.js';
import { inventoryLegacyCopy } from './storage/legacy-inventory.js';
import { at } from './tests/legacy-calendar-fixture.js';
import { companyProfileFixture as fixture, document, documentId, marker, operationEdit, operationsFile, png, selectedId,
  selectProfile, website } from './tests/legacy-company-profile-fixture.js';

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
