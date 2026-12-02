import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { passwordHash } from '../../src/auth/index.js';
import { allPermissions } from '../../src/auth/permissions.js';
import { createDemoAuthIdentity } from '../../src/db/demo/auth-identity.js';
import { postgresTransport } from '../../src/db/core/transport.js';

const [directory] = process.argv.slice(2);
const { email, ownerPassword, caFile } = JSON.parse(readFileSync(0, 'utf8'));
const password = process.env.CRM_TEST_PG_PASSWORD;
if (!directory || !/^[a-f0-9]{64}$/.test(password ?? '') || !email?.endsWith('.test')
  || !/^[A-Za-z0-9_-]{32}$/.test(ownerPassword ?? '')) {
  throw new Error('Informe a identidade e a conexão descartáveis do ensaio.');
}
const keyId = 'browser-fixture-v1';
const secret = randomBytes(32);
const config = { host: 'postgres-fixture', port: 5432, database: 'crm_fixture', password };
const tls = caFile === undefined ? undefined : { caFile };
const transport = await postgresTransport(config.host, tls, false);
const pool = new pg.Pool({ ...config, ...transport, user: 'crm_runtime', connectionTimeoutMillis: 5000 });
const keyFor = ({ workspaceId, purpose }) => createHmac('sha256', secret).update(workspaceId + '/' + purpose).digest();
const keyProvider = { getActiveKey: scope => ({ id: keyId, key: keyFor(scope) }),
  getKey: scope => scope.keyId === keyId ? keyFor(scope) : undefined };
try {
  const identity = createDemoAuthIdentity({ pool, writePool: pool, keyProvider, directory, ownerEmail: email });
  const createdAt = Date.now();
  const salt = randomBytes(16).toString('hex');
  const result = await identity.importSnapshot({
    workspaces: [{ id: 'default', name: 'Empresa sintética de autenticação', createdAt }],
    users: [{ id: 'owner', email, name: 'Titular sintético', salt, passwordHash: passwordHash(ownerPassword, salt),
      globalRole: 'owner', active: true }],
    memberships: [{ workspaceId: 'default', userId: 'owner', name: 'Titular sintético', role: 'admin', jobRole: 'administrador',
      permissions: allPermissions, permissionRevision: 1, createdAt, active: true, protectedOwner: true }]
  });
  if (result.replayed) throw new Error('O ensaio exige um banco descartável vazio.');
  writeFileSync(join(directory, 'postgres-demo-writer.json'), JSON.stringify({ ...config,
    ...(tls && { tls }), secret: secret.toString('base64url'), keyId, webAuthnEnrollment: 'synthetic' }), { mode: 0o600, flag: 'wx' });
} finally {
  secret.fill(0);
  await pool.end();
}
