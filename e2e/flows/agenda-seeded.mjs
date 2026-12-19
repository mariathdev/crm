// agenda-seeded (card 4): with a calendar created, the Agenda screen shows content instead of "Nenhuma agenda disponível".
export default async function flow(t) {
  const { page } = t;
  await page.locator('#sidebar').waitFor({ state: 'visible' });
  await t.step('create a calendar through the API', async () => {
    const res = await t.api('POST', '/api/calendars', { name: 'Agenda da equipe', color: '#1f6feb', timezone: 'America/Sao_Paulo', provider: 'local', shared: true, syncEnabled: false, active: true });
    t.log(`POST /api/calendars -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
    if (res.status >= 400) throw new Error(`calendar not created: HTTP ${res.status}`);
  });
  await t.step('Agenda shows the calendar, not the empty state', async () => {
    await page.reload();
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    const id = await page.locator('#sidebar button.nav-item').evaluateAll((n) => (n.find((x) => /agenda/i.test(x.textContent)) || {}).id);
    if (!id) throw new Error('no Agenda item in the side menu');
    await t.menu(`#${id}`);
    await page.waitForTimeout(1500);
    const text = await page.locator('main').innerText().catch(() => '');
    await t.shot('agenda-seeded', { tester: true, viewport: true, label: 'Agenda with a calendar', expected: 'The calendar view shows, no empty state' });
    if (/Nenhuma agenda dispon/i.test(text)) throw new Error('Agenda still shows the empty state');
    t.expectNoErrors();
  });
}
