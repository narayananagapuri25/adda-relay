const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function open(t) {
  const p = await browser.newPage({
    viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, serviceWorkers: 'block',
    permissions: ['geolocation'], geolocation: { latitude: 17.48, longitude: 78.41 },
  });
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await p.close();
    assert.deepEqual(errors, []);
  });
  p.setDefaultTimeout(4000);
  await p.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ path: join(__dirname, '..', 'public', 'index.html') });
    if (path === '/api/config') return route.fulfill({ json: { help: '' } });
    if (path.startsWith('/audio/')) return route.fulfill({ body: '' });
    return route.abort();
  });
  await p.addInitScript(() => {
    localStorage.setItem('adda.lang', JSON.stringify('en'));
    localStorage.setItem('adda.profile', JSON.stringify({ name: 'Example', phone: '9000000001' }));
  });
  await p.goto('http://localhost/');
  const tap = name => p.getByRole('button', { name, exact: true }).tap();
  const heading = name => p.getByRole('heading', { name }).waitFor();
  return { p, tap, heading };
}

test('double tap does not pick a trade; Forward and Change go to the intended steps', async t => {
  const { p, tap, heading } = await open(t);
  const box = await p.getByRole('button', { name: 'Post work' }).boundingBox();
  for (let i = 0; i < 2; i++) await p.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await heading('Which job needs doing?');
  await tap('Painting');
  await tap('2');
  await p.locator('[data-action="pay800"]').tap();
  await heading('When is the work?');
  await p.goBack();
  await heading('One day’s pay per person?');
  await p.goForward();
  await heading('When is the work?');
  await p.getByRole('button', { name: /^Tomorrow/ }).tap();
  await tap('I am at the work place');
  await heading('Is this right?');
  await tap('Change');
  await heading('Which job needs doing?');
  await tap('Go back');
  await heading('Hello, Example');
});

test('Back from acceptance keeps the same job when a preceding card disappears', async t => {
  const { p, tap, heading } = await open(t);
  const jobs = ['paint', 'clean', 'move'].map((work, i) => ({
    id: `listing${i}`, work, people: 1, pay: 700 + i, km: i, when: 'today', lat: 17.48, lon: 78.41,
  }));
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs } }));
  await tap('Find work');
  await tap('All work');
  await tap('Show work near me');
  await heading('Work near you · 1/3');
  const refreshed = p.waitForResponse('**/api/jobs?*');
  const next = p.getByRole('button', { name: 'Next', exact: true });
  await next.scrollIntoViewIfNeeded();
  const box = await next.boundingBox();
  for (let i = 0; i < 2; i++) await p.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await refreshed;
  await p.waitForFunction(() => !refreshing);
  await heading('Work near you · 2/3');
  await tap('Accept work');
  await heading('Agreed with the employer?');
  jobs.shift();
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await p.waitForFunction(() => !refreshing);
  await p.goBack();
  await heading('Work near you · 1/2');
  assert.match(await p.locator('[data-action="hearJob"]').innerText(), /Cleaning/);
});

test('leaving a pending location request discards its result', async t => {
  const { p, tap, heading } = await open(t);
  const searches = [];
  p.on('request', req => { if (req.url().includes('/api/jobs?')) searches.push(req.url()); });
  await p.evaluate(() => {
    navigator.geolocation.getCurrentPosition = done => {
      window.resolveLocation = () => done({ coords: { latitude: 17.48, longitude: 78.41 } });
    };
  });
  await tap('Find work');
  await tap('All work');
  await tap('Show work near me');
  await tap('Start again');
  await heading('Hello, Example');
  await p.evaluate(() => window.resolveLocation());
  await tap('Post work');
  await heading('Which job needs doing?');
  assert.deepEqual(searches, []);
});
