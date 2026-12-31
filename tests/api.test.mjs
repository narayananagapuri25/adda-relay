import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { handle, istDay, normalizePhone, encryptPush, MAX_MINE } from '../src/api.js';
import { handleAdmin } from '../src/admin.js';
import { LocalD1 } from '../tools/d1-sqlite.mjs';

const NOW = Date.UTC(2026, 5, 10, 2, 0); // 07:30 IST on 10 June 2026
const DAY = 86400000;
const HYD = { lat: 17.4849, lon: 78.4138 };

function setup() {
  const env = { DB: new LocalD1(), SALT: 'test' };
  const waits = [];
  const call = async (method, path, body, { ip = '10.0.0.1', now = NOW, origin } = {}) => {
    const headers = { 'cf-connecting-ip': ip };
    if (origin) headers.origin = origin;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const request = new Request(`https://adda.test${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const response = await handle(request, env, now, (promise) => waits.push(promise));
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const settle = () => Promise.all(waits.splice(0));
  return { env, call, settle };
}

const job = (extra = {}) => ({
  work: 'paint', people: 3, pay: 900, when: 'today', ...HYD, phone: '9876543210', lang: 'te', consent: true, ...extra,
});

const claim = (extra = {}) => ({
  worker: crypto.randomUUID(), agreed: true, share: true, name: 'లక్ష్మి', phone: '8000000001', ...extra,
});

async function register(call, name, phone) {
  const profileKey = crypto.randomUUID();
  const result = await call('POST', '/api/profile', { key: profileKey, name, phone, consent: true });
  assert.deepEqual([result.status, result.body], [200, { ok: true }]);
  return { name, phone, profileKey };
}

function adminClient(env) {
  const account = { email: 'owner@example.test', passcode: crypto.randomUUID() };
  env.ADDA_ADMIN_EMAIL = account.email;
  env.ADDA_ADMIN_PASSCODE = account.passcode;
  return (changes = {}, now = NOW, origin = 'https://adda.test') => handleAdmin(new Request('https://adda.test/admin', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ ...account, ...changes }),
  }), env, timingSafeEqual, now);
}

test('the admin view is off by default and reads no data until the owner signs in', async () => {
  const { env } = setup();
  const page = () => handleAdmin(new Request('https://adda.test/admin'), env, timingSafeEqual);
  assert.equal((await page()).status, 404);
  const signIn = adminClient(env);
  const form = await page();
  assert.equal(form.status, 200);
  assert.match(form.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(form.headers.get('cache-control'), /no-store/);
  assert.equal((await handleAdmin(new Request('http://adda.test/admin'), env, timingSafeEqual)).status, 403);
  const html = await form.text();
  assert.ok(!html.includes(env.ADDA_ADMIN_EMAIL) && !html.includes(env.ADDA_ADMIN_PASSCODE));
  assert.equal((await signIn({ email: 'different@example.test' })).status, 401);
  assert.equal((await signIn({ passcode: 'incorrect' })).status, 401);
  assert.equal((await signIn({}, NOW, 'https://another.test')).status, 403);
  const empty = await signIn();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { validForMs: 600000, users: [] });
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table'").first()).n, 0);
  for (const passcode of ['', ' \t ']) {
    env.ADDA_ADMIN_PASSCODE = passcode;
    assert.equal((await page()).status, 404);
    assert.equal((await signIn({ passcode })).status, 404);
  }
});

test('short admin passcodes must match exactly, including leading zeros', async () => {
  const { env } = setup();
  const signIn = adminClient(env);
  for (const passcode of ['012345', 'x']) {
    env.ADDA_ADMIN_PASSCODE = passcode;
    assert.equal((await signIn({ passcode: passcode.slice(1) })).status, 401);
    assert.equal((await signIn({ passcode })).status, 200);
  }
});

test('the admin cooldown is temporary and does not limit work or create login records', async () => {
  const { env, call } = setup();
  const signIn = adminClient(env);
  for (let i = 0; i < 5; i++) assert.equal((await signIn({ passcode: 'incorrect' })).status, 401);
  assert.equal((await signIn()).status, 429);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table'").first()).n, 0);
  assert.equal((await call('POST', '/api/jobs', job())).status, 201);
  assert.equal((await signIn({}, NOW + 60_000)).status, 200);
});

test('turning on admin access cannot disclose older contacts or change sharing on a retry', async () => {
  const { env, call } = setup();
  const legacy = job({ id: crypto.randomUUID(), token: crypto.randomUUID() });
  const worker = claim();
  const accept = data => call('POST', `/api/jobs/${legacy.id}/accept`, data);
  assert.equal((await call('POST', '/api/jobs', legacy)).status, 201);
  assert.equal((await accept(worker)).status, 200);
  env.DB.db.exec(`DROP INDEX jobs_profile; DROP INDEX acceptances_profile;
    ALTER TABLE jobs DROP COLUMN profile_id; ALTER TABLE acceptances DROP COLUMN profile_id; DROP TABLE profiles`);
  env.DB = Object.create(env.DB);
  const signIn = adminClient(env);
  const beforeUpgrade = await (await signIn()).json();
  assert.deepEqual(beforeUpgrade.users, []);
  assert.ok(!(await env.DB.prepare('PRAGMA table_info(jobs)').all()).results.some(c => c.name === 'profile_id'));
  const config = (await call('GET', '/api/config')).body;
  assert.ok(!JSON.stringify(config).includes(env.ADDA_ADMIN_EMAIL) && !JSON.stringify(config).includes(env.ADDA_ADMIN_PASSCODE));
  const poster = await register(call, 'Poster', legacy.phone);
  const seeker = await register(call, 'Seeker', worker.phone);
  assert.equal((await call('POST', '/api/jobs', { ...legacy, ...poster })).status, 201);
  assert.equal((await accept({ ...worker, ...seeker })).status, 200);
  assert.equal((await accept(claim({ phone: '8000000002' }))).status, 200, 'older client');
  const data = await (await signIn()).json();
  assert.deepEqual(data.users, [['Poster', 'New', 0, 0, 0, poster.phone], ['Seeker', 'New', 0, 0, 0, seeker.phone]]);
  const owner = await call('POST', '/api/mine', { items: [legacy] });
  assert.equal(owner.body.jobs[0].contacts.length, 2);
  assert.equal(owner.body.jobs[0].contacts[0].name, worker.name);
});

test('an unverified number cannot read, rename, reassign or merge another installation’s profile', async () => {
  const { env, call } = setup();
  const save = data => call('POST', '/api/profile', data);
  const { profileKey: key, phone } = await register(call, 'First', job().phone);
  const update = { key, phone, name: 'First Edited', consent: true };
  assert.equal((await call('GET', '/api/profile')).status, 405);
  assert.equal((await save({ phone })).status, 400);
  assert.equal((await save({ key: crypto.randomUUID() })).status, 404);
  assert.equal((await save({ ...update, consent: false })).body.error, 'consent');
  assert.equal((await save({ ...update, phone: '123' })).body.error, 'badphone');
  assert.equal((await save({ ...update, name: '123' })).body.error, 'badname');
  assert.equal((await save({ ...update, phone: claim().phone })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await save(update)).status, 200);
  assert.equal((await call('POST', '/api/jobs', job({ phone: claim().phone, profileKey: key }))).status, 403);
  const { body: post } = await call('POST', '/api/jobs', job({ profileKey: key }));
  assert.equal((await call('POST', `/api/jobs/${post.id}/accept`, claim({ profileKey: key }))).status, 403);
  const other = await register(call, 'Second', '+91 ' + phone);
  const own = await save({ key });
  assert.deepEqual(own.body, { role: 'Job poster', posted: 1, accepted: 0, completed: 0 });
  assert.match(own.headers.get('cache-control'), /no-store/);
  assert.deepEqual((await save({ key: other.profileKey })).body, { role: 'New', posted: 0, accepted: 0, completed: 0 });
  assert.deepEqual((await (await adminClient(env)()).json()).users, [
    ['First Edited', 'Job poster', 1, 0, 0, phone], ['Second', 'New', 0, 0, 0, phone],
  ]);
  assert.equal((await env.DB.prepare('SELECT id FROM profiles WHERE id = ?').bind(key).first()), null);
});

test('directory contains only six profile fields; IST completion counts jobs, not payments or teams, once across cleanup', async () => {
  const { env, call } = setup();
  const poster = await register(call, 'Asha', job().phone);
  const seeker = await register(call, 'Balu', claim().phone);
  const signIn = adminClient(env);
  const post = job({ ...poster, days: 3, id: crypto.randomUUID(), token: crypto.randomUUID() });
  const team = claim({ ...seeker, places: 2 });
  const path = `/api/jobs/${post.id}/`;
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('POST', '/api/jobs', post)).status, 201);
    assert.equal((await call('POST', path + 'accept', team)).status, 200);
  }
  await call('POST', path + 'accept', claim({ phone: '8000000002' }));
  await call('POST', path + 'close', post);
  await call('POST', path + 'payment', { worker: team.worker, paid: true, paymentVersion: 0 });
  const { body: second } = await call('POST', '/api/jobs', job(seeker));
  await call('POST', `/api/jobs/${second.id}/accept`, claim(poster));
  await call('POST', '/api/jobs', job(poster)); // no bookings
  const changes = () => env.DB.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const response = await signIn();
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('set-cookie'), null);
  const people = n => [['Asha', 'Both', 2, 1, n, poster.phone], ['Balu', 'Both', 1, 1, n, seeker.phone]];
  assert.deepEqual(await response.json(), { validForMs: 600000, users: people(0) });
  const midnight = Date.UTC(2026, 5, 10, 18, 30);
  assert.deepEqual(await (await signIn({}, midnight - 1000)).json(), { validForMs: 1000, users: people(0) });
  assert.deepEqual((await (await signIn({}, midnight)).json()).users, people(1));
  assert.equal(changes(), before);
  const purge = now => call('POST', '/api/mine', { items: [] }, { now });
  await purge(midnight);
  const end = midnight + 2 * DAY;
  assert.deepEqual((await (await signIn({}, end - 1)).json()).users, people(1));
  assert.deepEqual((await (await signIn({}, end)).json()).users, people(2));
  await Promise.all([purge(end), purge(end)]);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM jobs').first()).n, 0);
  assert.deepEqual((await (await signIn({}, end)).json()).users, people(2));
  assert.deepEqual((await call('POST', '/api/profile', { key: poster.profileKey }, { now: end })).body,
    { posted: 2, accepted: 1, completed: 2, role: 'Both' });
});

test('net totals exclude withdrawal, cancelled, deleted and removed work, including after expiry', async () => {
  const { env, call } = setup();
  const poster = await register(call, 'One', job().phone);
  const seeker = await register(call, 'Two', claim().phone);
  const signIn = adminClient(env);
  const check = async (posts, accepted) => assert.deepEqual((await (await signIn()).json()).users, [
    ['One', posts ? 'Job poster' : 'New', posts, 0, 0, poster.phone],
    ['Two', accepted ? 'Job seeker' : 'New', 0, accepted, 0, seeker.phone],
  ]);
  const create = async () => (await call('POST', '/api/jobs', job(poster))).body;
  const a = await create();
  const worker = claim(seeker);
  await call('POST', `/api/jobs/${a.id}/accept`, worker);
  await check(1, 1);
  await call('POST', `/api/jobs/${a.id}/withdraw`, worker);
  await check(1, 0);
  await call('POST', `/api/jobs/${a.id}/accept`, claim(seeker));
  await check(1, 1);
  await call('POST', `/api/jobs/${a.id}/cancel`, { ...a, accepted: 1 });
  await check(0, 0);
  const b = await create();
  await call('POST', `/api/jobs/${b.id}/delete`, b);
  await check(0, 0);
  const c = await create();
  await call('POST', `/api/jobs/${c.id}/accept`, claim(seeker));
  for (let i = 1; i <= 3; i++) await call('POST', `/api/jobs/${c.id}/report`, {}, { ip: `10.0.0.${i}` });
  await check(0, 0);
  await call('POST', '/api/mine', { items: [] }, { now: NOW + DAY });
  await check(0, 0);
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
    { id: posted.body.id, work: 'paint', people: 3, pay: 900, days: 1, lat: 17.485, lon: 78.414, when: 'today', km: 1.8 },
  ]);
  assert.ok(!JSON.stringify(near.body).includes('9876543210'));
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42&work=clean')).body.jobs, []);
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.76&lon=78.42')).body.jobs, [], 'about 30 km away');
});

test('gardening posts appear in all work and filter separately from farm work and house help', async () => {
  const { call } = setup();
  for (const work of ['farm', 'garden', 'domestic']) {
    assert.equal((await call('POST', '/api/jobs', job({ work }))).status, 201);
  }
  const nearby = '/api/jobs?lat=17.49&lon=78.42';
  const all = (await call('GET', nearby)).body.jobs;
  assert.deepEqual(all.map(j => j.work).sort(), ['domestic', 'farm', 'garden']);
  const garden = await call('GET', nearby + '&work=garden');
  assert.deepEqual(garden.body.jobs, all.filter(j => j.work === 'garden'));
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

test('nearby search ranks the whole area before limiting results and includes the edge of the radius', async () => {
  const { call, env } = setup();
  const { body: nearest } = await call('POST', '/api/jobs', job({ lat: 17.48, lon: 78.41 }));
  const edge = await call('GET', '/api/jobs?lat=17.704826&lon=78.41');
  assert.deepEqual(edge.body.jobs.map(j => j.id), [nearest.id]);
  env.DB.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 500)
    INSERT INTO jobs(id, token_hash, work, people, pay, day, end_day, lat, lon, phone, lang, created_at)
    SELECT 'farther' || i, 'dummy', 'paint', 2, 800, '2026-06-10', '2026-06-10', 17.43, 78.41, '9000000001', 'en', 0 FROM n`);
  const busy = await call('GET', '/api/jobs?lat=17.48&lon=78.41');
  assert.equal(busy.body.jobs.length, 30);
  assert.equal(busy.body.jobs[0].id, nearest.id);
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
  assert.deepEqual(mine.body.jobs, [{ id: posted.id, work: 'paint', people: 3, accepted: 0, pay: 900, day: '2026-06-10', days: 1, calls: 1, status: 'filled', when: 'today', contacts: [] }]);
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
  assert.deepEqual(owner.body.jobs[0].contacts, [{ name: 'रानी देवी', phone: '8000000001', places: 1 }]);
  assert.deepEqual((await mine([{ id: post.id, token: other.token }, { id: post.id, token: worker }])).body.jobs, []);
  assert.deepEqual((await mine([other])).body.jobs[0].contacts, []);
  const near = await call('GET', '/api/jobs?lat=17.49&lon=78.42');
  assert.doesNotMatch(JSON.stringify(near.body), /रानी|8000000001|contacts|phone|worker/);
  assert.deepEqual((await call('POST', `${path}/call`)).body, { phone: job().phone });
  assert.equal((await call('POST', `${path}/receipt`, { worker: crypto.randomUUID() })).status, 404);
  await call('POST', `${path}/close`, { token: post.token });
  const receipt = await call('POST', `${path}/receipt`, { worker });
  assert.equal(receipt.headers.get('cache-control'), 'no-store');
  assert.deepEqual(receipt.body, { day: istDay(NOW), days: 1, work: 'paint', pay: 900, lat: 17.485, lon: 78.414, places: 1,
    paid: false, paymentVersion: 0 });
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
  // These reservations predate both contact sharing and online payment marks.
  env.DB.db.exec(`DROP TABLE acceptance_contacts;
    ALTER TABLE acceptances DROP COLUMN paid;
    ALTER TABLE acceptances DROP COLUMN payment_version;`);
  env.DB = Object.create(env.DB);
  assert.equal((await call('POST', path, first)).status, 200);
  const receipt = await call('POST', `/api/jobs/${post.id}/receipt`, { worker: first.worker });
  assert.deepEqual([receipt.body.paid, receipt.body.paymentVersion], [false, 0]);
  const mark = await call('POST', `/api/jobs/${post.id}/payment`, { worker: first.worker, paid: true, paymentVersion: 0 });
  assert.equal(mark.body.paid, true);
  assert.equal((await call('POST', path, claim({ name: "A. O'Neil", phone: '8000000002' }))).status, 200);
  const [saved] = (await call('POST', '/api/mine', { items: [post] })).body.jobs;
  assert.equal(saved.accepted, 2);
  assert.equal(saved.paymentLocked, true);
  assert.deepEqual(saved.contacts, [{ name: "A. O'Neil", phone: '8000000002', places: 1 }]);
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
  assert.deepEqual(receipt.body, { ok: true, day: '2026-06-10', days: 1, places: 1 });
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
  assert.equal(filled.reopens, true);
  assert.ok(!JSON.stringify(filled).includes(job().phone));
  assert.equal((await call('POST', `${path}/close`, post)).status, 200);
  assert.equal((await env.DB.prepare('SELECT phone FROM jobs WHERE id = ?').bind(post.id).first()).phone, '');
  assert.equal((await call('POST', `${path}/withdraw`, { worker: first.worker })).status, 200);
  assert.deepEqual(await near(), [], 'Enough people overrides automatic reopening');
  assert.equal((await mine()).contacts[0].phone, winner.phone);
});

test('a group can give back all its places without disturbing another booking or a later rebooking', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ when: 'tomorrow' }));
  const path = `/api/jobs/${post.id}`;
  const request = (action, body) => call('POST', `${path}/${action}`, body);
  const owner = async () => (await call('POST', '/api/mine', { items: [post] })).body.jobs[0];
  const leader = claim({ places: 2 });
  const other = claim({ name: 'Rani', phone: '8000000002' });
  for (const worker of [leader, other]) assert.equal((await request('accept', worker)).status, 200);
  assert.equal((await request('withdraw', { worker: post.token, phone: leader.phone })).status, 404);
  assert.equal((await request('withdraw', { phone: leader.phone })).status, 400);
  assert.equal((await request('call')).status, 410);
  const key = { worker: leader.worker };
  for (let i = 0; i < 2; i++) assert.deepEqual((await request('withdraw', key)).body, { ok: true });
  assert.deepEqual((await request('receipt', key)).body, { error: 'withdrawn' });
  assert.deepEqual((await request('accept', leader)).body, { error: 'withdrawn' });
  const remaining = await owner();
  assert.deepEqual([remaining.status, remaining.accepted], ['open', 1]);
  assert.deepEqual(remaining.contacts, [{ name: other.name, phone: other.phone, places: 1 }]);
  assert.equal((await call('GET', path)).body.job.people, 2);
  assert.equal((await request('call')).body.phone, job().phone);
  const fresh = claim({ places: 2 });
  assert.equal((await request('accept', fresh)).status, 200);
  assert.equal((await request('withdraw', key)).status, 200);
  assert.equal((await owner()).accepted, 3);
  assert.equal((await request('receipt', { worker: fresh.worker })).body.places, 2);
});

test('Paid locks the group and the employer, not other workers; retries and stale Undo do not unlock it', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job());
  const path = `/api/jobs/${post.id}`;
  const request = (action, body) => call('POST', `${path}/${action}`, body);
  const owner = async () => (await call('POST', '/api/mine', { items: [post] })).body.jobs[0];
  const team = claim({ places: 2 });
  const other = claim({ phone: '8000000002' });
  for (const w of [team, other]) await request('accept', w);
  const mark = (paid, paymentVersion, worker = team.worker) => request('payment', { worker, paid, paymentVersion });
  assert.equal((await mark(true, 0, post.token)).status, 404);
  assert.equal((await mark('true', 0)).status, 400);
  assert.equal((await mark(true, -1)).status, 400);
  const paid = await mark(true, 0);
  assert.deepEqual([paid.status, paid.body.paid, paid.body.paymentVersion], [200, true, 1]);
  assert.deepEqual((await mark(true, 0)).body, paid.body);
  assert.deepEqual((await request('receipt', team)).body, paid.body);
  assert.equal((await request('receipt', other)).body.paid, false);
  for (const [action, body] of [['withdraw', team], ['cancel', { ...post, accepted: 3 }], ['delete', post]]) {
    const blocked = await request(action, body);
    assert.deepEqual([blocked.status, blocked.body], [409, { error: 'paymentLocked' }]);
  }
  const locked = await owner();
  assert.deepEqual([locked.paymentLocked, locked.accepted, locked.contacts.length], [true, 3, 2]);
  assert.ok(locked.contacts.every(c => !('paid' in c || 'paymentVersion' in c)));
  assert.equal((await request('withdraw', other)).status, 200);
  assert.equal((await mark(true, 0, other.worker)).body.error, 'withdrawn');
  const { job: publicJob } = (await call('GET', path)).body;
  assert.equal(publicJob.people, 1);
  assert.doesNotMatch(JSON.stringify(publicJob), /payment|paid|worker/i);
  assert.equal((await request('close', post)).status, 200);
  assert.equal((await request('cancel', { ...post, accepted: 2 })).body.error, 'paymentLocked');
  assert.equal((await mark(false, 1)).body.paid, false);
  assert.equal((await mark(true, 2)).body.paymentVersion, 3);
  const late = await mark(false, 1);
  assert.deepEqual([late.status, late.body.error, late.body.paid, late.body.paymentVersion], [409, 'paymentChanged', true, 3]);
  assert.equal((await request('withdraw', team)).body.error, 'paymentLocked');
  assert.equal((await mark(false, 3)).body.paid, false);
  assert.ok(!(await owner()).paymentLocked);
  assert.equal((await request('withdraw', team)).status, 200);
  assert.equal((await owner()).accepted, 0);
});

test('only the last paid booking being undone allows the employer to cancel', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ when: 'tomorrow' }));
  const action = (name, data) => call('POST', `/api/jobs/${post.id}/${name}`, data);
  const bookings = [claim(), claim({ phone: '8000000002' })];
  const set = (w, paid) => action('payment', { worker: w.worker, paid, paymentVersion: paid ? 0 : 1 });
  for (const w of bookings) {
    await action('accept', w);
    assert.equal((await set(w, true)).status, 200);
  }
  assert.equal((await set(bookings[0], false)).status, 200);
  const cancel = () => action('cancel', { token: post.token, accepted: 2 });
  assert.equal((await cancel()).body.error, 'paymentLocked');
  assert.equal((await set(bookings[1], false)).status, 200);
  assert.equal((await cancel()).status, 200);
  assert.equal((await set(bookings[1], true)).body.error, 'cancelled');
});

test('payment and cancellation cannot both win a race', async () => {
  for (const action of ['cancel', 'withdraw']) {
    const { call } = setup();
    const { body: post } = await call('POST', '/api/jobs', job({ people: 1 }));
    const data = claim();
    const request = (name, body) => call('POST', `/api/jobs/${post.id}/${name}`, body);
    await request('accept', data);
    const [payment, cancellation] = await Promise.all([
      request('payment', { worker: data.worker, paid: true, paymentVersion: 0 }),
      request(action, action === 'cancel' ? { ...post, accepted: 1 } : data),
    ]);
    const receipt = await request('receipt', data);
    if (payment.status === 200) {
      assert.equal(cancellation.body.error, 'paymentLocked');
      assert.equal(receipt.body.paid, true);
    } else {
      assert.equal(cancellation.status, 200);
      assert.equal(payment.body.error, action === 'cancel' ? 'cancelled' : 'withdrawn');
      assert.ok(!receipt.body.paid);
    }
  }
});

test('payment and Undo still work after the first day but never extend cancellation', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ days: 3 }));
  const worker = claim();
  const request = (name, body, n) => call('POST', `/api/jobs/${post.id}/${name}`, body, { now: NOW + n * DAY });
  await request('accept', worker, 0);
  const paid = { worker: worker.worker, paid: true, paymentVersion: 0 };
  assert.equal((await request('payment', paid, 1)).body.paid, true);
  assert.equal((await request('payment', { ...paid, paid: false, paymentVersion: 1 }, 2)).body.paid, false);
  assert.equal((await request('withdraw', worker, 2)).body.error, 'tooLate');
  assert.equal((await request('cancel', { ...post, accepted: 1 }, 2)).body.error, 'tooLate');
  assert.equal((await request('payment', paid, 3)).status, 404);
});

test('withdrawal never reopens manually closed, legacy filled or reported work', async () => {
  for (const state of ['closed', 'legacy', 'reported']) {
    const { call, env } = setup();
    const { body: post } = await call('POST', '/api/jobs', job({ people: state === 'closed' ? 2 : 1 }));
    const path = `/api/jobs/${post.id}`;
    const worker = claim();
    await call('POST', `${path}/accept`, worker);
    if (state === 'closed') await call('POST', `${path}/close`, post);
    if (state === 'legacy') env.DB.db.exec("UPDATE jobs SET status = 'filled', phone = ''");
    if (state === 'reported') {
      for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) await call('POST', `${path}/report`, {}, { ip });
    }
    const result = await call('POST', `${path}/withdraw`, { worker: worker.worker });
    assert.equal(result.status, state === 'reported' ? 410 : 200, state);
    assert.equal((await call('POST', `${path}/call`)).status, 410);
    assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs, []);
    assert.equal((await env.DB.prepare('SELECT phone FROM jobs').first()).phone, '');
  }
});

test('only the owner can delete an unbooked post and delayed retries cannot restore it', async () => {
  const { call, env } = setup();
  const data = job({ id: crypto.randomUUID(), token: crypto.randomUUID() });
  const { body: post } = await call('POST', '/api/jobs', data);
  const path = `/api/jobs/${post.id}`;
  const { worker } = claim();
  await call('POST', `${path}/report`, {});
  await call('POST', `${path}/accept`, claim({ worker }));
  assert.equal((await call('POST', `${path}/delete`, { token: worker })).status, 404);
  assert.equal((await call('POST', `${path}/delete`, post)).body.error, 'bookingsChanged');
  await call('POST', `${path}/withdraw`, { worker });
  assert.equal((await call('POST', `${path}/delete`, { token: worker })).status, 404);
  for (let i = 0; i < 2; i++) assert.deepEqual((await call('POST', `${path}/delete`, post)).body, { ok: true });
  assert.equal((await call('POST', '/api/jobs', data)).status, 409);
  assert.equal((await call('POST', `${path}/accept`, claim())).status, 410);
  assert.equal((await call('GET', path)).body.error, 'cancelled');
  assert.equal((await call('POST', `${path}/receipt`, { worker })).body.error, 'cancelled');
  assert.deepEqual((await call('POST', '/api/mine', { items: [post] })).body, { jobs: [], deleted: [post.id] });
  assert.deepEqual((await call('POST', '/api/mine', { items: [{ id: post.id, token: worker }] })).body.deleted, []);
  for (const table of ['jobs', 'acceptances', 'acceptance_contacts', 'reports']) {
    assert.equal((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0, table);
  }
  await call('POST', '/api/mine', { items: [] }, { now: NOW + DAY });
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM deleted_posts').first()).n, 0);
});

test('a simultaneous acceptance and deletion cannot both succeed', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job());
  const path = `/api/jobs/${post.id}`;
  const worker = claim();
  const [accepted, deleted] = await Promise.all([
    call('POST', `${path}/accept`, worker), call('POST', `${path}/delete`, post),
  ]);
  const receipt = await call('POST', `${path}/receipt`, { worker: worker.worker });
  assert.deepEqual([accepted.status, deleted.status, receipt.status],
    deleted.status === 200 ? [410, 200, 410] : [200, 409, 200]);
});

test('cancelling booked work verifies the current count and leaves only private cancellation receipts', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ days: 3, when: 'tomorrow' }));
  const path = `/api/jobs/${post.id}`;
  const action = (name, body, options) => call('POST', `${path}/${name}`, body, options);
  const workers = [claim({ places: 2 }), claim({ phone: '8000000002' })];
  for (const w of workers) await action('accept', w);
  assert.equal((await action('cancel', { token: workers[0].worker, accepted: 3 })).status, 404);
  assert.equal((await action('cancel', post)).status, 400);
  assert.equal((await action('cancel', { ...post, accepted: 2 })).body.error, 'bookingsChanged');
  assert.equal((await action('close', post)).status, 200);
  for (let i = 0; i < 2; i++) assert.deepEqual((await action('cancel', { ...post, accepted: 3 })).body, { ok: true });
  for (const w of workers) {
    assert.deepEqual((await action('receipt', { worker: w.worker }, { now: NOW + 2 * DAY })).body,
      { day: '2026-06-11', days: 3, work: 'paint', pay: 900, places: w.places || 1, cancelled: true });
    assert.equal((await action('withdraw', { worker: w.worker })).body.error, 'cancelled');
    assert.equal((await action('accept', w)).body.error, 'cancelled');
  }
  assert.equal((await action('receipt', { worker: post.token })).status, 404);
  assert.equal((await action('call')).body.error, 'cancelled');
  assert.equal((await call('GET', path)).body.error, 'cancelled');
  assert.equal((await action('delete', post)).status, 409);
  const [own] = (await call('POST', '/api/mine', { items: [post] })).body.jobs;
  assert.deepEqual([own.status, own.contacts], ['cancelled', []]);
  assert.deepEqual(await env.DB.prepare('SELECT phone, lat, lon FROM jobs').first(), { phone: '', lat: 0, lon: 0 });
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM acceptance_contacts').first()).n, 0);
  assert.equal((await action('receipt', workers[0], { now: NOW + 4 * DAY })).status, 404);
});

test('the first midnight after work starts in India closes all three actions, not the remaining work days', async () => {
  const midnight = Date.UTC(2026, 5, 10, 18, 30);
  for (const name of ['withdraw', 'delete', 'cancel']) {
    for (const now of [midnight - 1, midnight]) {
      const { call } = setup();
      const { body: post } = await call('POST', '/api/jobs', job({ people: 1, days: 3 }));
      const worker = claim();
      const path = `/api/jobs/${post.id}`;
      if (name !== 'delete') await call('POST', `${path}/accept`, worker);
      const body = name === 'withdraw' ? { worker: worker.worker } : { ...post, accepted: 1 };
      const result = await call('POST', `${path}/${name}`, body, { now });
      if (now < midnight) {
        assert.deepEqual(result.body, { ok: true }, name);
      } else {
        assert.deepEqual([result.status, result.body.error], [409, 'tooLate'], name);
        const [own] = (await call('POST', '/api/mine', { items: [post] }, { now })).body.jobs;
        assert.equal(own.contacts.length, name === 'delete' ? 0 : 1);
        assert.equal((await call('GET', path, undefined, { now })).status, 410);
      }
    }
  }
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
    [job({ days: 0 }), 'bad'],
    [job({ days: 31 }), 'bad'],
    [job({ days: 1.5 }), 'bad'],
    [job({ days: '2' }), 'bad'],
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

test('posts, calls and accepts have no per-visitor or per-phone limits, and My posts covers 50 posts', async () => {
  const { call } = setup();
  const posts = [];
  for (let i = 0; i < MAX_MINE; i++) {
    const post = await call('POST', '/api/jobs', job({ id: crypto.randomUUID(), token: crypto.randomUUID(), people: 10 }));
    assert.equal(post.status, 201, `post ${i + 1}`);
    posts.push(post.body);
  }
  for (let i = 0; i < 60; i++) assert.equal((await call('POST', `/api/jobs/${posts[0].id}/call`)).status, 200);
  for (let i = 0; i < 10; i++) {
    assert.equal((await call('POST', `/api/jobs/${posts[i % 5].id}/accept`, claim({ phone: `80000000${10 + i}` }))).status, 200);
  }
  const mine = await call('POST', '/api/mine', { items: posts });
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.jobs.map((j) => j.id), posts.map((p) => p.id));
  assert.equal(mine.body.jobs[0].calls, 60);
  assert.deepEqual(mine.body.jobs.slice(0, 6).map((j) => j.contacts.length), [2, 2, 2, 2, 2, 0]);
  assert.equal((await call('POST', '/api/mine', { items: [...posts, posts[0]] })).status, 400, 'more than 50');
});

test('work can run for several days: listed only before it starts, kept for its workers until it ends', async () => {
  const { call, env } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ days: 3, when: 'tomorrow' }));
  const later = (n) => ({ now: NOW + n * DAY });
  const list = async (options) => (await call('GET', '/api/jobs?lat=17.49&lon=78.42', undefined, options)).body.jobs;
  const mine = async (options) => (await call('POST', '/api/mine', { items: [post] }, options)).body.jobs;
  assert.deepEqual((await list()).map((j) => [j.days, j.when]), [[3, 'tomorrow']]);
  const worker = claim();
  assert.deepEqual((await call('POST', `/api/jobs/${post.id}/accept`, worker)).body, { ok: true, day: '2026-06-11', days: 3, places: 1 });
  assert.equal((await env.DB.prepare('SELECT end_day FROM jobs').first()).end_day, '2026-06-13');

  assert.deepEqual((await list(later(1))).map((j) => j.when), ['today']);
  assert.equal((await call('POST', `/api/jobs/${post.id}/call`, undefined, later(1))).status, 200);
  for (const n of [2, 3]) {
    assert.deepEqual(await list(later(n)), [], `day ${n}: started work is not offered`);
    assert.equal((await call('GET', `/api/jobs/${post.id}`, undefined, later(n))).status, 410);
    assert.equal((await call('POST', `/api/jobs/${post.id}/call`, undefined, later(n))).status, 410);
    assert.equal((await call('POST', `/api/jobs/${post.id}/accept`, claim({ phone: '8000000009' }), later(n))).status, 410);
    const receipt = await call('POST', `/api/jobs/${post.id}/receipt`, { worker: worker.worker }, later(n));
    assert.deepEqual([receipt.status, receipt.body.day, receipt.body.days], [200, '2026-06-11', 3]);
    const [own] = await mine(later(n));
    assert.deepEqual([own.when, own.day, own.days, own.contacts.length], ['ongoing', '2026-06-11', 3, 1]);
  }
  assert.equal((await env.DB.prepare('SELECT phone FROM jobs').first()).phone, '', 'employer number dropped once work starts');
  assert.equal((await call('POST', `/api/jobs/${post.id}/receipt`, { worker: worker.worker }, later(4))).status, 404);
  assert.deepEqual(await mine(later(4)), []);
  for (const table of ['jobs', 'acceptances', 'acceptance_contacts']) {
    assert.equal((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0, table);
  }
});

test('a group leader can take several places at once, but never more than are left', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ people: 5 }));
  const accept = (extra) => call('POST', `/api/jobs/${post.id}/accept`, claim(extra));
  for (const places of [0, 11, 1.5, '2']) assert.equal((await accept({ places })).status, 400, String(places));
  const leader = claim({ places: 3 });
  assert.deepEqual((await call('POST', `/api/jobs/${post.id}/accept`, leader)).body, { ok: true, day: '2026-06-10', days: 1, places: 3 });
  assert.deepEqual((await call('POST', `/api/jobs/${post.id}/accept`, { ...leader, places: 1 })).body.places, 3, 'retry keeps the group');
  assert.equal((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs[0].people, 2);
  const tooMany = await accept({ phone: '8000000002', places: 3 });
  assert.deepEqual([tooMany.status, tooMany.body], [409, { error: 'fewer', left: 2 }]);
  assert.equal((await accept({ phone: '8000000002', places: 2 })).status, 200);
  assert.deepEqual((await call('GET', '/api/jobs?lat=17.49&lon=78.42')).body.jobs, []);
  assert.equal((await accept({ phone: '8000000003' })).status, 410);
  const [own] = (await call('POST', '/api/mine', { items: [post] })).body.jobs;
  assert.deepEqual([own.accepted, own.status], [5, 'filled']);
  assert.deepEqual(own.contacts.map((c) => c.places), [3, 2]);
});

test('a shared link opens one job while places are left', async () => {
  const { call } = setup();
  const { body: post } = await call('POST', '/api/jobs', job({ people: 1, days: 2 }));
  const one = await call('GET', `/api/jobs/${post.id}`);
  assert.equal(one.headers.get('cache-control'), 'no-store');
  assert.deepEqual(one.body, { job: { id: post.id, work: 'paint', people: 1, pay: 900, days: 2, lat: 17.485, lon: 78.414, when: 'today' } });
  assert.ok(!JSON.stringify(one.body).includes(job().phone));
  assert.equal((await call('POST', `/api/jobs/${post.id}`, {})).status, 405);
  assert.equal((await call('GET', '/api/jobs/x')).status, 404);
  assert.equal((await call('GET', '/api/jobs/nosuchjob')).status, 410);
  await call('POST', `/api/jobs/${post.id}/accept`, claim());
  assert.deepEqual((await call('GET', `/api/jobs/${post.id}`)).body, { error: 'gone' });
});

test('databases from the previous release gain days and group places without losing work', async () => {
  const { call, env } = setup();
  const token = crypto.randomUUID();
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  env.DB.db.exec(`CREATE TABLE jobs(
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, work TEXT NOT NULL, people INTEGER NOT NULL,
    pay INTEGER NOT NULL, day TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, phone TEXT NOT NULL,
    lang TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
    CREATE TABLE acceptances(job_id TEXT NOT NULL, worker TEXT NOT NULL, PRIMARY KEY(job_id, worker));
    INSERT INTO jobs(id, token_hash, work, people, pay, day, lat, lon, phone, lang, created_at)
      VALUES('oldjob01', '${hash}', 'paint', 2, 800, '2026-06-10', 17.485, 78.414, '9876543210', 'te', 0);
    INSERT INTO acceptances VALUES('oldjob01', 'old-worker');`);
  const signIn = adminClient(env);
  assert.deepEqual((await (await signIn()).json()).users, []);
  const near = await call('GET', '/api/jobs?lat=17.49&lon=78.42');
  assert.deepEqual(near.body.jobs.map((j) => [j.id, j.people, j.days]), [['oldjob01', 1, 1]]);
  const row = await env.DB.prepare("SELECT days, end_day FROM jobs WHERE id = 'oldjob01'").first();
  assert.deepEqual(row, { days: 1, end_day: '2026-06-10' });
  assert.equal((await call('POST', '/api/jobs/oldjob01/accept', claim({ places: 2 }))).body.error, 'fewer');
  assert.equal((await call('POST', '/api/jobs/oldjob01/accept', claim())).status, 200);
  env.DB = Object.create(env.DB);
  const [own] = (await call('POST', '/api/mine', { items: [{ id: 'oldjob01', token }] })).body.jobs;
  assert.deepEqual([own.accepted, own.status, own.days, own.contacts.length], [2, 'filled', 1, 1]);
});

test('reports config and survives a missing database binding', async () => {
  const { call, env } = setup();
  env.HELP_PHONE = '+91 98480 22338';
  const config = (await call('GET', '/api/config')).body;
  assert.equal(config.help, '9848022338');
  const key = Buffer.from(config.push, 'base64url');
  assert.deepEqual([key.length, key[0]], [65, 4], 'uncompressed P-256 public key');
  assert.equal((await call('GET', '/api/config')).body.push, config.push, 'kept in the database');
  env.DB = Object.create(env.DB);
  assert.equal((await call('GET', '/api/config')).body.push, config.push, 'same key after a restart');
  delete env.DB;
  assert.deepEqual((await call('GET', '/api/config')).body, { help: '9848022338', push: '' });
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

test('place search and reverse lookup validate input and round coordinates before geocoding', async () => {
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
});

test('a shared network can keep searching and moving the pin after 300 lookups in one day', async () => {
  const { call, env } = setup();
  const place = { name: 'Uppal', ...HYD };
  env.GEOCODER = async () => [place];
  for (let i = 0; i < 300; i++) {
    assert.equal((await call('GET', '/api/place?q=Uppal')).status, 200);
  }
  for (const query of ['q=Uppal', 'lat=17.485&lon=78.414']) {
    const result = await call('GET', `/api/place?${query}`);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.places, [place]);
  }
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

async function pushReceiver() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
  const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), data));
  const text = (s) => new TextEncoder().encode(s);
  // Decrypts an aes128gcm Web Push body the way a browser does (RFC 8188 header, RFC 8291 keys).
  async function open(body) {
    const salt = body.slice(0, 16);
    assert.equal(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096);
    const sender = body.slice(21, 21 + body[20]);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH',
      public: await crypto.subtle.importKey('raw', sender, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, keys.privateKey, 256));
    const ikm = await hmac(await hmac(auth, shared), new Uint8Array([...text('WebPush: info\0'), ...raw, ...sender, 1]));
    const prk = await hmac(salt, ikm);
    const cek = (await hmac(prk, text('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
    const iv = (await hmac(prk, text('Content-Encoding: nonce\0\x01'))).slice(0, 12);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv },
      await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), body.slice(21 + body[20])));
    assert.equal(plain.at(-1), 2, 'last-record delimiter');
    return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
  }
  return { keys: { p256dh: b64(raw), auth: b64(auth) }, open };
}

test('work alerts reach nearby subscribers only, encrypted and signed, and dead subscriptions are dropped', async (t) => {
  const { call, env, settle } = setup();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const sent = [];
  const replies = new Map();
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), init });
    return new Response(null, { status: replies.get(String(url)) ?? 201 });
  };
  const near = await pushReceiver();
  const far = await pushReceiver();
  const poster = await pushReceiver();
  const endpoint = (name) => `https://fcm.googleapis.com/fcm/send/${name}`;
  const subscribe = (receiver, name, extra = {}) =>
    call('POST', '/api/alerts', { endpoint: endpoint(name), keys: receiver.keys, lat: 17.51, lon: 78.42, lang: 'te', ...extra });

  for (const [extra, error] of [
    [{ endpoint: 'http://fcm.googleapis.com/fcm/send/a' }, 'bad'],
    [{ endpoint: 'https://fcm.googleapis.com.evil.example/a' }, 'bad'],
    [{ endpoint: 'https://evilfcm.googleapis.com/a' }, 'bad'],
    [{ endpoint: 'https://fcm.googleapis.com:8443/a' }, 'bad'],
    [{ endpoint: 'https://localhost/a' }, 'bad'],
    [{ keys: { ...near.keys, auth: 'AAAA' } }, 'bad'],
    [{ keys: { ...near.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }, 'bad'],
    [{ lang: 'fr' }, 'bad'],
    [{ lat: 51.5, lon: -0.12 }, 'where'],
  ]) {
    const refused = await subscribe(near, 'x', extra);
    assert.deepEqual([refused.status, refused.body], [400, { error }], JSON.stringify(extra));
  }
  for (const host of ['updates.push.services.mozilla.com', 'wns2-pn1p.notify.windows.com', 'web.push.apple.com']) {
    assert.equal((await subscribe(near, 'x', { endpoint: `https://${host}/x` })).status, 200, host);
    assert.equal((await call('POST', '/api/alerts/off', { endpoint: `https://${host}/x` })).status, 200);
  }
  assert.deepEqual((await subscribe(near, 'near')).body, { ok: true, until: '2026-07-10' });
  assert.equal((await subscribe(far, 'far', { lat: 18.0, lon: 78.42 })).status, 200, 'about 57 km away');
  assert.equal((await subscribe(poster, 'poster', { lang: 'en' })).status, 200);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM alerts').first()).n, 3);

  // Subscribers inside the bounding box but outside the circle cannot crowd out a nearby alert.
  env.DB.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
    INSERT INTO alerts SELECT 'corner' || i, 'https://example.invalid/', '', '', 17.28, 78.22, 'en', '2026-07-10', 0 FROM n`);
  const { body: post } = await call('POST', '/api/jobs', job({ days: 2, quiet: endpoint('poster') }));
  await settle();
  env.DB.db.exec("DELETE FROM alerts WHERE id LIKE 'corner%'");
  assert.deepEqual(sent.map((s) => s.url), [endpoint('near')]);
  const [{ init }] = sent;
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['content-encoding'], 'aes128gcm');
  assert.equal(init.headers.ttl, '21600');
  const message = await near.open(init.body);
  assert.deepEqual(message, { title: 'దగ్గరలో కొత్త పని', body: 'పెయింటింగ్ · 3 మంది · రోజుకు ₹900 · 2 రోజులు · ఈ రోజు · 3 కి.మీ.', job: post.id, lang: 'te' });

  const [, jwt, key] = init.headers.authorization.match(/^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/);
  assert.equal(key, (await call('GET', '/api/config')).body.push);
  const [head, claims, signature] = jwt.split('.');
  const publicKey = await crypto.subtle.importKey('raw', Buffer.from(key, 'base64url'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, Buffer.from(signature, 'base64url'), new TextEncoder().encode(`${head}.${claims}`)));
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(payload.aud, 'https://fcm.googleapis.com');
  assert.match(payload.sub, /^https:\/\//);
  assert.ok(payload.exp > Date.now() / 1000 && payload.exp <= Date.now() / 1000 + 86400);

  sent.length = 0;
  replies.set(endpoint('near'), 410);
  await call('POST', '/api/jobs', job({ work: 'farm', pay: 12500, when: 'tomorrow', people: 1, lang: 'hi' }));
  await settle();
  assert.deepEqual(sent.map((s) => s.url).sort(), [endpoint('near'), endpoint('poster')]);
  const english = await poster.open(sent.find((s) => s.url === endpoint('poster')).init.body);
  assert.equal(english.body, 'Farm work · 1 person · ₹12,500 a day · Tomorrow · 3 km');
  const left = (await env.DB.prepare('SELECT endpoint FROM alerts ORDER BY endpoint').all()).results.map((r) => r.endpoint);
  assert.deepEqual(left, [endpoint('far'), endpoint('poster')], 'gone subscription removed');

  sent.length = 0;
  await call('POST', '/api/jobs', job({ work: 'garden' }));
  await settle();
  assert.deepEqual(sent.map(s => s.url), [endpoint('poster')]);
  assert.match((await poster.open(sent[0].init.body)).body, /^Gardening · /);

  assert.deepEqual((await call('POST', '/api/alerts/off', { endpoint: endpoint('poster') })).body, { ok: true });
  await call('POST', '/api/alerts/off', {}, { now: NOW + 31 * DAY });
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM alerts').first()).n, 0, 'expired after 30 days');
});

test('push encryption matches the RFC 8291 example byte for byte', async () => {
  const b = (s) => Buffer.from(s, 'base64url');
  const asPublic = b('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const jwk = { kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    x: asPublic.subarray(1, 33).toString('base64url'), y: asPublic.subarray(33).toString('base64url') };
  const local = {
    privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
  };
  const sealed = await encryptPush(
    { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    new TextEncoder().encode('When I grow up, I want to be a watermelon'),
    { salt: b('DGv6ra1nlYgDCS1FRnbzlw'), local },
  );
  const header = b('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
  const ciphertext = b('8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ');
  assert.deepEqual(Buffer.from(sealed), Buffer.concat([header, ciphertext]));
  assert.equal(Buffer.from(sealed).toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg' +
    'Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    'the encrypted message in RFC 8291 section 5');
});
