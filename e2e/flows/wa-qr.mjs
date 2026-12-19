// wa-qr (card 5): with WhatsApp enabled (CRM_E2E_WHATSAPP=1, SQLite profile, needs internet), "Gerar QR" on a clean
// channel reaches a QR instead of going offline with 405. No account is paired and nothing is sent.
export default async function flow(t) {
  await t.page.locator('#sidebar').waitFor({ state: 'visible' });
  let id;
  await t.step('a channel exists', async () => {
    const list = await t.api('GET', '/api/channels');
    t.log(`GET /api/channels -> HTTP ${list.status} ${list.text.slice(0, 200)}`);
    const channels = list.json?.channels ?? list.json ?? [];
    id = channels[0]?.id;
    if (!id) {
      const made = await t.api('POST', '/api/channels', { name: 'Canal de teste' });
      t.log(`POST /api/channels -> HTTP ${made.status} ${made.text.slice(0, 200)}`);
      id = made.json?.channel?.id ?? made.json?.id;
    }
    if (!id) throw new Error('no channel id');
  });
  await t.step('starting the connection reaches a QR (not 405 offline)', async () => {
    const start = await t.api('POST', `/api/channels/${id}/connect`, { fresh: true });
    t.log(`POST connect -> HTTP ${start.status}`);
    let last = '';
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const res = await t.api('GET', `/api/channels/${id}?pairing=1`);
      const status = res.json?.status ?? res.json?.channel?.status ?? res.json ?? {};
      last = JSON.stringify({ state: status.state, detail: status.detail, hasQr: Boolean(status.qr) });
      if (status.qr || status.state === 'qr') { t.log(`QR ready: ${last}`); return; }
      if (status.state === 'offline' && i > 3) break;
    }
    throw new Error(`no QR; last status ${last}`);
  });
}
