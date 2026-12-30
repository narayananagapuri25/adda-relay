const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function open(t, { url = 'http://localhost/', setup } = {}) {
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
  await setup?.(p);
  await p.goto(url);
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
  await heading('How many days of work?');
  await tap('Done');
  await p.locator('[data-action="locate"]').tap();
  await heading('Move the map so the pin is on the work place');
  await tap('Use this place');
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
  await p.locator('[data-action="locate"]').tap();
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
  await p.locator('[data-action="locate"]').tap();
  await tap('Start again');
  await heading('Hello, Example');
  await p.evaluate(() => window.resolveLocation());
  await tap('Post work');
  await heading('Which job needs doing?');
  assert.deepEqual(searches, []);
});

test('a worker searches an area, sees their own post marked, looks farther and changes place', async t => {
  const { p, tap, heading } = await open(t);
  await p.evaluate(() => localStorage.setItem('adda.mine', JSON.stringify([{ id: 'own1', token: 'secret', day: '2999-01-01' }])));
  const searches = [];
  await p.route('**/api/place?*', route => {
    const q = new URL(route.request().url()).searchParams.get('q');
    route.fulfill({ json: { places: q ? [{ name: 'Dilsukhnagar', area: 'Hyderabad, Telangana', lat: 17.369, lon: 78.526 }] : [] } });
  });
  await p.route('**/api/jobs?*', route => {
    const url = new URL(route.request().url());
    searches.push(url.search);
    const job = (id, work) => ({ id, work, people: 1, pay: 800, km: 14, when: 'today', lat: 17.42, lon: 78.58 });
    route.fulfill({ json: { jobs: url.searchParams.get('km') === '50' ? [job('own1', 'paint'), job('other', 'move')] : [] } });
  });
  await tap('Find work');
  await tap('All work');
  await heading('Where do you want work?');
  await p.waitForTimeout(400);
  await p.locator('#placeQuery').fill('Dilsukh');
  await p.keyboard.press('Enter');
  await p.getByRole('button', { name: /^Dilsukhnagar/ }).tap();
  await heading('Move the map so the pin is on your area');
  await p.locator('#placeName', { hasText: 'Dilsukhnagar' }).waitFor();
  assert.equal(await p.locator('.tiles img').first().evaluate(i => i.referrerPolicy), 'strict-origin-when-cross-origin');
  await p.waitForTimeout(700);
  await tap('Use this place');
  await heading('No work nearby now');
  assert.match(await p.locator('.end').innerText(), /Dilsukhnagar · 25 km around/);
  await tap('Look farther · 50 km');
  await heading('Work near you · 1/2');
  assert.deepEqual(searches, ['?lat=17.369&lon=78.526&work=&km=25', '?lat=17.369&lon=78.526&work=&km=50']);
  await p.locator('.yours', { hasText: 'This is your post' }).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Accept work' }).count(), 0);
  assert.equal(await p.getByRole('button', { name: 'My posted work' }).count(), 1);
  await tap('Next');
  await heading('Work near you · 2/2');
  await p.getByRole('button', { name: 'Accept work' }).waitFor();
  await p.getByRole('button', { name: /Change place$/ }).tap();
  await heading('Where do you want work?');
  await p.getByRole('button', { name: /^Dilsukhnagar/ }).waitFor();
  assert.match(await p.locator('.recent').innerText(), /Dilsukhnagar/);
});

test('a worker can find gardening in all three languages and share the matching job', async t => {
  const { p, tap, heading } = await open(t);
  const job = { id: 'garden1', work: 'garden', people: 1, pay: 700, days: 1, when: 'today', km: 1, lat: 17.48, lon: 78.41 };
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs: [job] } }));
  await p.evaluate(() => { window.open = url => { window.shared = url; }; });
  await tap('Find work');
  for (const [language, name] of [['తెలుగు', 'తోట పని'], ['हिन्दी', 'बागवानी'], ['English', 'Gardening']]) {
    await tap(language);
    await p.getByRole('button', { name, exact: true }).waitFor();
  }
  await tap('Gardening');
  const search = p.waitForRequest('**/api/jobs?*');
  await p.locator('[data-action="locate"]').tap();
  await heading('Work near you · 1/1');
  assert.equal(new URL((await search).url()).searchParams.get('work'), 'garden');
  assert.match(await p.locator('[data-action="hearJob"]').innerText(), /Gardening/);
  await tap('WhatsApp');
  const message = new URL(await p.evaluate(() => window.shared)).searchParams.get('text');
  assert.match(message, /^Work available: Gardening · 1 person · ₹700 a day/);
  assert.ok(message.endsWith('\nhttp://localhost/?job=garden1'));
});

test('an employer moves the map pin and posts gardening at the chosen place', async t => {
  const { p, tap, heading } = await open(t);
  await p.evaluate(() => localStorage.setItem('adda.recent', JSON.stringify([{ name: 'Ameerpet', area: 'Hyderabad', lat: 17.4375, lon: 78.4482 }])));
  await p.route('**/api/place?*', route => route.fulfill({ json: { places: [{ name: 'Begumpet', area: 'Hyderabad', lat: 17.44, lon: 78.46 }] } }));
  let posted;
  await p.route('**/api/jobs', route => {
    posted = route.request().postDataJSON();
    route.fulfill({ status: 201, json: { id: posted.id, token: posted.token } });
  });
  await tap('Post work');
  await tap('Gardening');
  await tap('2');
  await p.locator('[data-action="pay800"]').tap();
  await p.getByRole('button', { name: /^Today/ }).tap();
  await heading('How many days of work?');
  await tap('Done');
  await heading('Where is the work?');
  await tap('Choose on the map');
  await heading('Move the map so the pin is on the work place');
  const box = await p.locator('#mapView').boundingBox();
  await p.mouse.move(box.x + 200, box.y + 120);
  await p.mouse.down();
  await p.mouse.move(box.x + 100, box.y + 120, { steps: 5 });
  await p.mouse.up();
  await p.locator('#placeName', { hasText: 'Begumpet' }).waitFor();
  await tap('Use this place');
  await heading('Is this right?');
  assert.match(await p.locator('[data-action="hearPlace"]').innerText(), /Begumpet/);
  await p.waitForTimeout(700);
  await tap('Send');
  await heading('Your work is live');
  assert.equal(posted.work, 'garden');
  assert.equal(posted.lat, 17.4375);
  assert.ok(Math.abs(posted.lon - (78.4482 + 100 * 360 / (256 * 2 ** 14))) < 1e-4, String(posted.lon));
  await p.goBack();
  await heading('Hello, Example');
});
test('an employer posts several days of work, changes the days on the review and shares it', async t => {
  const { p, tap, heading } = await open(t);
  let posted;
  await p.route('**/api/jobs', route => {
    posted = route.request().postDataJSON();
    route.fulfill({ status: 201, json: { id: posted.id, token: posted.token } });
  });
  await p.evaluate(() => { window.open = url => { window.shared = url; }; });
  await tap('Post work');
  await tap('Painting');
  await tap('2');
  await p.locator('[data-action="pay800"]').tap();
  await p.getByRole('button', { name: /^Tomorrow/ }).tap();
  await heading('How many days of work?');
  assert.equal(await p.locator('#dayCount').inputValue(), '1');
  await p.locator('#dayCount').fill('35');
  await p.locator('#error', { hasText: 'Choose 1 to 30 days.' }).waitFor();
  await p.locator('#dayCount').fill('3');
  assert.match(await p.locator('#daySpan').innerText(), /^Tomorrow · .+ – .+ · 3 days$/);
  assert.equal(await p.locator('#dayTotal').innerText(), '₹800 × 2 people × 3 days = ₹4,800');
  await tap('Done');
  await p.locator('[data-action="locate"]').tap();
  await tap('Use this place');
  await heading('Is this right?');
  assert.match(await p.locator('[data-action="hearJob"]').innerText(), /3 days/);
  await tap('Days');
  await heading('How many days of work?');
  assert.equal(await p.locator('#dayCount').inputValue(), '3');
  await tap('One day more');
  await tap('Done');
  await heading('Is this right?');
  assert.match(await p.locator('[data-action="hearJob"]').innerText(), /4 days/);
  assert.match(await p.locator('[data-action="hearPay"]').innerText(), /total ₹6,400/);
  await p.waitForTimeout(700);
  await tap('Send');
  await heading('Your work is live');
  assert.equal(posted.days, 4);
  await tap('WhatsApp');
  const message = decodeURIComponent((await p.evaluate(() => window.shared)).replace('https://wa.me/?text=', ''));
  assert.match(message, /^Work available: Painting · 2 people · ₹800 a day · 4 days · Tomorrow /);
  assert.ok(message.endsWith(`\nhttp://localhost/?job=${posted.id}`), message);
});

test('a mestri accepts places for a group and chooses again when fewer are left', async t => {
  const { p, tap, heading } = await open(t);
  const job = { id: 'group1', work: 'build', people: 3, pay: 900, km: 2, when: 'today', days: 2, lat: 17.48, lon: 78.41 };
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs: [job] } }));
  const today = await p.evaluate(() => indiaDay());
  const asked = [];
  await p.route('**/api/jobs/group1/accept', route => {
    const { places } = route.request().postDataJSON();
    asked.push(places);
    if (asked.length === 1) return route.fulfill({ status: 409, json: { error: 'fewer', left: 2 } });
    route.fulfill({ json: { ok: true, day: today, days: 2, places } });
  });
  await tap('Find work');
  await tap('All work');
  await p.locator('[data-action="locate"]').tap();
  await heading('Work near you · 1/1');
  await tap('Accept work');
  await heading('Agreed with the employer?');
  assert.equal(await p.locator('#groupCount').innerText(), '1');
  for (let i = 0; i < 3; i++) await tap('One more');
  assert.equal(await p.locator('#groupCount').innerText(), '3');
  await p.waitForTimeout(700);
  await tap('Share & accept');
  await p.locator('#error', { hasText: 'Fewer places are left now' }).waitFor();
  assert.equal(await p.locator('#groupCount').innerText(), '2');
  await p.waitForTimeout(700);
  await tap('Share & accept');
  await heading('Your work is confirmed');
  assert.deepEqual(asked, [3, 2]);
  assert.match(await p.locator('[data-action="hearReceipt"]').innerText(), /Today · .+ – .+ · 2 days · 2 people/);
  const saved = await p.evaluate(() => JSON.parse(localStorage.getItem('adda.places')));
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].start, saved[0].days, saved[0].places], [today, 2, 2]);
});

test('a WhatsApp link opens the shared job on its own, and a filled job says so', async t => {
  const job = { id: 'link123', work: 'mason', people: 2, pay: 1000, days: 1, when: 'tomorrow', lat: 17.44, lon: 78.46 };
  const { p, heading } = await open(t, {
    url: 'http://localhost/?job=link123',
    setup: page => page.route('**/api/jobs/link123', route => route.fulfill({ json: { job } })),
  });
  await heading('Work shared with you · 1/1');
  assert.equal(await p.evaluate(() => location.search), '');
  assert.match(await p.locator('[data-action="hearJob"]').innerText(), /Mason[\s\S]*2 places left · Tomorrow/);
  assert.match(await p.locator('[data-action="hearPlace"]').innerText(), /Tap Map to see the place/);
  assert.equal(await p.getByRole('button', { name: /Change place$/ }).count(), 0);
  await p.getByRole('button', { name: 'Accept work' }).waitFor();

  const filled = await open(t, {
    url: 'http://localhost/?job=full456',
    setup: page => page.route('**/api/jobs/full456', route => route.fulfill({ status: 410, json: { error: 'gone' } })),
  });
  await filled.heading('This work is already filled');
});

test('the start page shares the app and prints a poster with the site QR code', async t => {
  const { p, tap, heading } = await open(t);
  await p.evaluate(() => {
    window.open = url => { window.shared = url; };
    window.print = () => { window.printed = true; };
  });
  await tap('WhatsApp');
  assert.match(decodeURIComponent(await p.evaluate(() => window.shared)), /Daily work near you\. Free for all\.\nhttp:\/\/localhost\/$/);
  await tap('Poster');
  await heading('Adda poster');
  assert.equal(await p.locator('#poster svg.qr').getAttribute('aria-label'), 'QR code: http://localhost/');
  await p.locator('#addaName').fill('Ameerpet adda');
  assert.equal(await p.locator('#posterAdda').innerText(), 'Ameerpet adda');
  await p.waitForTimeout(400);
  await tap('Print');
  assert.equal(await p.evaluate(() => window.printed), true);
  await p.locator('[data-action="return"]').tap();
  await heading('Hello, Example');
});
