// repro-p1: reproduces the open P1 items from docs/achados-validacao-local.txt against the running app.
export default async function flow(t) {
  const { page } = t;
  for (const path of ['/api/calendar-events', '/api/ai/calendar-actions']) {
    await t.step(`item 1: POST ${path} with an empty body must not be a 500`, async () => {
      const res = await t.api('POST', path, {});
      t.log(`POST ${path} {} -> HTTP ${res.status} ${res.text.slice(0, 160)}`);
      if (res.status >= 500) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    });
  }
  await t.step('item 2: OAuth return opens Integrações', async () => {
    await page.goto(new URL('/?integration_oauth=connected&accountId=x', page.url().startsWith('http') ? page.url() : 'http://127.0.0.1:4290/').href);
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    await page.waitForTimeout(2500);
    const open = await page.locator('#section-name').innerText().catch(() => '');
    t.log(`section after OAuth return: "${open}"; url ${page.url()}`);
    await t.shot('oauth-return', { tester: true, viewport: true, label: 'After OAuth return', expected: 'Integrações opens by itself and the URL is cleaned' });
    if (!/integra|conex/i.test(open) && !(await page.locator('dialog[open]').count())) throw new Error(`Integrações did not open (section "${open}")`);
  });
}
