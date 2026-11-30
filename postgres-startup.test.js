import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertSyntheticWriterProfile } from './storage/postgres-deployment-profile.js';

const application = fileURLToPath(new URL('./server.js', import.meta.url));

test('o perfil PostgreSQL recusa a partida antes de abrir ou criar a base histórica', t => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-postgres-required-'));
  t.after(() => rmSync(directory, { recursive:true, force:true }));
  const env = { ...process.env, DATA_DIR:directory, CRM_REQUIRE_POSTGRES:'1',
    CRM_BIND_ADDRESS:'127.0.0.1', WHATSAPP_ENABLED:'0', CRM_REQUIRE_PRIVILEGED_MFA:'1',
    CRM_PUBLIC_ORIGIN:'https://crm.example.com', CRM_OWNER_EMAIL:'proprietario@example.test', PORT:'4184' };
  delete env.CRM_DEMO_POSTGRES;
  const startup = spawnSync(process.execPath, [application], { env, encoding:'utf8', timeout:10000 });
  assert.ifError(startup.error);
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /exige um escritor PostgreSQL/);
  assert.deepEqual(readdirSync(directory), []);
  const missingConfiguration = spawnSync(process.execPath, [application], {
    env: { ...env, CRM_DEMO_POSTGRES:'1', CRM_PUBLIC_ORIGIN:'https://crm.example.test' },
    encoding:'utf8', timeout:10000
  });
  assert.ifError(missingConfiguration.error);
  assert.equal(missingConfiguration.status, 1);
  assert.match(missingConfiguration.stderr, process.platform === 'linux' ? /arquivo privado do escritor/ : /exige Linux/);
  assert.equal(readdirSync(directory).some(name => name.endsWith('.sqlite')), false);
});

test('a validação na VPS exige a origem canônica, TLS e WebAuthn e mantém efeitos externos desativados', () => {
  const publicOrigin = 'https://crm.followleadz.com.br';
  const canonical = { vpsValidation: true, bindAddress: '127.0.0.1', whatsappEnabled: false, captureInvitations: false,
    publicOrigin, mfaOrigin: new URL(publicOrigin), ownerEmail: 'proprietario@example.test', requireTls: true };
  assert.doesNotThrow(() => assertSyntheticWriterProfile(canonical));
  for (const rejected of [{ publicOrigin: 'https://outro.example.test', mfaOrigin: new URL('https://outro.example.test') },
    { mfaOrigin: null }, { requireTls: false }, { whatsappEnabled: true }, { captureInvitations: true },
    { invitationRelay() {} }, { recoveryRelay() {} }, { ownerEmail: 'titular@example.com' }, { bindAddress: '0.0.0.0' },
    { vpsValidation: false }]) {
    assert.throws(() => assertSyntheticWriterProfile({ ...canonical, ...rejected }), /Confira a origem/);
  }
  assert.doesNotThrow(() => assertSyntheticWriterProfile({ ...canonical, vpsValidation: false, publicOrigin: undefined, mfaOrigin: null }));
  assert.doesNotThrow(() => assertSyntheticWriterProfile({ ...canonical, vpsValidation: false, publicOrigin: 'https://crm.example.test',
    mfaOrigin: new URL('https://crm.example.test'), captureInvitations: true }));
});
