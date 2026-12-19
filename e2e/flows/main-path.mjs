// main-path: the seller's core loop. A demo conversation comes in, the owner replies to it from the inbox and moves
// the lead to another pipeline stage; the board then shows the lead in that stage.
export default async function flow(t) {
  const { page } = t;
  const name = `Lead E2E ${Date.now().toString(36)}`;
  const reply = `Olá! Obrigado pelo contato, já preparo sua proposta. (${name})`;
  let lead;

  await t.setup('a demo conversation arrives', async () => {
    const address = `5511${String(Date.now()).slice(-9)}`;
    const res = await t.api('POST', '/api/demo/inbound', { address, name, body: 'Oi, quero saber o preço do plano.' });
    if (res.status >= 300 || !res.json?.id) throw new Error(`POST /api/demo/inbound: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    lead = res.json;
    t.log(`lead ${lead.id} "${name}" in stage ${lead.stage}`);
  });

  await t.setup('open the conversation from the inbox', async () => {
    await t.menu('#nav-inbox');
    // the inbox lists one channel at a time; the demo conversation is on the demo channel
    const channel = page.locator('#channel-filter');
    if ((await channel.inputValue()) !== lead.channel) {
      await channel.selectOption(lead.channel);
      await t.quiet();
    }
    const card = page.locator(`#chat-list button.card[data-lead-id="${lead.id}"]`);
    await card.waitFor({ state: 'visible' });
    await card.click();
    await page.locator('#conversation').waitFor({ state: 'visible' });
    await page.locator('#lead-name', { hasText: name }).waitFor();
    t.expectNoErrors();
    await t.shot('conversation-open', { tester: true, label: `Conversation with ${name} open`, expected: 'The inbox opens the conversation' });
  });

  await t.step('reply to the conversation', async () => {
    await page.locator('#reply').fill(reply);
    const sent = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/leads/${lead.id}`);
    await page.locator('#send').click();
    const res = await sent;
    if (res.status() >= 300) throw new Error(`reply: HTTP ${res.status()} ${(await res.text()).slice(0, 200)}`);
    const bubble = page.locator('#history article.message.out', { hasText: reply });
    await bubble.waitFor({ state: 'visible' });
    t.expectNoErrors();
    await t.shot('reply-sent', { tester: true, mark: bubble, label: 'The reply shows in the thread as sent', expected: 'The reply is sent' });
  });

  let target;
  await t.step('move the lead to another pipeline stage', async () => {
    const select = page.locator('#lead-stage');
    await select.waitFor({ state: 'visible' });
    const current = await select.inputValue();
    const options = await select.locator('option').evaluateAll((os) => os.filter((o) => o.value && !o.disabled).map((o) => ({ value: o.value, label: o.textContent.trim() })));
    // the next stage forward when there is one, else any other
    const at = options.findIndex((o) => o.value === current);
    target = options[at + 1] ?? options.find((o) => o.value !== current);
    if (!target) throw new Error(`#lead-stage offers no stage other than ${current}`);
    const patched = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/leads/${lead.id}`);
    await select.selectOption(target.value);
    const res = await patched;
    if (res.status() >= 300) throw new Error(`stage change: HTTP ${res.status()} ${(await res.text()).slice(0, 200)}`);
    t.log(`stage ${current} → ${target.value} (${target.label})`);
    t.expectNoErrors();
    await t.shot('stage-changed', { tester: true, mark: select, label: `Stage set to ${target.label}`, expected: 'The lead moves to another stage' });
  });

  await t.step('the pipeline board shows the lead in the new stage', async () => {
    await t.menu('#nav-board');
    const card = page.locator(`#board section.column[data-stage="${target.value}"] button.card[data-lead-id="${lead.id}"]`);
    await card.waitFor({ state: 'visible' });
    t.expectNoErrors();
    await t.shot('board', { tester: true, mark: card, label: `${name} in ${target.label} on the board`, expected: 'The board shows the new stage' });
  });
}
