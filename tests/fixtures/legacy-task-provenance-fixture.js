import assert from 'node:assert/strict';

/** Exercise the SQLite runtime's real merge, ID reuse and subsequent task edit. */
export function seedReusedLeadTask(crm, operations, owner, at, setClock) {
  const address = '5511000000032@s.whatsapp.net';
  const alternate = '320032@lid';
  const receive = (input, minute) => crm.receive({ channel: 'whatsapp', body: 'Mensagem sintética',
    externalId: `fixture-mig32-${minute}`, createdAt: at(minute), ...input });
  const kept = receive({ address }, 20);
  const dropped = receive({ address: alternate }, 21);
  setClock(22);
  const task = operations.createTask({ title: 'Tarefa sintética antes da mesclagem', leadId: dropped.id, dueAt: at(50), alertMinutes: 0 }, owner);
  assert.equal(receive({ address, alternate }, 23).id, kept.id);
  assert.equal(crm.get(dropped.id), undefined);
  const reused = crm.captureLead({ channel: 'email', address: 'lead-mig32@example.test', name: 'Lead sintético independente', createdAt: at(24) });
  assert.equal(reused.id, dropped.id);
  setClock(25);
  const edited = operations.updateTask(task.id, { title: 'Tarefa sintética após a mesclagem' }, owner);
  assert.deepEqual([edited.leadId, edited.createdAt, edited.updatedAt], [reused.id, at(22), at(25)]);
  setClock(51);
  operations.checkDue();
  assert.ok(operations.notifications(owner).some(alert => alert.taskId === task.id));
  return edited;
}
