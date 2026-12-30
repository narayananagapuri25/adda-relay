import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle, istDay, normalizePhone, LIMITS } from '../src/api.js';
import { LocalD1 } from '../tools/d1-sqlite.mjs';

const NOW = Date.UTC(2026, 5, 10, 2, 0); // 07:30 IST on 10 June 2026
const HYD = { lat: 17.4849, lon: 78.4138 };

function setup() {
  const env = { DB: new LocalD1(), SALT: 'test' };
  const call = async (method, path, body, { ip = '10.0.0.1', now = NOW, origin } = {}) => {
    const headers = { 'cf-connecting-ip': ip };
    if (origin) headers.origin = origin;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const request = new Request(`https://adda.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const response = await handle(request, env, now);
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  return { env, call };
}

const job = (extra = {}) => ({
  work: 'paint', people: 3, pay: 900, when: 'today', ...HYD, phone: '9876543210', lang: 'te', consent: true, ...extra,
});

const claim = (extra = {}) => ({
  worker: crypto.randomUUID(), agreed: true, share: true, name: 'లక్ష్మి', phone: '8000000001', ...extra,
});

test('a post with a pre-saved management key survives a lost response without posting twice', async () => {
  const { call } = setup();
  const keys = { id: crypto.randomUUID(), token: crypto.randomUUID() };
  const post = (extra = {}) => call('POST', '/api/jobs', job({ ...keys, ...extra }));
  assert.equal((await post({ token: undefined })).status, 400);
  assert.equal((await post({ token: keys.id })).status, 400);
  assert.deepEqual((await post()).body, keys);
  for (let retry = 0; retry < 5; retry++) assert.deepEqual((await post()).body, keys);
  assert.notEqual((await post({ token: crypto.randomUUID() })).status, 201);
  assert.equal((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs.length, 1);
  assert.equal((await call('POST', '/api/mine', { items: [keys] })).body.jobs[0].id, keys.id);
});

test('employer posts and a nearby worker sees the job without the phone number', async () => {
  const { call } = setup();
  const posted = await call('POST', '/api/jobs', job({ lat: 17.48491, lon: 78.41384 }));
  assert.equal(posted.status, 201);
  assert.match(posted.body.token, /^[\w-]{20,}$/);
  const near = await call('GET', '/api/jobs?lat=17.5&lon=78.42&work=paint', undefined, { ip: '10.0.0.2' });
  assert.equal(near.status, 200);
  assert.equal(near.headers.get('cache-control'), 'no-store');
  assert.deepEqual(near.body.jobs, [
    { id: posted.body.id, work: 'paint', people: 3, pay: 900, lat: 17.485, lon: 78.414, when: 'today', km: 1.8 },
  ]);
  assert.ok(!JSON.stringify(near.body).includes('9876543210'));
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42&work=clean')).body.jobs, []);
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.76&lon=78.42')).body.jobs, [], 'about 30 km away');
});

test('custom daily pay is the same for nearby workers and the employer, including both limits', async () => {
  for (const pay of [1, 50, 750, 1350, 2250, 99_999]) {
    const { call } = setup();
    const post = await call('POST', '/api/jobs', job({ pay }));
    assert.equal(post.status, 201);
    const near = await call('GET', '/api/jobs?lat=17.49&lon=78.42');
    const mine = await call('POST', '/api/mine', { items: [post.body] });
    assert.equal(near.body.jobs[0].pay, pay);
    assert.equal(mine.body.jobs[0].pay, pay);
  }
});

test('rejects missing, non-numeric, fractional and out-of-range daily pay', async () => {
  const { call } = setup();
  for (const pay of [undefined, null, '', '850', true, 0, -1, 750.5, 100_000, Number.MAX_SAFE_INTEGER]) {
    const result = await call('POST', '/api/jobs', job({ pay }));
    assert.deepEqual([result.status, result.body], [400, { error: 'badpay' }], String(pay));
  }
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs, []);
});

test('jobs are listed today first, then by distance, and disappear after their day', async () => {
  const { call } = setup();
  const far = await call('POST', '/api/jobs', job({ lat: 17.53, phone: '9000000001' }));
  const near = await call('POST', '/api/jobs', job({ lat: 17.49, phone: '9000000002' }));
  const later = await call('POST', '/api/jobs', job({ when: 'tomorrow', phone: '9000000003' }));
  const list = await call('GET', `/api/jobs?lat=${HYD.lat}&lon=${HYD.lon}`);
  assert.deepEqual(list.body.jobs.map((j) => [j.id, j.when]), [
    [near.body.id, 'today'],
    [far.body.id, 'today'],
    [later.body.id, 'tomorrow'],
  ]);
  const nextDay = NOW + 86400000;
  const after = await call('GET', `/api/jobs?lat=${HYD.lat}&lon=${HYD.lon}`, undefined, { now: nextDay });
  assert.deepEqual(after.body.jobs.map((j) => [j.id, j.when]), [[later.body.id, 'today']]);
});

test('calling reveals the number and counts calls until the employer closes the job', async () => {
  const { call } = setup();
  const { body: posted } = await call('POST', '/api/jobs', job());
  const reveal = await call('POST', `/api/jobs/${posted.id}/call`, undefined, { ip: '10.0.0.9' });
  assert.deepEqual(reveal.body, { phone: '9876543210' });
  assert.equal((await call('POST', `/api/jobs/${posted.id}/close`, { token: 'wrong' })).status, 404);
  assert.deepEqual((await call('POST', `/api/jobs/${posted.id}/close`, { token: posted.token })).body, { ok: true });
  const gone = await call('POST', `/api/jobs/${posted.id}/call`);
  assert.deepEqual([gone.status, gone.body], [410, { error: 'gone' }]);
  assert.deepEqual((await call('GET', `/api/jobs?lat=${HYD.lat}&lon=${HYD.lon}`)).body.jobs, []);
  const mine = await call('POST', '/api/mine', { items: [posted, { id: 'missing1', token: 'x' }] });
  assert.deepEqual(mine.body.jobs, [{ id: posted.id, work: 'paint', people: 3, accepted: 0, pay: 900, calls: 1, status: 'filled', when: 'today', contacts: [] }]);
});

test('accepting requires a name, mobile, agreement and explicit sharing consent before any place is saved', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job());
  const accept = (extra) => call('POST', `/api/jobs/${post.id}/accept`, claim(extra));
  for (const [extra, error] of [
    [{ share: undefined }, 'consent'], [{ share: 'true' }, 'consent'], [{ agreed: false }, 'consent'],
    [{ name: null }, 'badname'], [{ name: '   ' }, 'badname'], [{ name: '<b>Me</b>' }, 'badname'],
    [{ name: 'x'.repeat(61) }, 'badname'], [{ phone: undefined }, 'badphone'], [{ phone: '9000abc000001' }, 'badphone'],
    [{ phone: '9999999999' }, 'badphone'], [{ worker: 'short' }, 'bad'],
  ]) {
    const rejected = await accept(extra);
    assert.deepEqual([rejected.status, rejected.body.error], [400, error]);
  }
  assert.equal((await accept({ phone: job().phone })).status, 409);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_contacts').first()).n, 0);
  assert.equal((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs[0].people, 3);
});

test('only the correct post key gets contacts; receipt recovery, retries and expiry respect that boundary', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job());
  const { body: other } = await call('POST', '/api/jobs', job({ phone: '9000000002' }));
  const path = `/api/jobs/${post.id}`;
  const mine = (items, options) => call('POST', '/api/mine', { items }, options);
  const data = claim({ name: '  रानी   देवी ', phone: '+91 80000-00001' });
  const { worker } = data;
  assert.deepEqual((await mine([post])).body.jobs[0].contacts, []);
  assert.equal((await call('POST', `${path}/accept`, data)).status, 200);
  assert.equal((await call('POST', `${path}/accept`, claim({ worker, name: 'Different', phone: '8000000002' }))).status, 200);
  assert.equal((await call('POST', `${path}/accept`, claim())).status, 409, 'same normalized mobile, new key');
  const owner = await mine([post]);
  assert.equal(owner.headers.get('cache-control'), 'no-store');
  assert.equal(owner.body.jobs[0].accepted, 1);
  assert.deepEqual(owner.body.jobs[0].contacts, [{ name: 'रानी देवी', phone: '8000000001' }]);
  assert.deepEqual((await mine([{ id: post.id, token: other.token }, { id: post.id, token: worker }])).body.jobs, []);
  assert.deepEqual((await mine([other])).body.jobs[0].contacts, []);
  const near = await call('GET', '/api/jobs?lat=17.49&lon=78.42');
  assert.doesNotMatch(JSON.stringify(near.body), /रानी|8000000001|contacts|phone|worker/);
  assert.deepEqual((await call('POST', `${path}/call`)).body, { phone: job().phone });
  assert.equal((await call('POST', `${path}/receipt`, { worker: crypto.randomUUID() })).status, 404);
  await call('POST', `${path}/close`, { token: post.token });
  const receipt = await call('POST', `${path}/receipt`, { worker });
  assert.equal(receipt.headers.get('cache-control'), 'no-store');
  assert.deepEqual(receipt.body, { day: istDay(NOW), work: 'paint', pay: 900, lat: 17.485, lon: 78.414 });
  assert.deepEqual((await mine([post])).body.jobs[0].contacts, owner.body.jobs[0].contacts);
  const tomorrow = { now: NOW + 86400000 };
  assert.deepEqual((await mine([post], tomorrow)).body.jobs, []);
  assert.equal((await call('POST', `${path}/receipt`, { worker }, tomorrow)).status, 404);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_contacts').first()).n, 0);
});

test('upgrading the existing reservation schema keeps old places without inventing consent', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ people: 2 }));
  const first = claim();
  const path = `/api/jobs/${post.id}/accept`;
  await call('POST', path, first);
  // Simulate the previous release: reservations exist but there is no contact table.
  env.DB.db.exec('DROP TABLE acceptance_contacts');
  env.DB = Object.create(env.DB);
  assert.equal((await call('POST', path, first)).status, 200);
  assert.equal((await call('POST', path, claim({ name: "A. O'Neil", phone: '8000000002' }))).status, 200);
  const [saved] = (await call('POST', '/api/mine', { items: [post] })).body.jobs;
  assert.equal(saved.accepted, 2);
  assert.deepEqual(saved.contacts, [{ name: "A. O'Neil", phone: '8000000002' }]);
});

test('only one worker can take the last place, and a retry never takes another', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ people: 2 }));
  const path = `/api/jobs/${post.id}`;
  const accept = (data, options) => call('POST', `${path}/accept`, data, options);
  const near = async () => (await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs;
  const mine = async () => (await call('POST', '/api/mine', { items: [post] })).body.jobs[0];
  const first = claim();
  const receipt = await accept(first);
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, { ok: true, day: '2026-06-10' });
  assert.equal((await accept(first, { ip: '10.0.0.2' })).status, 200);
  assert.equal((await near())[0].people, 1);
  assert.equal((await mine()).accepted, 1);
  assert.equal((await call('POST', `${path}/call`)).status, 200);

  const rivals = [claim({ phone: '8000000002' }), claim({ phone: '8000000003' })];
  const results = await Promise.all(rivals.map(data => accept(data)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 410]);
  const winner = rivals[results.findIndex(r => r.status === 200)];
  assert.equal((await accept(winner)).status, 200);
  assert.deepEqual(await near(), []);
  assert.equal((await call('POST', `${path}/call`)).status, 410);
  const filled = await mine();
  assert.deepEqual([filled.people, filled.accepted, filled.status], [2, 2, 'filled']);
  assert.deepEqual(filled.contacts.map(c => c.phone).sort(), [first.phone, winner.phone]);
  assert.equal((await env.DB.prepare('SELECT phone FROM jobs WHERE id = ?').bind(post.id).first()).phone, '');
});

test('one-person work disappears on acceptance; closed, removed and expired jobs reject late workers', async () => {
  const { call, env } = setup();
  const post = async () => (await call('POST', '/api/jobs', job({ people: 1 }))).body;
  const accept = (p, options) => call('POST', `/api/jobs/${p.id}/accept`, claim(), options);
  const solo = await post();
  assert.equal((await call('POST', `/api/jobs/${solo.id}/accept`, { worker: crypto.randomUUID() })).status, 400);
  assert.equal((await call('POST', `/api/jobs/${solo.id}/accept`, { agreed: true })).status, 400);
  assert.equal((await accept(solo)).status, 200);
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs, []);
  assert.equal((await accept(solo)).status, 410);
  const closed = await post();
  await call('POST', `/api/jobs/${closed.id}/close`, { token: closed.token });
  assert.equal((await accept(closed)).status, 410);
  const removed = await post();
  for (const ip of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
    await call('POST', `/api/jobs/${removed.id}/report`, {}, { ip });
  }
  assert.equal((await accept(removed)).status, 410);
  const expired = await post();
  assert.equal((await accept(expired, { now: NOW + 86400000 })).status, 410);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptances').first()).n, 0);
});

test('three different reporters hide a job and erase its contacts; repeat reports from one visitor count once', async () => {
  const { call, env } = setup();
  const { body: posted } = await call('POST', '/api/jobs', job());
  assert.equal((await call('POST', `/api/jobs/${posted.id}/accept`, claim())).status, 200);
  for (const ip of ['1.1.1.1', '1.1.1.1', '2.2.2.2']) {
    assert.equal((await call('POST', `/api/jobs/${posted.id}/report`, undefined, { ip })).status, 200);
  }
  assert.equal((await call('GET', `/api/jobs?lat=${HYD.lat}&lon=${HYD.lon}`)).body.jobs.length, 1);
  await call('POST', `/api/jobs/${posted.id}/report`, undefined, { ip: '3.3.3.3' });
  assert.equal((await call('GET', `/api/jobs?lat=${HYD.lat}&lon=${HYD.lon}`)).body.jobs.length, 0);
  assert.equal((await call('POST', `/api/jobs/${posted.id}/call`)).status, 410);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_contacts').first()).n, 0);
  assert.equal((await env.DB.prepare('SELECT phone FROM jobs').first()).phone, '');
  assert.equal((await call('POST', '/api/jobs/nosuchjob/report')).status, 404);
});

test('rejects bad input, cross-site posts and missing consent', async () => {
  const { call } = setup();
  const cases = [
    [job({ work: 'cook' }), 'bad'],
    [job({ people: 7 }), 'bad'],
    [job({ when: 'yesterday' }), 'bad'],
    [job({ lang: 'fr' }), 'bad'],
    [job({ consent: false }), 'consent'],
    [job({ lat: 51.5, lon: -0.12 }), 'where'],
    [job({ phone: '12345' }), 'badphone'],
    [job({ phone: '9999999999' }), 'badphone'],
  ];
  for (const [body, error] of cases) {
    assert.deepEqual((await call('POST', '/api/jobs', body)).body, { error }, JSON.stringify(body));
  }
  assert.equal((await call('POST', '/api/jobs', '{not json')).status, 400);
  assert.equal((await call('POST', '/api/jobs', JSON.stringify({ ...job(), pad: 'x'.repeat(2100) }))).status, 413);
  assert.equal((await call('POST', '/api/jobs', job(), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/jobs', job(), { origin: 'https://adda.test' })).status, 201);
  assert.equal((await call('GET', '/api/jobs?lat=abc&lon=78')).status, 400);
  assert.equal((await call('DELETE', '/api/jobs')).status, 405);
  assert.equal((await call('GET', '/api/nothing')).status, 404);
});

test('limits posts per visitor and open jobs per phone', async () => {
  const { call } = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/jobs', job())).status, 201);
  assert.deepEqual((await call('POST', '/api/jobs', job())).body, { error: 'limit' }, 'fourth open job for one phone');
  assert.equal((await call('POST', '/api/jobs', job({ phone: '8123456789' }))).status, 201);
  assert.deepEqual((await call('POST', '/api/jobs', job({ phone: '7123456789' }))).body, { error: 'limit' }, 'sixth post today');
  assert.equal((await call('POST', '/api/jobs', job({ phone: '7123456789' }), { ip: '10.9.9.9' })).status, 201);
  assert.equal((await call('POST', '/api/jobs', job({ phone: '7123456789' }), { now: NOW + 86400000 })).status, 201, 'new day');
});

test('reports config and survives a missing database binding', async () => {
  const { call, env } = setup();
  env.HELP_PHONE = '+91 98480 22338';
  assert.deepEqual((await call('GET', '/api/config')).body, { help: '9848022338' });
  delete env.DB;
  assert.deepEqual((await call('GET', '/api/jobs?lat=17&lon=78')).body, { error: 'setup' });
});

test('phone and day helpers', () => {
  assert.equal(normalizePhone('+91 98765-43210'), '9876543210');
  assert.equal(normalizePhone('09876543210'), '9876543210');
  assert.equal(normalizePhone('5876543210'), '');
  assert.equal(istDay(Date.UTC(2026, 5, 10, 18, 29)), '2026-06-10');
  assert.equal(istDay(Date.UTC(2026, 5, 10, 18, 30)), '2026-06-11');
});

test('workers search 25 km by default and can look up to 50 km', async () => {
  const { call } = setup();
  const { id } = (await call('POST', '/api/jobs', job())).body;
  const ids = async (query) => (await call('GET', `/api/jobs?${query}`)).body.jobs.map((j) => j.id);
  assert.deepEqual(await ids('lat=17.385&lon=78.4867'), [id], 'central Hyderabad, about 14 km away');
  assert.deepEqual(await ids('lat=17.385&lon=78.4867&km=10'), []);
  assert.deepEqual(await ids('lat=17.76&lon=78.42'), [], 'about 30 km away');
  assert.deepEqual(await ids('lat=17.76&lon=78.42&km=50'), [id]);
  assert.equal((await call('GET', '/api/jobs?lat=17.76&lon=78.42&km=500')).status, 400);
});

test('place search and reverse lookup go through a rate-limited geocoder', async () => {
  const { call, env } = setup();
  const asked = [];
  env.GEOCODER = async (query) => {
    asked.push(query);
    if (query.q === 'down') throw new Error('offline');
    return [{ name: 'Dilsukhnagar', area: 'Hyderabad, Telangana', lat: 17.369, lon: 78.526 }, null];
  };
  const found = await call('GET', '/api/place?q=%20Dilsukh%20%20nagar&lat=17.4321&lon=78.4567');
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.places, [{ name: 'Dilsukhnagar', area: 'Hyderabad, Telangana', lat: 17.369, lon: 78.526 }]);
  assert.match(found.headers.get('cache-control'), /private/);
  assert.equal((await call('GET', '/api/place?lat=17.36912&lon=78.52634')).status, 200);
  assert.deepEqual(asked, [{ q: 'Dilsukh nagar', lat: 17.4, lon: 78.5 }, { lat: 17.369, lon: 78.526 }]);
  for (const bad of ['', 'q=a', 'lat=51.5&lon=-0.12', `q=${'x'.repeat(81)}`]) {
    assert.equal((await call('GET', `/api/place?${bad}`)).status, 400, bad);
  }
  assert.equal((await call('POST', '/api/place?q=Uppal', {})).status, 405);
  assert.deepEqual((await call('GET', '/api/place?q=down')).body, { error: 'noplace' });
  const other = { ip: '10.0.0.9' };
  for (let i = 0; i < LIMITS.place; i++) await call('GET', '/api/place?q=Uppal', undefined, other);
  assert.deepEqual((await call('GET', '/api/place?q=Uppal', undefined, other)).body, { error: 'limit' });
});

test('the OpenStreetMap geocoder keeps Indian places and falls back from Photon to Nominatim', async (t) => {
  const { call } = setup();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const urls = [];
  let photonUp = true;
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    assert.match(init.headers['user-agent'], /^AddaRelay\//);
    if (String(url).startsWith('https://photon.komoot.io/')) {
      if (!photonUp) return new Response('busy', { status: 503 });
      return Response.json({ features: [
        { geometry: { coordinates: [78.5263, 17.3691] }, properties: { countrycode: 'IN', name: 'Dilsukhnagar', city: 'Hyderabad', state: 'Telangana' } },
        { geometry: { coordinates: [-0.12, 51.5] }, properties: { countrycode: 'GB', name: 'London' } },
      ] });
    }
    return Response.json({ lat: '17.4058', lon: '78.5591', name: '', address: { country_code: 'in', suburb: 'Uppal', city: 'Hyderabad' } });
  };
  const search = await call('GET', '/api/place?q=dilsukhnagar');
  assert.deepEqual(search.body.places, [{ name: 'Dilsukhnagar', area: 'Hyderabad, Telangana', lat: 17.3691, lon: 78.5263 }]);
  assert.match(urls[0], /^https:\/\/photon\.komoot\.io\/api\?q=dilsukhnagar&bbox=68%2C6%2C97\.5%2C37\.5&limit=6$/);
  photonUp = false;
  const reverse = await call('GET', '/api/place?lat=17.4058&lon=78.5591');
  assert.deepEqual(reverse.body.places, [{ name: 'Uppal', area: 'Hyderabad', lat: 17.4058, lon: 78.5591 }]);
  assert.match(urls.at(-1), /^https:\/\/nominatim\.openstreetmap\.org\/reverse\?/);
});
