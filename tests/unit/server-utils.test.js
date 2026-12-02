import test from 'node:test';
import assert from 'node:assert/strict';
import { writeAuthorizedInboxEvent } from '../../src/http/utils.js';

test('a caixa de entrada coalesce avisos pendentes e confere a revogação antes de publicar', async () => {
  const checks = [];
  const frames = [];
  let closed = false;
  const response = {
    crmSessionCurrent() {
      const check = Promise.withResolvers();
      checks.push(check);
      return check.promise;
    },
    write: frame => frames.push(frame),
    end() { closed = true; }
  };
  const first = writeAuthorizedInboxEvent(response, 'event: inbox\ndata: updated\n\n');
  const pending = Array.from({ length: 10 }, () => writeAuthorizedInboxEvent(response, ': heartbeat\n\n'));
  pending.push(writeAuthorizedInboxEvent(response));
  assert.equal(checks.length, 1);
  checks[0].resolve(true);
  await Promise.all(pending);
  assert.equal(checks.length, 2);
  assert.deepEqual(frames, []);
  checks[1].resolve(false);
  await first;
  assert.equal(closed, true);
  assert.deepEqual(frames, []);
});
