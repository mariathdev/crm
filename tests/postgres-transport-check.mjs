import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { openDemoPostgresWriter } from '../storage/demo-postgres-writer.js';
import { postgresTransport } from '../storage/postgres-transport.js';

const connection = { host:'postgres-fixture', port:5432, database:'crm_fixture', user:'crm_runtime',
  password:process.env.CRM_TEST_PG_PASSWORD, connectionTimeoutMillis:5000 };
const ownerEmail='postgres-transport@example.test';
assert.match(connection.password,/^[a-f0-9]{64}$/);
const directory=await mkdtemp(join(tmpdir(),'crm-transport-'));
const caFile=join(directory,'root.crt');
const otherCa=join(directory,'other.crt');
const tls={caFile};
const start={directory,setting:'1',bindAddress:'127.0.0.1',whatsappEnabled:false,ownerEmail,requireTls:true};
let writer;
try {
  await writeFile(caFile,Buffer.from(process.env.CRM_TEST_PG_TLS_CA,'base64'),{mode:0o400,flag:'wx'});
  await writeFile(otherCa,Buffer.from(process.env.CRM_TEST_PG_TLS_OTHER_CA,'base64'),{mode:0o400,flag:'wx'});
  const marker=join(directory,'postgres-demo-writer.json');
  const { user, connectionTimeoutMillis, ...config } = connection;
  await writeFile(marker,JSON.stringify({...config,secret:randomBytes(32).toString('base64url'),keyId:'transport-fixture-v1'}),
    {mode:0o600,flag:'wx'});
  await assert.rejects(openDemoPostgresWriter(start), /autoridade certificadora privada/);
  await rm(marker);
  const linkedCa=join(directory,'symlink.crt');
  await symlink(caFile,linkedCa);
  await assert.rejects(postgresTransport(connection.host,{caFile:linkedCa},true),/autoridade certificadora privada/);
  await chmod(caFile,0o664);
  await assert.rejects(postgresTransport(connection.host,tls,true),/autoridade certificadora privada/);
  await chmod(caFile,0o400);

  const probe = async (host, trust) => {
    const client = new pg.Client({ ...connection, host, ...(trust ? await postgresTransport(host,trust,true) : {ssl:false}) });
    try { await client.connect(); }
    catch (error) {
      await client.end().catch(()=>{});
      throw error;
    }
    return client;
  };
  const refuse = async (host, trust, error) => {
    await assert.rejects(async () => {
      const unexpected=await probe(host,trust);
      await unexpected.end();
    },error);
  };
  await refuse(connection.host,null,{code:'28000'});
  await refuse(connection.host,{caFile:otherCa},{code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'});
  await refuse('postgres-fixture-wrong-name',tls,{code:'ERR_TLS_CERT_ALTNAME_INVALID'});

  const ownerPassword = randomBytes(24).toString('base64url');
  const seed = spawnSync(process.execPath,['tests/postgres-webauthn-browser-seed.mjs',directory],{
    input:JSON.stringify({email:ownerEmail,ownerPassword,caFile}),
    stdio:['pipe','ignore','inherit']
  });
  assert.equal(seed.status,0,'A identidade PostgreSQL da prova precisa ser provisionada.');
  writer=await openDemoPostgresWriter(start);
  const auth=await writer.openAuth();
  await writer.prepareWorkspace('default');
  const member=await auth.workspaceUser('default','owner');
  assert.equal(member.id,'owner');
  const runtime=writer.attach({workspaceId:'default',auth});
  assert.deepEqual(await runtime.readPipelineActivation(()=>{}),{version:0,draftVersion:null,updatedAt:null});

  const observer=await probe(connection.host,tls);
  try {
    const wanted=['follow-leadz-demo-writer','follow-leadz-demo-auth','follow-leadz-demo-reports'];
    const {rows}=await observer.query(`SELECT activity.application_name AS name, transport.ssl,transport.version
      FROM pg_catalog.pg_stat_activity activity JOIN pg_catalog.pg_stat_ssl transport ON transport.pid=activity.pid
      WHERE activity.application_name=ANY($1) AND activity.datname=current_database()`,[wanted]);
    assert.deepEqual([...new Set(rows.map(row=>row.name))].sort(),[...wanted].sort());
    assert.ok(rows.every(row=>row.ssl&&['TLSv1.2','TLSv1.3'].includes(row.version)));
  } finally { await observer.end(); }
  console.log('Transporte PostgreSQL: escritor, identidade e relatórios com TLS. Autoridade incorreta, nome diferente e TCP claro recusados.');
  await writer.close();
  writer = undefined;
  await assertVpsValidation(directory, ownerPassword);
} finally {
  await writer?.close();
  await rm(directory,{recursive:true,force:true});
}

async function assertVpsValidation(dataDirectory, password) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const host = 'crm.followleadz.com.br';
  const origin = 'https://' + host;
  const server = spawn(process.execPath, ['server.js'], { stdio: ['ignore', 'ignore', 'inherit'], env: {
    PATH: process.env.PATH, DATA_DIR: dataDirectory, PORT: String(port), WHATSAPP_ENABLED: '0',
    CRM_PUBLIC_ORIGIN: origin, CRM_OWNER_EMAIL: ownerEmail, CRM_REQUIRE_PRIVILEGED_MFA: '1', CRM_REQUIRE_POSTGRES: '1',
    CRM_DEMO_POSTGRES: '1', CRM_REQUIRE_POSTGRES_TLS: '1', CRM_VPS_SYNTHETIC_STAGING: '1'
  } });
  const closed = once(server, 'exit');
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt += 1) {
      const health = await fetch(`http://127.0.0.1:${port}/health/postgres`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (health?.status === 204) { ready = true; break; }
      await delay(100);
    }
    assert.ok(ready, 'O perfil da VPS deve usar o banco TLS no ensaio interno.');
    assert.equal((await fetch(`http://127.0.0.1:${port}/login`)).status, 403);
    const json = JSON.stringify({ email: ownerEmail, password });
    const login = requestHeaders => new Promise((resolve, reject) => {
      const action = request({ hostname: '127.0.0.1', port, path: '/api/auth/login', method: 'POST', timeout: 5000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), ...requestHeaders } }, async response => {
        try {
          const pieces = [];
          for await (const piece of response) pieces.push(piece);
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(pieces).toString()) });
        } catch (error) { reject(error); }
      });
      action.once('timeout', () => action.destroy(new Error('A autenticação não respondeu.')));
      action.once('error', reject);
      action.end(json);
    });
    assert.equal((await login({ Host: 'crm.example.test', Origin: 'https://crm.example.test', 'X-Forwarded-Proto': 'https' })).status, 403);
    const signed = await login({ Host: host, Origin: origin, 'X-Forwarded-Proto': 'https' });
    assert.equal(signed.status, 202);
    assert.equal(signed.body.mfa.type, 'register');
    assert.equal(signed.body.mfa.publicKey.rp.id, host);
    console.log('Perfil PostgreSQL da VPS: origem alternativa recusada e inscrição WebAuthn vinculada ao domínio canônico.');
  } finally {
    server.kill('SIGTERM');
    await closed;
  }
}
