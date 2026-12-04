// Manual UI smoke test. Requires a running server and Playwright with Chromium.
//   NOVA_URL=http://127.0.0.1:3999 node tests/ui-smoke.mjs
import { chromium } from 'playwright';

const url = process.env.NOVA_URL ?? 'http://127.0.0.1:3999';
const shot = process.env.NOVA_SHOT ?? '/tmp/nova-ui.png';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(url);
await page.waitForSelector('#model option', { state: 'attached' });
await page.fill('#input', 'hello from the browser');
await page.click('#send');
await page.waitForSelector('.msg.assistant .body:has-text("Echo")', { timeout: 10000 });
await page.waitForFunction(() => !document.querySelector('#send').disabled, null, { timeout: 10000 });
const reply = await page.textContent('.msg.assistant .body');
await page.screenshot({ path: shot, fullPage: false });
await browser.close();

console.log(JSON.stringify({ reply, consoleErrors: errors }, null, 2));
if (errors.length) process.exitCode = 1;
