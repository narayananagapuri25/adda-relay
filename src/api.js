// Adda Relay API. Runs as a Cloudflare Pages Function with a D1 database bound as DB.
export const WORK = ['paint', 'clean', 'move', 'build'];
export const PEOPLE = [1, 2, 3, 4, 5, 6, 8, 10];
export const MAX_PAY = 99_999;
export const LANGS = ['te', 'hi', 'en'];
export const LIMITS = { post: 5, call: 40, accept: 20, report: 10, mine: 60 };
export const RADIUS_KM = 10;
export const MAX_OPEN_PER_PHONE = 3;
export const HIDE_AT_REPORTS = 3;
const MAX_RESULTS = 30;
const MAX_BODY = 2000;
const DAY_MS = 86400000;
const IST_MS = 19800000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, work TEXT NOT NULL, people INTEGER NOT NULL,
    pay INTEGER NOT NULL, day TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, phone TEXT NOT NULL,
    lang TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS jobs_find ON jobs(status, day, lat)',
  'CREATE INDEX IF NOT EXISTS jobs_phone ON jobs(phone, status)',
  'CREATE INDEX IF NOT EXISTS jobs_day ON jobs(day)',
  'CREATE TABLE IF NOT EXISTS hits(key TEXT PRIMARY KEY, count INTEGER NOT NULL, day TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS hits_day ON hits(day)',
  'CREATE TABLE IF NOT EXISTS reports(job_id TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY(job_id, who))',
  'CREATE TABLE IF NOT EXISTS acceptances(job_id TEXT NOT NULL, worker TEXT NOT NULL, PRIMARY KEY(job_id, worker))',
];
const ready = new WeakMap();
const acceptedCount = '(SELECT COUNT(*) FROM acceptances WHERE job_id = jobs.id)';

class Problem extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);

async function sha256(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId(bytes) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) && !/^(\d)\1{9}$/.test(digits) ? digits : '';
}

const inIndia = (lat, lon) =>
  Number.isFinite(lat) && Number.isFinite(lon) && lat >= 6 && lat <= 37.5 && lon >= 68 && lon <= 97.5;

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

function setup(db) {
  let pending = ready.get(db);
  if (!pending) {
    pending = db.batch(SCHEMA.map((sql) => db.prepare(sql))).catch((error) => {
      ready.delete(db);
      throw error;
    });
    ready.set(db, pending);
  }
  return pending;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Problem(413, 'big');
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new Problem(400, 'bad');
}

async function visitor(request, env, today) {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  return sha256(`${env.SALT || 'adda-relay'}|${today}|${ip}`);
}

async function limit(db, action, who, today) {
  const row = await db
    .prepare(
      'INSERT INTO hits(key, count, day) VALUES(?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count',
    )
    .bind(`${action}:${who}`, today)
    .first();
  if (row.count > LIMITS[action]) throw new Problem(429, 'limit');
}

function cleanup(db, today) {
  return db.batch([
    db.prepare('DELETE FROM reports WHERE job_id IN (SELECT id FROM jobs WHERE day < ?)').bind(today),
    db.prepare('DELETE FROM acceptances WHERE job_id IN (SELECT id FROM jobs WHERE day < ?)').bind(today),
    db.prepare('DELETE FROM jobs WHERE day < ?').bind(today),
    db.prepare('DELETE FROM hits WHERE day < ?').bind(today),
  ]);
}

async function listJobs(db, url, today, tomorrow) {
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  const work = url.searchParams.get('work') || '';
  if (!inIndia(lat, lon)) throw new Problem(400, 'where');
  if (work && !WORK.includes(work)) throw new Problem(400, 'bad');
  const dLat = RADIUS_KM / 111.2;
  const dLon = RADIUS_KM / (111.2 * Math.cos((lat * Math.PI) / 180));
  const { results } = await db
    .prepare(
      `SELECT id, work, people - ${acceptedCount} AS people, pay, day, lat, lon FROM jobs
       WHERE status = 'open' AND day IN (?, ?) AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
       AND (? = '' OR work = ?) LIMIT 500`,
    )
    .bind(today, tomorrow, lat - dLat, lat + dLat, lon - dLon, lon + dLon, work, work)
    .all();
  const jobs = results
    .map((job) => ({ ...job, when: job.day === today ? 'today' : 'tomorrow', km: distanceKm(lat, lon, job.lat, job.lon) }))
    .filter((job) => job.km <= RADIUS_KM)
    .sort((a, b) => a.day.localeCompare(b.day) || a.km - b.km)
    .slice(0, MAX_RESULTS)
    .map(({ day, km, ...job }) => ({ ...job, km: Math.round(km * 10) / 10 }));
  return json({ jobs });
}

async function postJob(db, request, env, today, tomorrow, now) {
  const body = await readBody(request);
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  const phone = normalizePhone(body.phone);
  if (!WORK.includes(body.work) || !PEOPLE.includes(body.people)) throw new Problem(400, 'bad');
  if (!Number.isInteger(body.pay) || body.pay < 1 || body.pay > MAX_PAY) throw new Problem(400, 'badpay');
  if (!['today', 'tomorrow'].includes(body.when) || !LANGS.includes(body.lang)) throw new Problem(400, 'bad');
  if (body.consent !== true) throw new Problem(400, 'consent');
  if (!inIndia(lat, lon)) throw new Problem(400, 'where');
  if (!phone) throw new Problem(400, 'badphone');
  await limit(db, 'post', await visitor(request, env, today), today);
  const open = await db
    .prepare("SELECT COUNT(*) AS n FROM jobs WHERE phone = ? AND status = 'open' AND day >= ?")
    .bind(phone, today)
    .first();
  if (open.n >= MAX_OPEN_PER_PHONE) throw new Problem(429, 'limit');
  const id = randomId(9);
  const token = randomId(18);
  await db
    .prepare(
      'INSERT INTO jobs(id, token_hash, work, people, pay, day, lat, lon, phone, lang, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      id,
      await sha256(token),
      body.work,
      body.people,
      body.pay,
      body.when === 'today' ? today : tomorrow,
      Math.round(lat * 1000) / 1000,
      Math.round(lon * 1000) / 1000,
      phone,
      body.lang,
      now,
    )
    .run();
  return json({ id, token }, 201);
}

async function callJob(db, request, env, id, today) {
  await limit(db, 'call', await visitor(request, env, today), today);
  const row = await db
    .prepare("UPDATE jobs SET calls = calls + 1 WHERE id = ? AND status = 'open' AND day >= ? RETURNING phone")
    .bind(id, today)
    .first();
  if (!row) throw new Problem(410, 'gone');
  return json({ phone: row.phone });
}

async function acceptJob(db, request, env, id, today) {
  const { worker, agreed } = await readBody(request);
  if (agreed !== true) throw new Problem(400, 'consent');
  if (typeof worker !== 'string' || !/^[\w-]{24,64}$/.test(worker)) throw new Problem(400, 'bad');
  const key = await sha256(`${id}|${worker}`);
  await limit(db, 'accept', await visitor(request, env, today), today);

  // D1 runs a batch in one transaction. The last place and phone removal must commit together.
  const [, , receipt] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO acceptances(job_id, worker)
       SELECT id, ? FROM jobs WHERE id = ? AND status = 'open' AND day >= ? AND ${acceptedCount} < people`,
    ).bind(key, id, today),
    db.prepare(
      `UPDATE jobs SET status = 'filled', phone = ''
       WHERE id = ? AND status = 'open' AND ${acceptedCount} = people`,
    ).bind(id),
    db.prepare(
      `SELECT day FROM jobs JOIN acceptances ON job_id = jobs.id
       WHERE jobs.id = ? AND worker = ? AND day >= ? AND status IN ('open', 'filled')`,
    ).bind(id, key, today),
  ]);
  // A retry after a lost response returns the original reservation, even for the last place.
  if (!receipt.results.length) throw new Problem(410, 'gone');
  return json({ ok: true, day: receipt.results[0].day });
}

async function reportJob(db, request, env, id, today) {
  const who = await visitor(request, env, today);
  await limit(db, 'report', who, today);
  const job = await db.prepare('SELECT id FROM jobs WHERE id = ?').bind(id).first();
  if (!job) throw new Problem(404, 'notfound');
  const added = await db.prepare('INSERT OR IGNORE INTO reports(job_id, who) VALUES(?, ?)').bind(id, who).run();
  if (added.meta.changes) {
    await db
      .prepare(
        `UPDATE jobs SET reports = reports + 1,
         status = CASE WHEN status = 'open' AND reports + 1 >= ? THEN 'removed' ELSE status END WHERE id = ?`,
      )
      .bind(HIDE_AT_REPORTS, id)
      .run();
  }
  return json({ ok: true });
}

async function closeJob(db, request, id) {
  const { token } = await readBody(request);
  if (typeof token !== 'string' || !token) throw new Problem(400, 'bad');
  const job = await db
    .prepare('SELECT status FROM jobs WHERE id = ? AND token_hash = ?')
    .bind(id, await sha256(token))
    .first();
  if (!job) throw new Problem(404, 'notfound');
  if (job.status === 'open') {
    await db.prepare("UPDATE jobs SET status = 'filled', phone = '' WHERE id = ?").bind(id).run();
  }
  return json({ ok: true });
}

async function mine(db, request, env, today) {
  const { items } = await readBody(request);
  if (!Array.isArray(items) || items.length > 10) throw new Problem(400, 'bad');
  await limit(db, 'mine', await visitor(request, env, today), today);
  const jobs = [];
  for (const item of items) {
    if (typeof item?.id !== 'string' || typeof item?.token !== 'string') continue;
    const job = await db
      .prepare(`SELECT id, work, people, ${acceptedCount} AS accepted, pay, day, calls, status
                FROM jobs WHERE id = ? AND token_hash = ?`)
      .bind(item.id, await sha256(item.token))
      .first();
    if (job) {
      const { day, ...rest } = job;
      jobs.push({ ...rest, when: day === today ? 'today' : day > today ? 'tomorrow' : 'past' });
    }
  }
  return json({ jobs });
}

export async function handle(request, env, now = Date.now()) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (path === '/api/config') {
      if (request.method !== 'GET') throw new Problem(405, 'method');
      return json({ help: normalizePhone(env.HELP_PHONE) });
    }
    if (!env.DB) throw new Problem(503, 'setup');
    const db = env.DB;
    const today = istDay(now);
    const tomorrow = istDay(now + DAY_MS);
    await setup(db);
    if (request.method === 'POST') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) throw new Problem(403, 'origin');
      await cleanup(db, today);
    }
    if (path === '/api/jobs') {
      if (request.method === 'GET') return await listJobs(db, url, today, tomorrow);
      if (request.method === 'POST') return await postJob(db, request, env, today, tomorrow, now);
      throw new Problem(405, 'method');
    }
    if (path === '/api/mine') {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      return await mine(db, request, env, today);
    }
    const match = path.match(/^\/api\/jobs\/([\w-]{6,40})\/(call|accept|report|close)$/);
    if (match) {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      const [, id, action] = match;
      if (action === 'call') return await callJob(db, request, env, id, today);
      if (action === 'accept') return await acceptJob(db, request, env, id, today);
      if (action === 'report') return await reportJob(db, request, env, id, today);
      return await closeJob(db, request, id);
    }
    throw new Problem(404, 'notfound');
  } catch (error) {
    if (error instanceof Problem) return json({ error: error.message }, error.status);
    console.error('API failure', error);
    return json({ error: 'oops' }, 500);
  }
}
