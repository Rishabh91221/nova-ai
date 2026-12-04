// Browser test for message actions (edit, regenerate, branch) and the admin usage panel.
// Manual, like ui-smoke.mjs: it needs a running server with an administrator account,
// plus Playwright with Chromium.
//   NOVA_URL=http://127.0.0.1:3000 NOVA_USER=admin NOVA_PASSWORD='...' node tests/ui-actions.mjs
import { chromium } from 'playwright';
import http from 'node:http';

// A stand-in OpenAI-compatible server on loopback, so the providers page can be exercised end to end.
const fakeProvider = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: chatId }, { id: embedId }] }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => fakeProvider.listen(0, '127.0.0.1', r));
const providerUrl = `http://127.0.0.1:${fakeProvider.address().port}/v1`;
// Names unique to this run, so repeated runs against the same server do not collide.
const tag = Date.now().toString(36);
const chatId = `ui-chat-${tag}`;
const embedId = `ui-embed-${tag}`;
const providerName = `UI Stand-in ${tag}`;

const url = process.env.NOVA_URL ?? 'http://127.0.0.1:3000';
const user = process.env.NOVA_USER ?? 'admin';
const password = process.env.NOVA_PASSWORD;
if (!password) {
  console.error('Set NOVA_PASSWORD (and NOVA_USER if not "admin").');
  process.exit(2);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('dialog', (d) => d.accept()); // the app asks to confirm destructive resends

const log = (msg) => console.log('•', msg);
const check = (cond, msg) => { if (!cond) throw new Error(`FAILED: ${msg}`); log(`ok — ${msg}`); };
const bodies = (sel) => page.$$eval(sel, (els) => els.map((e) => e.querySelector('.body')?.textContent ?? ''));
// The app's Content-Security-Policy forbids the string predicates waitForFunction uses,
// so every wait below is selector-based.
const idle = () => page.waitForSelector('#send:not([disabled])', { timeout: 15000 });

await page.goto(url);
await page.fill('#login-username', user);
await page.fill('#login-password', password);
await page.locator('#login-form button[type=submit], #login-form button.primary').first().click();
await page.waitForSelector('#composer', { state: 'visible', timeout: 10000 });
await page.waitForSelector('#model option', { state: 'attached' });

async function send(text) {
  await page.fill('#input', text);
  await page.click('#send');
  await page.waitForSelector(`.msg.assistant .body:text-is("Echo: ${text}")`, { timeout: 15000 });
  await idle();
}

await send('first message');
await send('second message');
check((await bodies('.msg.user')).length === 2, 'two turns are shown');
const idsPresent = await page.$$eval('.msg.user', (els) => els.every((e) => !!e.dataset.id));
check(idsPresent, 'saved messages carry their server ids, so their actions are live');

// Edit the first message: the later turn is removed and the edited one is answered again.
await page.locator('.msg.user').first().locator('button', { hasText: 'Edit' }).click();
await page.fill('.edit-box', 'first, reworded');
await page.locator('.edit-bar button', { hasText: 'Save and resend' }).click();
await page.waitForSelector('.msg.assistant .body:text-is("Echo: first, reworded")', { timeout: 15000 });
await idle();
check(JSON.stringify(await bodies('.msg.user')) === JSON.stringify(['first, reworded']),
  'edit replaces the message and removes the later turn');

// Regenerate the reply to that message.
await page.locator('.msg.assistant').first().locator('button', { hasText: 'Regenerate' }).click();
await page.waitForSelector('.msg.assistant .body:text-is("Echo: first, reworded")', { timeout: 15000 });
await idle();
check((await bodies('.msg.assistant')).length === 1, 'regenerate leaves a single fresh reply');

// Branch from the first reply: the copy stops there, and the original keeps its later turn.
await send('a third message');
await page.locator('.msg.assistant').first().locator('button', { hasText: 'Branch' }).click();
await page.waitForSelector('#conversation-list >> text=Branch of', { timeout: 10000 });
await page.waitForTimeout(400);
check(JSON.stringify(await bodies('.msg.user')) === JSON.stringify(['first, reworded']),
  'branch opens a copy that stops at the chosen reply');

await send('branch follow-up');
check((await bodies('.msg.user')).length === 2, 'the branch accepts new messages');


// Compare models: echo answers; the unreachable Ollama model reports its own error card.
await page.waitForSelector('#compare-b option[value="llama-a"]', { state: 'attached', timeout: 10000 });
await page.click('#compare-panel > summary');
await page.fill('#compare-prompt', 'compare this');
await page.selectOption('#compare-a', 'echo-1');
await page.selectOption('#compare-b', 'llama-a');
await page.locator('#compare-form button').click();
await page.waitForSelector('#compare-results .msg:nth-child(2)', { timeout: 15000 });
const cards = await page.$$eval('#compare-results .msg', (els) => els.map((e) => ({ cls: e.className, text: e.querySelector('.body')?.textContent ?? '', meta: e.querySelector('.sources')?.textContent ?? '' })));
check(cards.length === 2, 'comparison shows one card per model');
check(cards.some((c) => c.text === 'Echo: compare this' && /no price set/.test(c.meta)), 'the echo reply is shown with its (unpriced) cost');
check(cards.some((c) => /error/.test(c.cls) && /^Failed:/.test(c.text)), 'the failing model shows its own error without hiding the other');
// The usage panel loads with the admin panel, so reload to see the calls made above.
await page.reload();
await page.waitForSelector('#model option', { state: 'attached' });
await page.waitForSelector('#usage-list li', { state: 'attached', timeout: 10000 });
const usage = await page.textContent('#usage-list');
check(/avg \d+ ms/.test(usage), 'admin usage panel lists model calls and latency');
check(/cost/.test(usage), 'the usage panel shows cost per model');

// Model providers page: list the provider's models, add the chat model, then test it.
await page.click('#admin-panel > summary');
await page.click('#open-providers');
await page.waitForSelector('#providers-page:not([hidden])', { timeout: 5000 });
await page.fill('#provider-name', providerName);
await page.fill('#provider-url', providerUrl);
await page.click('#provider-form button[type=submit]');
await page.waitForSelector('#discover-list li', { timeout: 10000 });
const listed = await page.$$eval('#discover-list li', (els) => els.map((e) => e.textContent));
check(listed.some((t) => t.includes(chatId)) && listed.some((t) => t.includes(embedId)),
  'the provider’s models are listed');
const embedChecked = await page.$eval('#discover-list li:nth-child(2) input', (b) => b.checked);
check(embedChecked === false, 'embedding models are listed but not pre-selected');
await page.click('#add-provider');
await page.waitForSelector('#provider-list .provider-card', { timeout: 10000 });
const card = page.locator('.provider-card', { hasText: providerName });
await card.waitFor({ timeout: 10000 });
check(true, 'the provider appears in the saved list');
await card.locator('button', { hasText: 'Test' }).first().click();
await card.locator('.test-result', { hasText: 'answered' }).waitFor({ timeout: 15000 });
check((await card.textContent()).includes('answered "OK"'), 'testing the model returns its reply');
await page.click('#back-to-chat');
await page.waitForSelector('#chat-page:not([hidden])', { timeout: 5000 });
check((await page.$$eval('#model option', (els) => els.map((o) => o.textContent))).some((t) => t.includes(chatId)),
  'the new model is offered in the chat model list');

// Clean up: remove the stand-in provider so the server is left as it was.
await page.click('#open-providers');
await page.waitForSelector('#providers-page:not([hidden])', { timeout: 5000 });
const leftover = page.locator('.provider-card', { hasText: providerName });
await leftover.locator('button', { hasText: 'Remove provider' }).click();
await leftover.waitFor({ state: 'detached', timeout: 10000 });
await page.click('#back-to-chat');
await page.waitForSelector('#chat-page:not([hidden])', { timeout: 5000 });

await browser.close();
fakeProvider.close();
if (errors.length) {
  console.log('page or console errors:', errors);
  process.exitCode = 1;
} else {
  log('no page or console errors');
}
