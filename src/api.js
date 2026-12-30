// Adda Relay API. Runs as a Cloudflare Pages Function with a D1 database bound as DB.
export const WORK = ['paint', 'clean', 'move', 'build'];
export const PEOPLE = [1, 2, 3, 4, 5, 6, 8, 10];
export const MAX_PAY = 99_999;
export const LANGS = ['te', 'hi', 'en'];
export const LIMITS = { post: 5, call: 40, accept: 20, receipt: 40, report: 10, mine: 60, place: 300 };
export const RADII_KM = [10, 25, 50];
export const RADIUS_KM = 25;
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
  // Existing reservations predate contact sharing and must not acquire contact details on retry.
  `CREATE TABLE IF NOT EXISTS acceptance_contacts(
    job_id TEXT NOT NULL, worker TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
    PRIMARY KEY(job_id, worker), UNIQUE(job_id, phone))`,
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
  if (typeof value !== 'string' || !/^\+?[\d ()-]+$/.test(value.trim())) return '';
  let digits = value.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) && !/^(\d)\1{9}$/.test(digits) ? digits : '';
}

function contactName(value) {
  if (typeof value !== 'string') throw new Problem(400, 'badname');
  const name = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!/^\p{L}[\p{L}\p{M} .'\u2019\u200c\u200d-]{0,59}$/u.test(name)) throw new Problem(400, 'badname');
  return name;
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
    db.prepare('DELETE FROM acceptance_contacts WHERE job_id IN (SELECT id FROM jobs WHERE day < ?)').bind(today),
    db.prepare('DELETE FROM acceptances WHERE job_id IN (SELECT id FROM jobs WHERE day < ?)').bind(today),
    db.prepare('DELETE FROM jobs WHERE day < ?').bind(today),
    db.prepare('DELETE FROM hits WHERE day < ?').bind(today),
  ]);
}

async function listJobs(db, url, today, tomorrow) {
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  const work = url.searchParams.get('work') || '';
  const radius = url.searchParams.has('km') ? Number(url.searchParams.get('km')) : RADIUS_KM;
  if (!inIndia(lat, lon)) throw new Problem(400, 'where');
  if (work && !WORK.includes(work)) throw new Problem(400, 'bad');
  if (!RADII_KM.includes(radius)) throw new Problem(400, 'bad');
  const dLat = radius / 111.2;
  const dLon = radius / (111.2 * Math.cos((lat * Math.PI) / 180));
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
    .filter((job) => job.km <= radius)
    .sort((a, b) => a.day.localeCompare(b.day) || a.km - b.km)
    .slice(0, MAX_RESULTS)
    .map(({ day, km, ...job }) => ({ ...job, km: Math.round(km * 10) / 10 }));
  return json({ jobs });
}

const GEO_AGENT = 'AddaRelay/1.0 (+https://github.com/narayananagapuri25/adda-relay)';
const GEO_CACHE_S = 7 * 86400;

function placeOf(lat, lon, parts) {
  const words = [...new Set(parts.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim().slice(0, 80)))];
  if (!words.length || !inIndia(lat, lon)) return null;
  return { name: words[0], area: words.slice(1, 3).join(', '), lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 };
}

async function getJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': GEO_AGENT, accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw new Error(`geocoder HTTP ${response.status}`);
  return response.json();
}

async function photon({ q, lat, lon }) {
  const url = q
    ? new URL('https://photon.komoot.io/api')
    : new URL('https://photon.komoot.io/reverse');
  if (q) {
    url.searchParams.set('q', q);
    url.searchParams.set('bbox', '68,6,97.5,37.5');
    url.searchParams.set('limit', '6');
  }
  if (lat !== undefined) {
    url.searchParams.set('lat', lat);
    url.searchParams.set('lon', lon);
  }
  if (!q) url.searchParams.set('limit', '1');
  const { features = [] } = await getJson(url);
  return features
    .filter((f) => f?.properties?.countrycode === 'IN')
    .map(({ geometry, properties: p }) =>
      placeOf(Number(geometry?.coordinates?.[1]), Number(geometry?.coordinates?.[0]), [
        p.name || p.street, p.district || p.locality, p.city || p.county, p.state,
      ]));
}

async function nominatim({ q, lat, lon }) {
  const url = new URL(`https://nominatim.openstreetmap.org/${q ? 'search' : 'reverse'}`);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  if (q) {
    url.searchParams.set('q', q);
    url.searchParams.set('countrycodes', 'in');
    url.searchParams.set('limit', '6');
  } else {
    url.searchParams.set('lat', lat);
    url.searchParams.set('lon', lon);
    url.searchParams.set('zoom', '16');
  }
  const found = await getJson(url);
  return (Array.isArray(found) ? found : [found])
    .filter((r) => r?.address?.country_code === 'in')
    .map((r) => {
      const a = r.address;
      return placeOf(Number(r.lat), Number(r.lon), [
        r.name || a.road || a.neighbourhood, a.suburb || a.neighbourhood || a.village, a.city || a.town || a.state_district, a.state,
      ]);
    });
}

// Free OpenStreetMap geocoders. Photon first; Nominatim only if it fails, at most one request per search.
async function geocodeOsm(query) {
  const key = new Request(`https://geocode.adda-relay.invalid/?${new URLSearchParams(query)}`);
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const hit = await cache?.match(key);
  if (hit) return hit.json();
  let places;
  try {
    places = await photon(query);
  } catch (error) {
    console.warn('Photon unavailable', String(error));
    places = await nominatim(query);
  }
  const seen = new Set();
  const list = places.filter((p) => p && !seen.has(p.name + '|' + p.area) && seen.add(p.name + '|' + p.area));
  await cache?.put(key, new Response(JSON.stringify(list), { headers: { 'cache-control': `public, max-age=${GEO_CACHE_S}` } }));
  return list;
}

async function findPlace(db, request, env, url, today) {
  const q = (url.searchParams.get('q') || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  const hasPoint = url.searchParams.has('lat') || url.searchParams.has('lon');
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  if (hasPoint && !inIndia(lat, lon)) throw new Problem(400, 'where');
  if (!q && !hasPoint) throw new Problem(400, 'bad');
  if (q && (q.length < 2 || q.length > 80)) throw new Problem(400, 'bad');
  await limit(db, 'place', await visitor(request, env, today), today);
  const query = q ? { q } : {};
  // Reverse lookups need ~100 m; search bias only needs ~10 km. Rounding also improves caching.
  if (hasPoint) Object.assign(query, q
    ? { lat: Math.round(lat * 10) / 10, lon: Math.round(lon * 10) / 10 }
    : { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 });
  let places;
  try {
    places = await (env.GEOCODER || geocodeOsm)(query);
  } catch (error) {
    console.warn('Place lookup failed', String(error));
    throw new Problem(503, 'noplace');
  }
  return new Response(JSON.stringify({ places: places.filter(Boolean).slice(0, 6) }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, max-age=86400' },
  });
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
  // New clients save these two independent random values before sending. Older clients get a server-issued pair.
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (body.id !== undefined || body.token !== undefined) {
    if (typeof body.id !== 'string' || typeof body.token !== 'string' ||
        !uuid.test(body.id) || !uuid.test(body.token) || body.id === body.token) throw new Problem(400, 'bad');
  }
  const id = body.id ?? randomId(9);
  const token = body.token ?? randomId(18);
  const hash = await sha256(token);
  const alreadyPosted = () => db.prepare('SELECT id FROM jobs WHERE id = ? AND token_hash = ?').bind(id, hash).first();
  if (body.id && await alreadyPosted()) return json({ id, token }, 201);
  await limit(db, 'post', await visitor(request, env, today), today);
  const created = await db
    .prepare(
      `INSERT INTO jobs(id, token_hash, work, people, pay, day, lat, lon, phone, lang, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM jobs WHERE phone = ? AND status = 'open' AND day >= ?) < ?
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      id,
      hash,
      body.work,
      body.people,
      body.pay,
      body.when === 'today' ? today : tomorrow,
      Math.round(lat * 1000) / 1000,
      Math.round(lon * 1000) / 1000,
      phone,
      body.lang,
      now,
      phone,
      today,
      MAX_OPEN_PER_PHONE,
    )
    .run();
  if (!created.meta.changes && !await alreadyPosted()) throw new Problem(429, 'limit');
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

function reservationKey(id, worker) {
  if (typeof worker !== 'string' || !/^[\w-]{24,64}$/.test(worker)) throw new Problem(400, 'bad');
  return sha256(`${id}|${worker}`);
}

async function acceptJob(db, request, env, id, today) {
  const body = await readBody(request);
  if (body.agreed !== true || body.share !== true) throw new Problem(400, 'consent');
  const key = await reservationKey(id, body.worker);
  const name = contactName(body.name);
  const phone = normalizePhone(body.phone);
  if (!phone) throw new Problem(400, 'badphone');
  await limit(db, 'accept', await visitor(request, env, today), today);

  // Only a new, available place may record a contact. D1 commits these statements together.
  const [, , , receipt] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO acceptance_contacts(job_id, worker, name, phone)
       SELECT id, ?, ?, ? FROM jobs
       WHERE id = ? AND status = 'open' AND day >= ? AND phone <> ? AND ${acceptedCount} < people
       AND NOT EXISTS (SELECT 1 FROM acceptances WHERE job_id = jobs.id AND worker = ?)`,
    ).bind(key, name, phone, id, today, phone, key),
    db.prepare(
      `INSERT OR IGNORE INTO acceptances(job_id, worker)
       SELECT job_id, worker FROM acceptance_contacts WHERE job_id = ? AND worker = ?`,
    ).bind(id, key),
    db.prepare(
      `UPDATE jobs SET status = 'filled', phone = ''
       WHERE id = ? AND status = 'open' AND ${acceptedCount} = people`,
    ).bind(id),
    db.prepare(
      `SELECT day, status, EXISTS(SELECT 1 FROM acceptances WHERE job_id = jobs.id AND worker = ?) AS reserved
       FROM jobs WHERE id = ? AND day >= ? AND status IN ('open', 'filled')`,
    ).bind(key, id, today),
  ]);
  const job = receipt.results[0];
  if (!job?.reserved) {
    if (job?.status === 'open') throw new Problem(409, 'unavailable');
    throw new Problem(410, 'gone');
  }
  return json({ ok: true, day: job.day });
}

async function readReceipt(db, request, env, id, today) {
  const { worker } = await readBody(request);
  const key = await reservationKey(id, worker);
  await limit(db, 'receipt', await visitor(request, env, today), today);
  const job = await db.prepare(
    `SELECT day, work, pay, lat, lon FROM jobs JOIN acceptances ON job_id = jobs.id
     WHERE jobs.id = ? AND worker = ? AND day >= ? AND status IN ('open', 'filled')`,
  ).bind(id, key, today).first();
  if (!job) throw new Problem(404, 'notfound');
  return json(job);
}

async function reportJob(db, request, env, id, today) {
  const who = await visitor(request, env, today);
  await limit(db, 'report', who, today);
  const job = await db.prepare('SELECT id FROM jobs WHERE id = ?').bind(id).first();
  if (!job) throw new Problem(404, 'notfound');
  const added = await db.prepare('INSERT OR IGNORE INTO reports(job_id, who) VALUES(?, ?)').bind(id, who).run();
  if (added.meta.changes) {
    await db.batch([
      db.prepare('UPDATE jobs SET reports = reports + 1 WHERE id = ?').bind(id),
      db.prepare("UPDATE jobs SET status = 'removed', phone = '' WHERE id = ? AND status = 'open' AND reports >= ?")
        .bind(id, HIDE_AT_REPORTS),
      db.prepare("DELETE FROM acceptance_contacts WHERE job_id IN (SELECT id FROM jobs WHERE id = ? AND status = 'removed')")
        .bind(id),
    ]);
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
    await db.prepare("UPDATE jobs SET status = 'filled', phone = '' WHERE id = ? AND status = 'open'").bind(id).run();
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
                FROM jobs WHERE id = ? AND token_hash = ? AND day >= ?`)
      .bind(item.id, await sha256(item.token), today)
      .first();
    if (job) {
      const { day, ...rest } = job;
      const contacts = job.accepted && job.status !== 'removed'
        ? (await db.prepare('SELECT name, phone FROM acceptance_contacts WHERE job_id = ?').bind(job.id).all()).results
        : [];
      jobs.push({ ...rest, contacts, when: day === today ? 'today' : 'tomorrow' });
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
    if (path === '/api/place') {
      if (request.method !== 'GET') throw new Problem(405, 'method');
      return await findPlace(db, request, env, url, today);
    }
    if (path === '/api/mine') {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      return await mine(db, request, env, today);
    }
    const match = path.match(/^\/api\/jobs\/([\w-]{6,40})\/(call|accept|receipt|report|close)$/);
    if (match) {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      const [, id, action] = match;
      if (action === 'call') return await callJob(db, request, env, id, today);
      if (action === 'accept') return await acceptJob(db, request, env, id, today);
      if (action === 'receipt') return await readReceipt(db, request, env, id, today);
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
