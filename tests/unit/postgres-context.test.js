import assert from 'node:assert/strict';
import test from 'node:test';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';

function fixture({ failures = {}, commitCommand = 'COMMIT' } = {}) {
  const calls = [];
  const client = {
    async query(statement, values) {
      calls.push([statement, values]);
      if (Object.hasOwn(failures, statement)) throw failures[statement];
      return { rows: [], command: statement === 'COMMIT' ? commitCommand : statement };
    },
    release(discard) {
      calls.push(['release', discard]);
    }
  };
  return { calls, pool: { async connect() { calls.push(['connect']); return client; } } };
}

test('sets scope before repository queries and invalidates a leaked transaction handle at commit', async () => {
  const { pool, calls } = fixture();
  let handle;
  await withWorkspaceTransaction(pool, 'default', async tx => {
    handle = tx;
    await tx.query('SELECT id FROM crm.workspace_records');
  });
  assert.deepEqual(calls, [
    ['connect'], ['BEGIN', undefined],
    ["SELECT pg_catalog.set_config('crm.workspace_id', $1, true)", ['default']],
    ['SELECT id FROM crm.workspace_records', undefined], ['COMMIT', undefined], ['release', undefined]
  ]);
  assert.throws(() => handle.query('SELECT 1'), /encerrada/);
});

test('rejects missing or malformed workspace scope before checking out a client', async () => {
  const { pool, calls } = fixture();
  for (const input of [undefined, '', ' default', 'default,foreign']) {
    await assert.rejects(withWorkspaceTransaction(pool, input, () => {}), /identificador/);
  }
  assert.deepEqual(calls, []);
});

test('rolls back after an operation fails and discards the client if rollback fails', async () => {
  const failure = new Error('repository failure');
  for (const failRollback of [false, true]) {
    const { pool, calls } = fixture({
      failures: failRollback ? { ROLLBACK: new Error('socket closed') } : {}
    });
    await assert.rejects(
      withWorkspaceTransaction(pool, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', () => { throw failure; }),
      error => error === failure
    );
    assert.deepEqual(calls.slice(-2), [['ROLLBACK', undefined], ['release', failRollback || undefined]]);
  }
});

test('does not report success when PostgreSQL completes an aborted transaction with ROLLBACK', async () => {
  const { pool, calls } = fixture({ commitCommand: 'ROLLBACK' });
  await assert.rejects(withWorkspaceTransaction(pool, 'default', () => 'not committed'), /reverteu/);
  assert.deepEqual(calls.slice(-2), [['COMMIT', undefined], ['release', undefined]]);
});
