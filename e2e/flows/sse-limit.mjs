// sse-limit (card 7): a session holds exactly 8 event streams, counting the one the app tab itself keeps open (so 7 more
// are accepted); the next gets 429; closing one frees a slot.
export default async function flow(t) {
  const { page } = t;
  await page.locator('#sidebar').waitFor({ state: 'visible' });
  await t.step('8 streams per session (app tab included), the next is refused with 429, a freed slot is reusable', async () => {
    // Browsers cap connections per host, so the streams are opened from Node with the signed-in cookies.
    const base = new URL(page.url()).origin;
    const cookie = (await page.context().cookies(base)).map((c) => `${c.name}=${c.value}`).join('; ');
    const open = [];
    const connect = async () => {
      const controller = new AbortController();
      const res = await fetch(base + '/api/events', { headers: { Accept: 'text/event-stream', Cookie: cookie, Origin: base }, signal: controller.signal });
      if (res.status !== 200) { controller.abort(); await res.body?.cancel().catch(() => {}); }
      return { controller, status: res.status };
    };
    let result;
    try {
      const first8 = [];
      for (let i = 0; i < 7; i++) { const c = await connect(); first8.push(c.status); if (c.status === 200) open.push(c); }
      const ninth = await connect();
      open.shift()?.controller.abort();
      await new Promise((r) => setTimeout(r, 500));
      const again = await connect();
      if (again.status === 200) open.push(again);
      result = { first8, ninth: ninth.status, afterClose: again.status };
    } finally { open.forEach((c) => c.controller.abort()); }
    t.log(JSON.stringify(result));
    if (!result.first8.every((s) => s === 200)) throw new Error(`expected 7 x 200 (plus the app tab's own stream = 8), got ${result.first8}`);
    if (result.ninth !== 429) throw new Error(`8th extra stream: expected 429, got ${result.ninth}`);
    if (result.afterClose !== 200) throw new Error(`slot not freed: ${result.afterClose}`);
  });
}
