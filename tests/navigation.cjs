const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function open(t, { url = 'http://localhost/', setup, initial = 'legacy' } = {}) {
  const context = await browser.newContext({
    viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, serviceWorkers: 'block',
    permissions: ['geolocation'], geolocation: { latitude: 17.48, longitude: 78.41 },
  });
  const p = await context.newPage();
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await context.close();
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
  await p.addInitScript(initial => {
    if (!localStorage.getItem('adda.lang')) localStorage.setItem('adda.lang', JSON.stringify('en'));
    if (initial === 'empty' || localStorage.getItem('adda.profile') !== null) return;
    const user = { name: 'Example', phone: '9000000001' };
    if (initial === 'registered') {
      localStorage.setItem('adda.account.' + user.phone, JSON.stringify({ ...user, key: crypto.randomUUID(), registered: true }));
      localStorage.setItem('adda.profile', JSON.stringify(user.phone));
    } else localStorage.setItem('adda.profile', JSON.stringify(user));
  }, initial);
  await setup?.(p);
  await p.goto(url);
  const tap = name => p.getByRole('button', { name, exact: true }).tap();
  const heading = name => p.getByRole('heading', { name }).waitFor();
  return { p, tap, heading };
}

test('a work alert opens the app, never the admin window, and admin reads bypass the offline cache', async () => {
  const location = new URL('https://adda.test/');
  const events = {}, calls = [];
  const client = path => ({
    url: location.origin + path, focus: async () => calls.push(path), postMessage: data => calls.push(data.job),
  });
  const windows = [client('/admin'), client('/')];
  const self = {
    addEventListener: (key, listener) => { events[key] = listener; },
    clients: { matchAll: async () => windows, openWindow: async url => calls.push(url) },
  };
  runInNewContext(await readFile(join(__dirname, '..', 'public', 'sw.js'), 'utf8'), { location, self, URL });
  for (const path of ['/admin', '/admin/']) {
    events.fetch({ request: new Request(location.origin + path), respondWith: () => assert.fail('admin page cached') });
  }
  const data = { job: 'work123', url: '/?job=work123' };
  const click = () => new Promise((resolve, reject) => events.notificationclick({
    notification: { data, close() {} }, waitUntil: task => task.then(resolve, reject),
  }));
  await click();
  assert.deepEqual(calls, ['/', data.job]);
  windows.pop();
  await click();
  assert.equal(calls.at(-1), data.url);
});

test('the admin page clears a private snapshot on sign-out, timeout, leaving or going offline', async t => {
  const { handleAdmin } = await import('../src/admin.js');
  const env = { ADDA_ADMIN_EMAIL: 'admin@example.test', ADDA_ADMIN_PASSCODE: crypto.randomUUID() };
  const url = 'http://localhost/admin';
  const form = await handleAdmin(new Request(url), env, timingSafeEqual);
  const html = await form.text();
  const phone = '8000000022';
  const { p } = await open(t, { url, setup: async page => {
    await page.clock.install();
    await page.route(url, route => route.request().method() === 'GET'
      ? route.fulfill({ headers: Object.fromEntries(form.headers), body: html })
      : route.fulfill({ json: {
        validForMs: 600000, users: [['Example Team', 'Both', 1, 2, 1, phone]],
      } }));
  } });
  const saved = await p.evaluate(() => JSON.stringify(localStorage));
  const login = async () => {
    await p.fill('#email', env.ADDA_ADMIN_EMAIL);
    await p.fill('#passcode', env.ADDA_ADMIN_PASSCODE);
    await p.click('#submit');
    await p.getByText(phone).waitFor();
    assert.deepEqual(await p.locator('thead th').allTextContents(),
      ['Name', 'Role', 'Jobs posted', 'Jobs accepted', 'Jobs completed', 'Mobile number']);
    assert.equal(await p.locator('tbody td').count(), 6);
    assert.equal(await p.inputValue('#passcode'), '');
    assert.equal(await p.evaluate(() => JSON.stringify(localStorage)), saved);
    assert.equal(await p.evaluate(() => sessionStorage.length), 0);
  };
  const locked = async () => {
    await p.locator('#login').waitFor();
    assert.ok(!(await p.content()).includes(phone));
  };
  await locked();
  await login();
  await p.click('#out');
  await locked();
  await login();
  await p.clock.fastForward(600001);
  await locked();
  await login();
  await p.evaluate(() => dispatchEvent(new Event('pagehide')));
  await locked();
  await login();
  await p.evaluate(() => dispatchEvent(new Event('offline')));
  await locked();
});

test('reconnecting after an offline start restores help and alerts without a reload', async t => {
  let requests = 0;
  const { p, tap, heading } = await open(t, {
    setup: page => page.route('**/api/config', route => ++requests === 1 ? route.abort('internetdisconnected')
      : route.fulfill({ json: { help: '8000000044', push: 'example' } })),
  });
  await tap('I need help');
  await heading('Help');
  assert.equal(await p.locator('[data-action=helpcall]').count(), 0);
  await p.evaluate(() => dispatchEvent(new Event('online')));
  await p.locator('[data-action=helpcall]').waitFor();
  assert.equal(await p.evaluate(() => !!pushKey), true);
  await p.locator('#back').tap();
  await heading('Hello, Example');
});

test('mobile login validates a new profile, reuses the pending key and keeps the login number fixed', async t => {
  const { p, tap, heading } = await open(t, { initial: 'empty' });
  const saves = [];
  await p.route('**/api/profile', route => {
    const data = route.request().postDataJSON();
    if (!data.name) return route.fulfill({ json: { role: 'Both', posted: 2, accepted: 3, completed: 1 } });
    saves.push(data);
    if (saves.length === 1) return route.abort('internetdisconnected');
    return route.fulfill({ json: { ok: true } });
  });
  await heading('Log in');
  await p.fill('#mobileNumber', '123');
  await tap('Continue');
  await p.locator('#error', { hasText: '10-digit' }).waitFor();
  await p.fill('#mobileNumber', '+91 90000 00021');
  await p.press('#mobileNumber', 'Enter');
  await heading('Create profile');
  assert.match(await p.innerText('#sharing'), /app admin/);
  await p.fill('#fullName', '123');
  await p.press('#fullName', 'Enter');
  await p.locator('#error', { hasText: 'letters' }).waitFor();
  assert.deepEqual(saves, []);
  await p.fill('#fullName', '  Test   Person  ');
  await tap('Save profile');
  await p.locator('#error', { hasText: 'No internet' }).waitFor();
  await tap('Save profile');
  await heading('Hello, Test Person');
  assert.deepEqual(saves[1], { name: 'Test Person', phone: '9000000021', key: saves[0].key, consent: true });
  await p.reload();
  await heading('Hello, Test Person');
  await p.locator('[data-action=editProfile]').tap();
  await p.getByText('Both', { exact: true }).waitFor();
  assert.deepEqual(await p.locator('#stats dd').allTextContents(), ['2', '3', '1']);
  assert.equal(await p.locator('#mobileNumber').count(), 0);
  await p.fill('#fullName', 'Edited Name');
  await tap('Save profile');
  await heading('Hello, Edited Name');
  assert.deepEqual(saves[2], { ...saves[1], name: 'Edited Name' });
  await p.locator('[data-action=editProfile]').tap();
  await p.waitForTimeout(400);
  await tap('Log out');
  await heading('Log in');
  await p.reload();
  assert.equal(await p.inputValue('#mobileNumber'), '');
  await p.fill('#mobileNumber', '9000000022');
  await tap('Continue');
  await heading('Create profile');
  await p.goBack();
  await p.fill('#mobileNumber', '9000000021');
  await p.goForward();
  await heading('Log in');
  await tap('Continue');
  await heading('Hello, Edited Name');
  assert.equal(saves.length, 3, 'returning needs no registration or number lookup');
});

test('legacy work stays local until Save and is isolated from a second profile, including behind Back', async t => {
  const saves = [];
  const { p, tap, heading } = await open(t, { setup: async page => {
    await page.route('**/api/profile', route => {
      const data = route.request().postDataJSON();
      if (data.name) saves.push(data);
      return route.fulfill({ json: data.name ? { ok: true } : { role: 'New', posted: 0, accepted: 0, completed: 0 } });
    });
    await page.route('**/api/jobs/worker1/receipt', route => route.abort());
    await page.addInitScript(() => {
      if (localStorage.getItem('seeded')) return;
      localStorage.setItem('seeded', 'true');
      localStorage.setItem('adda.mine', JSON.stringify([{ id: 'owner01', token: 'owner-key', day: '2999-01-01' }]));
      localStorage.setItem('adda.places', JSON.stringify([{ id: 'worker1', key: 'worker-key', day: '2999-01-01', work: 'farm', pay: 500 }]));
      localStorage.setItem('adda.recent', JSON.stringify([{ name: 'Test Village', lat: 17.4, lon: 78.4 }]));
    });
  } });
  await p.locator('[data-action=editProfile]').tap();
  assert.equal(await p.inputValue('#fullName'), 'Example');
  assert.deepEqual(saves, []);
  await tap('Save profile');
  await heading('Hello, Example');
  await p.locator('[data-action=editProfile]').tap();
  await p.waitForTimeout(400);
  await tap('Log out');
  await heading('Log in');
  await p.goBack();
  await heading('Log in');
  assert.doesNotMatch(await p.locator('main').innerText(), /Example|Test Village|0001/);
  await p.fill('#mobileNumber', '9000000002');
  await tap('Continue');
  await heading('Create profile');
  assert.equal(await p.inputValue('#fullName'), '');
  await p.fill('#fullName', 'Second');
  await tap('Save profile');
  await heading('Hello, Second');
  assert.notEqual(saves[0].key, saves[1].key);
  assert.equal(await p.locator('[data-action=mine],[data-action=myWork]').count(), 0);
  assert.deepEqual(await p.evaluate(() => [savedPosts(), acceptedWork(), recentPlaces()]), [[], [], []]);
  await p.locator('[data-action=editProfile]').tap();
  await p.waitForTimeout(400);
  await tap('Log out');
  await heading('Log in');
  await p.fill('#mobileNumber', '9000000001');
  await tap('Continue');
  await heading('Hello, Example');
  await p.locator('[data-action=mine]').waitFor();
  await p.locator('[data-action=myWork]').waitFor();
  assert.deepEqual(await p.evaluate(() => [savedPosts()[0].token, acceptedWork()[0].key, recentPlaces()[0].name]),
    ['owner-key', 'worker-key', 'Test Village']);
});

test('signing out in another tab clears even a pending employer view', async t => {
  const { p, tap, heading } = await open(t, { initial: 'registered' });
  await p.evaluate(() => store.set('mine', [{ id: 'owner02', token: 'owner', day: '2999-01-01' }]));
  await p.reload();
  const other = await p.context().newPage();
  other.setDefaultTimeout(4000);
  await other.route('**/*', route => new URL(route.request().url()).pathname === '/'
    ? route.fulfill({ path: join(__dirname, '..', 'public', 'index.html') }) : route.abort());
  await other.goto('http://localhost/');
  await other.locator('[data-action=editProfile]').tap();
  const pending = Promise.withResolvers();
  await p.route('**/api/mine', pending.resolve);
  await tap('My posted work');
  const request = await pending.promise;
  await other.waitForTimeout(400);
  await other.locator('[data-action=logout]').tap();
  await heading('Log in');
  await request.fulfill({ json: { jobs: [{ id: 'owner02', work: 'farm', contacts: [{ name: 'Private', phone: '9000000002' }] }] } });
  await p.reload();
  await heading('Log in');
  assert.doesNotMatch(await p.locator('main').innerText(), /Example|Private|9000000002/);
});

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

test('refresh keeps an open job outside the first page and warns if the chosen team no longer fits', async t => {
  const { p, tap, heading } = await open(t);
  const job = { id: 'current1', work: 'paint', people: 3, pay: 800, km: 12, lat: 17.48, lon: 78.41, when: 'today' };
  let list = [job];
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs: list } }));
  await p.route('**/api/jobs/current1', route => route.fulfill({ json: { job } }));
  await tap('Find work');
  await tap('All work');
  await p.locator('[data-action="locate"]').tap();
  await heading('Work near you');
  await tap('Accept work');
  await tap('One more');
  await tap('One more');
  list = Array.from({ length: 30 }, (_, i) => ({ ...job, work: 'clean', id: `closer${i}`, km: 1 }));
  job.people = 2;
  await p.evaluate(() => refreshJobs());
  await heading('Agreed with the employer?');
  assert.match(await p.locator('.summary').innerText(), /Painting/);
  assert.equal(await p.locator('#groupCount').innerText(), '2');
  await p.locator('#error', { hasText: 'Fewer places are left now' }).waitFor();
  await p.goBack();
  await heading('Work near you');
  assert.match(await p.locator('[data-action="hearPlace"]').innerText(), /12 km/);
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
  assert.equal(await p.locator('[data-action="shareJob"]').evaluate(b => b.scrollWidth <= b.clientWidth + 1), true);
  await p.getByRole('button', { name: /Change place$/ }).tap();
  await heading('Where do you want work?');
  await p.getByRole('button', { name: /^Dilsukhnagar/ }).waitFor();
  assert.match(await p.locator('.recent').innerText(), /Dilsukhnagar/);
});

test('small phones show the complete place search hint in each language', async t => {
  const { p, tap } = await open(t);
  await p.setViewportSize({ width: 320, height: 568 });
  await tap('Find work');
  await tap('All work');
  for (const language of ['తెలుగు', 'हिन्दी', 'English']) {
    await tap(language);
    const fits = await p.locator('#placeQuery').evaluate(input => {
      const style = getComputedStyle(input);
      const text = document.createElement('canvas').getContext('2d');
      text.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      // Reserve one em for the native search clear button.
      const space = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.fontSize);
      return input.placeholder.length > 0 && text.measureText(input.placeholder).width <= space;
    });
    assert.ok(fits, `${language} search hint is clipped`);
  }
});

test('small phones show the safety notice, Call and Accept work without scrolling', async t => {
  const { p, tap, heading } = await open(t);
  await p.setViewportSize({ width: 320, height: 568 });
  const job = { id: 'garden1', work: 'garden', people: 2, pay: 800, days: 2, when: 'today', km: 1.5, lat: 17.48, lon: 78.41 };
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs: [job] } }));
  await p.evaluate(() => store.set('recent', [{ name: 'Dilsukhnagar', lat: 17.369, lon: 78.526 }]));
  await tap('Find work');
  await tap('All work');
  await tap('Dilsukhnagar');
  await heading('Work near you');
  for (const language of ['తెలుగు', 'हिन्दी', 'English']) {
    await tap(language);
    for (const action of ['hearSafe', 'call', 'accept']) {
      const box = await p.locator(`[data-action="${action}"]`).boundingBox();
      assert.ok(box && box.height >= 44 && box.y >= 0 && box.y + box.height <= p.viewportSize().height,
        `${language} ${action} should be visible and easy to tap`);
    }
  }
  await tap('Accept work');
  await heading('Agreed with the employer?');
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
  assert.ok(!Object.hasOwn(posted, 'profileKey'));
  assert.equal(posted.lat, 17.4375);
  assert.ok(Math.abs(posted.lon - (78.4482 + 100 * 360 / (256 * 2 ** 14))) < 1e-4, String(posted.lon));
  await p.goBack();
  await heading('Hello, Example');
  await p.goForward();
  await heading('Your work is live');
  const deletions = [];
  await p.route(`**/api/jobs/${posted.id}/delete`, route => {
    deletions.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await p.waitForTimeout(400);
  await tap('Delete post');
  await heading('Delete this post?');
  await p.waitForTimeout(700);
  await tap('Yes, delete post');
  await heading('Post deleted');
  assert.deepEqual(deletions, [{ token: posted.token }]);
  assert.deepEqual(await p.evaluate(() => JSON.parse(localStorage.getItem('adda.mine'))), []);
  await p.goBack();
  await heading('Hello, Example');
  assert.equal(await p.locator('[data-action="mine"]').count(), 0);
});
test('an employer posts several days of work, changes the days on the review and shares it', async t => {
  const { p, tap, heading } = await open(t, { initial: 'registered' });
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
  assert.match(await p.locator('[data-action="hearPhone"]').innerText(), /app admin/);
  assert.ok(await p.evaluate(() => prompts().some(([key]) => key === 'consentAdmin')));
  await p.waitForTimeout(700);
  await tap('Send');
  await heading('Your work is live');
  assert.equal(posted.days, 4);
  assert.equal(posted.profileKey, await p.evaluate(() => profile.key));
  await tap('WhatsApp');
  const message = decodeURIComponent((await p.evaluate(() => window.shared)).replace('https://wa.me/?text=', ''));
  assert.match(message, /^Work available: Painting · 2 people · ₹800 a day · 4 days · Tomorrow /);
  assert.ok(message.endsWith(`\nhttp://localhost/?job=${posted.id}`), message);
});

test('a mestri accepts places for a group and chooses again when fewer are left', async t => {
  let config;
  const { p, tap, heading } = await open(t, {
    setup: page => page.route('**/api/config', route => { config = route; }),
  });
  const job = { id: 'group1', work: 'build', people: 3, pay: 900, km: 2, when: 'today', days: 2, lat: 17.48, lon: 78.41 };
  await p.route('**/api/jobs?*', route => route.fulfill({ json: { jobs: [job] } }));
  const today = await p.evaluate(() => indiaDay());
  const asked = [];
  await p.route('**/api/jobs/group1/accept', route => {
    const { places, profileKey } = route.request().postDataJSON();
    asked.push([places, profileKey]);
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
  await config.fulfill({ json: { push: 'loaded', adminContacts: true } });
  await p.waitForFunction(() => pushKey === 'loaded');
  assert.match(await p.locator('.identity').innerText(), /only to this employer/);
  assert.equal(await p.evaluate(() => prompts()[0][0]), 'share');
  await p.waitForTimeout(700);
  await tap('Share & accept');
  await p.locator('#error', { hasText: 'Fewer places are left now' }).waitFor();
  assert.equal(await p.locator('#groupCount').innerText(), '2');
  assert.match(await p.locator('.identity').innerText(), /only to this employer/);
  assert.equal(await p.evaluate(() => prompts()[0][0]), 'share');
  await p.waitForTimeout(700);
  await tap('Share & accept');
  await heading('Your work is confirmed');
  assert.deepEqual(asked, [[3, undefined], [2, undefined]], 'old settings cannot register or disclose a local profile');
  assert.match(await p.locator('[data-action="hearReceipt"]').innerText(), /Today · .+ – .+ · 2 days · 2 people/);
  const saved = await p.evaluate(() => JSON.parse(localStorage.getItem('adda.places')));
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].start, saved[0].days, saved[0].places], [today, 2, 2]);

  const withdrawals = [];
  await p.route('**/api/jobs/group1/receipt', route => route.fulfill({ json: { ...job, day: today, places: 2 } }));
  await p.route('**/api/jobs/group1/withdraw', route => {
    withdrawals.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await p.waitForTimeout(400);
  await tap('Cancel my work');
  await heading('Cancel for the whole group?');
  assert.match(await p.locator('.hint').innerText(), /all 2 places for all days/);
  await tap('Yes, cancel for my group');
  assert.deepEqual(withdrawals, [], 'an accidental second tap must not submit');
  await p.goBack();
  await heading('Your work is confirmed');
  await p.goForward();
  await heading('Cancel for the whole group?');
  await p.waitForTimeout(700);
  await tap('Yes, cancel for my group');
  await heading('Booking cancelled');
  assert.deepEqual(withdrawals, [{ worker: saved[0].key }]);
  assert.deepEqual(await p.evaluate(() => JSON.parse(localStorage.getItem('adda.places'))), []);
  await p.goBack();
  await heading('Hello, Example');
  assert.equal(await p.locator('[data-action="myWork"]').count(), 0);
  await p.goForward();
  await heading('Booking cancelled');
  assert.equal(withdrawals.length, 1);
});

test('refresh after a lost deletion response drops only the confirmed deleted key', async t => {
  const { p, tap, heading } = await open(t, {
    setup: page => page.addInitScript(() => localStorage.setItem('adda.mine', JSON.stringify([
      { id: 'deleted1', token: 'old-key', day: '2999-01-01' }, { id: 'pending1', token: 'new-key', day: '2999-01-01' },
    ]))),
  });
  await p.route('**/api/mine', route => route.fulfill({ json: { jobs: [], deleted: ['deleted1'] } }));
  await tap('My posted work');
  await heading('My posted work');
  assert.deepEqual(await p.evaluate(() => JSON.parse(localStorage.getItem('adda.mine')).map(p => p.id)), ['pending1']);
});

test('older posted jobs stay manageable when saved posts exceed one request', async t => {
  const { p, tap, heading } = await open(t, {
    setup: page => page.addInitScript(() => localStorage.setItem('adda.mine', JSON.stringify(
      Array.from({ length: 51 }, (_, i) => ({ id: `posting${i}`, token: `owner${i}` })),
    ))),
  });
  const day = await p.evaluate(() => indiaDay());
  const batches = [];
  await p.route('**/api/mine', route => {
    const { items } = route.request().postDataJSON();
    batches.push(items.length);
    const jobs = items.map(({ id }) => ({ id, day, work: 'garden', pay: 750, people: 1, accepted: 0, when: 'today', status: 'open', calls: 0 }));
    return route.fulfill({ json: { jobs } });
  });
  await tap('My posted work');
  await heading('My posted work');
  assert.deepEqual(batches, [50, 1]);
  await p.locator('[data-id="posting50"][data-action="delete"]').tap();
  await heading('Delete this post?');
});

test('an owner must review a new booking before cancelling instead of deleting', async t => {
  const { p, tap, heading } = await open(t, {
    setup: page => page.addInitScript(() => localStorage.setItem('adda.mine', JSON.stringify([
      { id: 'posted1', token: 'first-key' }, { id: 'posted2', token: 'second-key' },
    ]))),
  });
  const day = await p.evaluate(() => indiaDay());
  const post = { id: 'posted2', work: 'garden', people: 2, accepted: 0, pay: 800, calls: 0, day, when: 'today', status: 'open' };
  const other = { ...post, id: 'posted1', work: 'clean', accepted: 2, status: 'filled', reopens: true };
  const requests = [];
  await p.route('**/api/mine', route => route.fulfill({ json: { jobs: [other, post] } }));
  await p.route('**/api/jobs/*/*', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push([path, route.request().postDataJSON()]);
    if (path.endsWith('/delete')) {
      post.accepted = 1;
      return route.fulfill({ status: 409, json: { error: 'bookingsChanged' } });
    }
    post.status = 'cancelled';
    return route.fulfill({ json: { ok: true } });
  });
  await tap('My posted work');
  await heading('My posted work');
  assert.equal(await p.locator('[data-action="close"]').count(), 2);
  await tap('Delete post');
  await heading('Delete this post?');
  assert.match(await p.locator('.summary').innerText(), /Gardening/);
  await p.waitForTimeout(700);
  await tap('Yes, delete post');
  await heading('Bookings changed');
  assert.deepEqual(requests, [['/api/jobs/posted2/delete', { token: 'second-key' }]]);
  await p.waitForTimeout(400);
  await tap('My posted work');
  await heading('My posted work');
  assert.equal(await p.locator('[data-action="delete"]').count(), 0);
  await p.waitForTimeout(400);
  await p.locator('[data-action="cancel"][data-id="posted2"]').tap();
  await heading('Cancel work for everyone?');
  assert.match(await p.locator('.hint').innerText(), /1 person accepted/);
  await p.waitForTimeout(400);
  await p.locator('[data-action="return"]').tap();
  await heading('My posted work');
  assert.equal(requests.length, 1);
  await p.goForward();
  await heading('Cancel work for everyone?');
  await p.waitForTimeout(700);
  await tap('Yes, cancel work');
  await heading('Work cancelled for everyone');
  assert.deepEqual(requests[1], ['/api/jobs/posted2/cancel', { token: 'second-key', accepted: 1 }]);
  await p.goBack();
  await heading('Hello, Example');
  await p.waitForTimeout(400);
  await tap('My posted work');
  await p.locator('.slip .stopped', { hasText: 'Work cancelled for everyone' }).waitFor();
  assert.equal(await p.locator('.slip:has(.stopped) button:not([data-action="hearMine"])').count(), 0);
});

test('Paid waits for the server, survives a stale receipt, and Undo restores worker cancellation', async t => {
  const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
  const job = { day, days: 1, work: 'build', places: 2, pay: 900, lat: 17.48, lon: 78.41, paid: false, paymentVersion: 0 };
  const requests = [];
  let held;
  const { p, tap, heading } = await open(t, {
    setup: async page => {
      await page.addInitScript(receipt => {
        if (!localStorage.getItem('adda.places')) localStorage.setItem('adda.places', JSON.stringify([receipt]));
      }, { ...job, id: 'booking1', key: 'team-key' });
      await page.route('**/api/jobs/booking1/receipt', route => route.fulfill({ json: job }));
      await page.route('**/api/jobs/booking1/payment', route => {
        const data = route.request().postDataJSON();
        requests.push(data);
        if (requests.length === 1) return route.abort();
        job.paid = data.paid;
        job.paymentVersion++;
        return route.fulfill({ json: job });
      });
    },
  });
  await tap('My accepted work');
  await heading('My accepted work');
  const payment = p.locator('[data-action="payment"]');
  await p.waitForTimeout(700);
  await tap('I got paid');
  await p.locator('#error', { hasText: 'Could not confirm' }).waitFor();
  assert.equal(await payment.getAttribute('aria-pressed'), 'false');
  await p.waitForFunction(() => !restoring);
  await p.route('**/api/jobs/booking1/receipt', route => { held = route; }, { times: 1 });
  const pending = p.waitForRequest('**/api/jobs/booking1/receipt');
  await p.evaluate(() => dispatchEvent(new Event('online')));
  await pending;
  await tap('I got paid');
  await p.locator('[data-action="payment"][aria-pressed="true"]').waitFor();
  await held.fulfill({ json: { ...job, paid: false, paymentVersion: 0 } });
  await p.waitForFunction(() => !restoring);
  assert.equal(await payment.getAttribute('aria-pressed'), 'true');
  assert.equal(await p.locator('[data-action="withdraw"]').count(), 0);
  await p.reload();
  await tap('My accepted work');
  await p.getByText('Marked paid. You cannot cancel this work.').waitFor();
  await p.waitForFunction(() => !restoring);
  // Another tab undid and re-confirmed payment before this tab received its storage event.
  job.paymentVersion = 3;
  await p.evaluate(version => {
    const [receipt] = JSON.parse(localStorage.getItem('adda.places'));
    localStorage.setItem('adda.places', JSON.stringify([{ ...receipt, paymentVersion: version }]));
  }, job.paymentVersion);
  await p.waitForTimeout(700);
  await payment.tap();
  await p.locator('#error', { hasText: 'payment mark changed' }).waitFor();
  assert.equal(requests.length, 2);
  assert.equal(await payment.getAttribute('aria-pressed'), 'true');
  await p.waitForTimeout(700);
  await payment.tap();
  await p.getByRole('button', { name: 'Cancel my work' }).waitFor();
  assert.deepEqual(requests, [
    { worker: 'team-key', paid: true, paymentVersion: 0 },
    { worker: 'team-key', paid: true, paymentVersion: 0 },
    { worker: 'team-key', paid: false, paymentVersion: 3 },
  ]);
  assert.equal(await p.evaluate(() => context === undefined), true);
});

test('an employer cannot confirm a stale cancellation after payment and can refresh after Undo', async t => {
  const { p, tap, heading } = await open(t, {
    setup: page => page.addInitScript(() => localStorage.setItem('adda.mine', JSON.stringify([{ id: 'jobpaid', token: 'owner' }]))),
  });
  const day = await p.evaluate(() => indiaDay());
  const job = { id: 'jobpaid', day, days: 1, work: 'farm', people: 2, accepted: 1, pay: 800, when: 'today', calls: 0, status: 'open', paymentLocked: false };
  await p.route('**/api/mine', route => route.fulfill({ json: { jobs: [job] } }));
  await p.route('**/api/jobs/jobpaid/cancel', route => route.fulfill({ status: 409, json: { error: 'paymentLocked' } }));
  await tap('My posted work');
  await heading('My posted work');
  await p.waitForTimeout(400);
  await tap('Cancel work');
  await heading('Cancel work for everyone?');
  job.paymentLocked = true;
  await p.waitForTimeout(700);
  await tap('Yes, cancel work');
  await heading('Cannot cancel work');
  await p.goBack();
  await heading('Hello, Example');
  await p.waitForTimeout(400);
  await tap('My posted work');
  await p.getByText('Marked paid. You cannot cancel this work.').waitFor();
  assert.equal(await p.locator('[data-action="cancel"],[data-action="delete"]').count(), 0);
  await p.getByRole('button', { name: 'Enough people' }).waitFor();
  job.paymentLocked = false;
  await tap('Refresh');
  await p.getByRole('button', { name: 'Cancel work' }).waitFor();
});

test('an older private payment mark needs confirmation before sharing; after Undo cancellation syncs offline', async t => {
  let state = 'offline';
  const payments = [];
  const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
  const original = { work: 'garden', day, pay: 800, places: 1, days: 1 };
  const job = { ...original, paid: false, paymentVersion: 0 };
  const coords = { lat: 17.48, lon: 78.41 };
  const { p, tap, heading } = await open(t, {
    setup: async page => {
      await page.addInitScript(receipt => {
        if (!localStorage.getItem('adda.places')) localStorage.setItem('adda.places', JSON.stringify([receipt]));
      }, { ...original, ...coords, id: 'saved01', key: 'saved-key', paid: true });
      await page.route('**/api/jobs/saved01/receipt', route => {
        if (state === 'offline') return route.abort();
        return route.fulfill({ json: state === 'active' ? { ...job, ...coords } : { ...job, cancelled: true } });
      });
      await page.route('**/api/jobs/saved01/payment', route => {
        const { paid } = route.request().postDataJSON();
        payments.push(paid);
        job.paid = paid;
        job.paymentVersion++;
        return route.fulfill({ json: { ...job, ...coords } });
      });
    },
  });
  await tap('My accepted work');
  await heading('My accepted work');
  await p.locator('.stopped', { hasText: 'Could not check for changes' }).waitFor();
  await p.waitForFunction(() => !restoring);
  state = 'active';
  await p.evaluate(() => dispatchEvent(new Event('online')));
  await p.locator('.stopped').waitFor({ state: 'hidden' });
  assert.equal(await p.locator('[data-action="payment"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(payments, []);
  assert.equal(await p.locator('[data-action="withdraw"]').count(), 0);
  await p.waitForTimeout(700);
  await tap('Confirm paid online');
  await p.locator('[data-action="confirmPaid"]').waitFor({ state: 'hidden' });
  assert.deepEqual(payments, [true]);
  await p.waitForTimeout(700);
  await p.locator('[data-action="payment"]').tap();
  await p.getByRole('button', { name: 'Cancel my work' }).waitFor();
  assert.deepEqual(payments, [true, false]);
  await tap('Cancel my work');
  await heading('Cancel my work?');
  state = 'cancelled';
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await heading('Hello, Example');
  await p.locator('.stopped', { hasText: 'Gardening · Cancelled by employer' }).waitFor();
  state = 'offline';
  await p.reload();
  await tap('My accepted work');
  await p.locator('.stopped', { hasText: 'Do not travel' }).waitFor();
  assert.equal(await p.locator('[data-action="receiptMap"],[data-action="payment"],[data-action="withdraw"]').count(), 0);
  const [receipt] = await p.evaluate(() => JSON.parse(localStorage.getItem('adda.places')));
  assert.equal(receipt.cancelled, true);
  assert.ok(!('lat' in receipt || 'lon' in receipt));
  assert.equal(await p.evaluate(() => context === undefined), true, 'a cancellation never starts audio');
});

test('multi-day work after day one keeps contacts and allows Undo without restoring cancellation', async t => {
  const date = offset => new Date(Date.now() + 19800000 + offset * 86400000).toISOString().slice(0, 10);
  const job = { day: date(-1), days: 3, work: 'build', pay: 750, lat: 17.48, lon: 78.41 };
  const paid = { ...job, paid: true, paymentVersion: 1 };
  const versions = [];
  const { p, tap, heading } = await open(t, {
    setup: async page => {
      await page.addInitScript(receipt => {
        localStorage.setItem('adda.places', JSON.stringify([receipt]));
        localStorage.setItem('adda.mine', JSON.stringify([{ id: 'owner01', token: 'key' }, { id: 'owner02', token: 'another' }]));
      }, { ...paid, paid: false, start: job.day, day: date(1), id: 'worker1', key: 'worker-key' });
      await page.route('**/api/jobs/worker1/receipt', route => route.fulfill({ json: paid }));
      await page.route('**/api/jobs/worker1/payment', route => {
        versions.push(route.request().postDataJSON().paymentVersion);
        if (versions.length === 1) return route.fulfill({ status: 409, json: { ...paid, error: 'paymentChanged', paymentVersion: 3 } });
        return route.fulfill({ json: { ...job, paid: false, paymentVersion: 4 } });
      });
      const post = { ...job, status: 'open', people: 2, when: 'ongoing', calls: 1 };
      await page.route('**/api/mine', route => route.fulfill({ json: { jobs: [
        { ...post, id: 'owner01', accepted: 1, contacts: [{ name: 'Test', phone: '8000000001' }] },
        { ...post, id: 'owner02', accepted: 0 },
      ] } }));
    },
  });
  await tap('My accepted work');
  await heading('My accepted work');
  const undo = p.locator('[data-action="payment"][aria-pressed="true"]');
  await undo.waitFor();
  await p.waitForTimeout(700);
  await undo.tap();
  await p.locator('#error', { hasText: 'payment mark changed' }).waitFor();
  await p.waitForTimeout(700);
  await undo.tap();
  await p.getByRole('button', { name: 'I got paid' }).waitFor();
  assert.deepEqual(versions, [1, 3]);
  assert.equal(await p.locator('[data-action="withdraw"]').count(), 0);
  await p.goBack();
  await tap('My posted work');
  await heading('My posted work');
  await p.locator('[data-action="callWorker"]').waitFor();
  assert.equal(await p.locator('[data-action="cancel"],[data-action="delete"]').count(), 0);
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

  const cancelled = await open(t, {
    url: 'http://localhost/?job=cancelled01',
    setup: page => page.route('**/api/jobs/cancelled01', route => route.fulfill({ status: 410, json: { error: 'cancelled' } })),
  });
  await cancelled.heading('Cancelled by employer');
  assert.equal(await cancelled.p.locator('[data-action="accept"],[data-action="call"]').count(), 0);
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
  await p.locator('#addaName').fill('A'.repeat(60));
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth) <= p.viewportSize().width);
  await p.locator('#addaName').fill('Ameerpet adda');
  assert.equal(await p.locator('#posterAdda').innerText(), 'Ameerpet adda');
  await p.waitForTimeout(400);
  await tap('Print');
  assert.equal(await p.evaluate(() => window.printed), true);
  await p.locator('[data-action="return"]').tap();
  await heading('Hello, Example');
});
