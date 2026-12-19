// smoke: the app opens, the synthetic owner signs in, and every side-menu screen opens with no server error
// (5xx or failed API call) and no page error, one screenshot each. `crm-e2e run smoke` must pass on a fresh checkout.
// The UI has no page URLs: screens open only from the side menu (#sidebar button.nav-item).

// sidebar buttons that are not screens: the channel picker, help, the workspace menu and sign-out
const NOT_SCREENS = new Set(['logout', 'channel-button', 'open-help', 'workspace-menu']);

export default async function flow(t) {
  const { page } = t;

  await t.setup('the app shell loads after sign-in', async () => {
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    t.expectNoErrors();
    await t.shot('signed-in', { tester: true, viewport: true, label: 'Owner signed in, app shell loaded', expected: 'Sign-in lands on the CRM' });
  });

  const items = await page.locator('#sidebar button.nav-item').evaluateAll((nodes) =>
    nodes.filter((n) => n.id && n.getClientRects().length && getComputedStyle(n).display !== 'none')
      .map((n) => ({ id: n.id, label: n.textContent.replace(/\s+/g, ' ').trim() })));
  const screens = items.filter((i) => !NOT_SCREENS.has(i.id));
  t.log(`side menu: ${screens.length} screens: ${screens.map((s) => s.label).join(', ')}`);
  if (screens.length < 5) throw new Error(`only ${screens.length} side-menu items visible for the owner; expected the full menu`);

  for (const { id, label } of screens) {
    await t.step(`${label} (#${id}) opens without errors`, async () => {
      await t.menu(`#${id}`);
      // some items (Central de leads, Mensagens salvas) open a dialog over the current screen: shoot it, then close it
      const dialog = page.locator('dialog[open]');
      if (await dialog.count()) {
        await t.shot(id.replace(/^(nav|open)-/, ''), { tester: true, label, expected: `${label} opens as a dialog and closes without errors` });
        await page.keyboard.press('Escape');
        if (await dialog.count()) await dialog.last().locator('button.close, button[aria-label="Fechar"]').first().click();
        await dialog.first().waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        if (await page.locator('dialog[open]').count()) throw new Error(`the dialog opened by ${label} does not close`);
      } else {
        await page.locator('#section-name').waitFor({ state: 'visible' });
        await t.shot(id.replace(/^(nav|open)-/, ''), { tester: true, viewport: true, label, expected: `${label} loads with its content and no errors` });
      }
      t.expectNoErrors();
    });
  }
}
