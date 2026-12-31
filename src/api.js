// Adda Relay API. Runs as a Cloudflare Pages Function with a D1 database bound as DB.
export const WORK = ['labour', 'build', 'mason', 'paint', 'farm', 'garden', 'move', 'clean', 'domestic', 'fix'];
export const PEOPLE = [1, 2, 3, 4, 5, 6, 8, 10];
export const MAX_PAY = 99_999;
export const MAX_DAYS = 30;
export const LANGS = ['te', 'hi', 'en'];
export const RADII_KM = [10, 25, 50];
export const RADIUS_KM = 25;
export const ALERT_KM = 25;
export const ALERT_DAYS = 30;
// The free Workers plan allows 50 outgoing requests per invocation.
export const MAX_ALERTS_PER_JOB = 40;
export const MAX_MINE = 50;
export const HIDE_AT_REPORTS = 3;
const MAX_RESULTS = 30;
const MAX_BODY = 2000;
const MAX_MINE_BODY = 6000;
const DAY_MS = 86400000;
const IST_MS = 19800000;
const PUSH_TTL_S = 21600;
const PUSH_CONTACT = 'https://github.com/narayananagapuri25/adda-relay';
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS profiles(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
    posted INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, work TEXT NOT NULL, people INTEGER NOT NULL,
    pay INTEGER NOT NULL, day TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, phone TEXT NOT NULL,
    lang TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, reports INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL,
    days INTEGER NOT NULL DEFAULT 1, end_day TEXT NOT NULL DEFAULT '', profile_id TEXT)`,
  'CREATE INDEX IF NOT EXISTS jobs_find ON jobs(status, day, lat)',
  'CREATE INDEX IF NOT EXISTS jobs_phone ON jobs(phone, status)',
  'CREATE INDEX IF NOT EXISTS jobs_day ON jobs(day)',
  // Prevent a delayed post retry from recreating a deleted job under its shared link.
  'CREATE TABLE IF NOT EXISTS deleted_posts(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, end_day TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS deleted_posts_end ON deleted_posts(end_day)',
  // Keep cleanup compatible with daily counters left by older deployments.
  'CREATE TABLE IF NOT EXISTS hits(key TEXT PRIMARY KEY, count INTEGER NOT NULL, day TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS hits_day ON hits(day)',
  'CREATE TABLE IF NOT EXISTS reports(job_id TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY(job_id, who))',
  `CREATE TABLE IF NOT EXISTS acceptances(
    job_id TEXT NOT NULL, worker TEXT NOT NULL, places INTEGER NOT NULL DEFAULT 1,
    paid INTEGER NOT NULL DEFAULT 0, payment_version INTEGER NOT NULL DEFAULT 0, profile_id TEXT,
    PRIMARY KEY(job_id, worker))`,
  // Existing reservations predate contact sharing and must not acquire contact details on retry.
  `CREATE TABLE IF NOT EXISTS acceptance_contacts(
    job_id TEXT NOT NULL, worker TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
    PRIMARY KEY(job_id, worker), UNIQUE(job_id, phone))`,
  'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS alerts(
    id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
    lat REAL NOT NULL, lon REAL NOT NULL, lang TEXT NOT NULL, until TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS alerts_find ON alerts(lat, lon)',
  'CREATE INDEX IF NOT EXISTS alerts_until ON alerts(until)',
];
// Columns added after the first release. Older databases get them on first use.
const COLUMNS = [
  ['jobs', 'days', 'INTEGER NOT NULL DEFAULT 1'],
  ['jobs', 'end_day', "TEXT NOT NULL DEFAULT ''"],
  // A phone number is not proof of ownership. Never backfill these links from old contacts.
  ['jobs', 'profile_id', 'TEXT'],
  ['acceptances', 'profile_id', 'TEXT'],
  ['acceptances', 'places', 'INTEGER NOT NULL DEFAULT 1'],
  ['acceptances', 'paid', 'INTEGER NOT NULL DEFAULT 0'],
  ['acceptances', 'payment_version', 'INTEGER NOT NULL DEFAULT 0'],
];
const AFTER_COLUMNS = [
  'CREATE INDEX IF NOT EXISTS jobs_end ON jobs(end_day)',
  'CREATE INDEX IF NOT EXISTS jobs_status_end ON jobs(status, end_day)',
  'CREATE INDEX IF NOT EXISTS jobs_profile ON jobs(profile_id) WHERE profile_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS acceptances_profile ON acceptances(profile_id) WHERE profile_id IS NOT NULL',
  "UPDATE jobs SET end_day = day WHERE end_day = ''",
];
const ready = new WeakMap();
const vapidKeys = new WeakMap();
const acceptedCount = '(SELECT COALESCE(SUM(places), 0) FROM acceptances WHERE job_id = jobs.id)';
const paymentLocked = 'EXISTS (SELECT 1 FROM acceptances WHERE job_id = jobs.id AND places > 0 AND paid = 1)';
// 'full' is reversible. 'filled' means the employer stopped hiring or an older release erased the number.
const activeStates = "('open', 'full', 'filled')";

export const WORK_TEXT = {
  labour: ['రోజు కూలి పని', 'दिहाड़ी मज़दूरी', 'Daily labour'],
  build: ['నిర్మాణ పని', 'निर्माण में मदद', 'Building helper'],
  mason: ['తాపీ మేస్త్రీ', 'राजमिस्त्री', 'Mason'],
  paint: ['పెయింటింగ్', 'पुताई', 'Painting'],
  farm: ['వ్యవసాయ పని', 'खेती का काम', 'Farm work'],
  garden: ['తోట పని', 'बागवानी', 'Gardening'],
  move: ['లోడింగ్, సామాను మోత', 'लोडिंग, सामान ढुलाई', 'Loading & moving'],
  clean: ['శుభ్రం చేయడం', 'सफ़ाई', 'Cleaning'],
  domestic: ['ఇంటి పని', 'घर का काम', 'House help'],
  fix: ['రిపేరు పని', 'मरम्मत का काम', 'Repair work'],
};

class Problem extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.extra = extra;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const untilIstMidnight = (ms) => DAY_MS - (ms + IST_MS) % DAY_MS;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const whenOf = (day, today) => (day === today ? 'today' : day > today ? 'tomorrow' : 'ongoing');
const utf8 = (text) => new TextEncoder().encode(text);

async function sha256(text) {
  const bytes = await crypto.subtle.digest('SHA-256', utf8(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const b64u = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fromB64u(text) {
  if (typeof text !== 'string' || !/^[\w-]+={0,2}$/.test(text)) return null;
  const plain = text.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Uint8Array.from(atob(plain + '='.repeat((4 - (plain.length % 4)) % 4)), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const randomId = (bytes) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));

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

export function adminConfigured({ ADDA_ADMIN_EMAIL: email, ADDA_ADMIN_PASSCODE: passcode }) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
    typeof passcode === 'string' && passcode.trim().length >= 16;
}

const inIndia = (lat, lon) =>
  Number.isFinite(lat) && Number.isFinite(lon) && lat >= 6 && lat <= 37.5 && lon >= 68 && lon <= 97.5;

const EARTH_KM = 6371;
// Apply the exact distance filter and ordering before limiting jobs or alerts.
const distanceSql = `${2 * EARTH_KM} * asin(sqrt(
  pow(sin(radians(lat - ?) / 2), 2) + cos(radians(?)) * cos(radians(lat)) * pow(sin(radians(lon - ?) / 2), 2)))`;

function box(lat, lon, km) {
  const rad = Math.PI / 180;
  const dLat = km / EARTH_KM / rad;
  const dLon = Math.asin(Math.sin(km / EARTH_KM) / Math.cos(lat * rad)) / rad;
  return [lat - dLat, lat + dLat, lon - dLon, lon + dLon];
}

export async function tableColumns(db) {
  const have = {};
  for (const table of new Set(COLUMNS.map(([t]) => t))) {
    const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
    have[table] = new Set(results.map((column) => column.name));
  }
  return have;
}

async function migrate(db) {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  const have = await tableColumns(db);
  for (const [table, column, type] of COLUMNS) {
    if (have[table].has(column)) continue;
    try {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
    } catch (error) {
      if (!/duplicate column/i.test(String(error?.message))) throw error;
    }
  }
  await db.batch(AFTER_COLUMNS.map((sql) => db.prepare(sql)));
}

function setup(db) {
  let pending = ready.get(db);
  if (!pending) {
    pending = migrate(db).catch((error) => {
      ready.delete(db);
      throw error;
    });
    ready.set(db, pending);
  }
  return pending;
}

async function readBody(request, max = MAX_BODY) {
  const text = await request.text();
  if (text.length > max) throw new Problem(413, 'big');
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {}
  throw new Problem(400, 'bad');
}

export async function visitor(request, env, today) {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  return sha256(`${env.SALT || 'adda-relay'}|${today}|${ip}`);
}

// Each side counts the job once, regardless of team size or payments. Use the same
// calculation for live reads and for folding expired work into lifetime totals.
function jobTotals(filter) {
  return `SELECT profile_id, SUM(post) AS posted, SUM(booking) AS accepted,
      SUM(CASE WHEN end_day < ? THEN booked ELSE 0 END) AS completed
    FROM (
      SELECT j.profile_id, j.end_day, 1 AS post, 0 AS booking,
             EXISTS (SELECT 1 FROM acceptances WHERE job_id = j.id AND places > 0) AS booked
      FROM jobs j WHERE j.profile_id IS NOT NULL AND j.status IN ${activeStates}
      UNION ALL
      SELECT a.profile_id, j.end_day, 0, 1, 1 FROM acceptances a JOIN jobs j ON j.id = a.job_id
      WHERE a.profile_id IS NOT NULL AND a.places > 0 AND j.status IN ${activeStates}
    ) ${filter} GROUP BY profile_id`;
}

export async function profileTotals(db, today, id) {
  const single = id !== undefined;
  const query = db.prepare(`SELECT ${single ? '' : 'p.name, p.phone,'}
      p.posted + COALESCE(t.posted, 0) AS posted, p.accepted + COALESCE(t.accepted, 0) AS accepted,
      p.completed + COALESCE(t.completed, 0) AS completed
    FROM profiles p LEFT JOIN (${jobTotals(single ? 'WHERE profile_id = ?' : '')}) t ON t.profile_id = p.id
    ${single ? 'WHERE p.id = ?' : 'ORDER BY p.name COLLATE NOCASE, p.phone'}`);
  const { results } = await (single ? query.bind(today, id, id) : query.bind(today)).all();
  return results.map(row => ({
    ...row, role: row.posted ? (row.accepted ? 'Both' : 'Job poster') : (row.accepted ? 'Job seeker' : 'New'),
  }));
}

function profileId(key) {
  if (typeof key !== 'string' || !uuid.test(key)) throw new Problem(400, 'bad');
  return sha256(`profile|${key}`);
}

async function profileRequest(db, request, today) {
  const body = await readBody(request);
  const id = await profileId(body.key);
  if (body.name !== undefined || body.phone !== undefined || body.consent !== undefined) {
    if (body.consent !== true) throw new Problem(400, 'consent');
    const phone = normalizePhone(body.phone);
    if (!phone) throw new Problem(400, 'badphone');
    const saved = await db.prepare(`INSERT INTO profiles(id, name, phone) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name WHERE phone = excluded.phone RETURNING id`)
      .bind(id, contactName(body.name), phone).first();
    if (!saved) throw new Problem(409, 'badphone');
    return json({ ok: true });
  }
  const [summary] = await profileTotals(db, today, id);
  if (!summary) throw new Problem(404, 'notfound');
  return json(summary);
}

async function jobProfile(db, key, phone) {
  if (key === undefined) return null; // Existing clients still have independent job keys.
  const id = await profileId(key);
  const known = await db.prepare('SELECT id FROM profiles WHERE id = ? AND phone = ?').bind(id, phone).first();
  if (!known) throw new Problem(403, 'notfound');
  return id;
}

function cleanup(db, today) {
  const ended = 'SELECT id FROM jobs WHERE end_day < ?';
  return db.batch([
    db.prepare(`UPDATE profiles SET posted = profiles.posted + t.posted,
        accepted = profiles.accepted + t.accepted, completed = profiles.completed + t.completed
      FROM (${jobTotals('WHERE end_day < ?')}) t WHERE profiles.id = t.profile_id`).bind(today, today),
    db.prepare(`DELETE FROM reports WHERE job_id IN (${ended})`).bind(today),
    db.prepare(`DELETE FROM acceptance_contacts WHERE job_id IN (${ended})`).bind(today),
    db.prepare(`DELETE FROM acceptances WHERE job_id IN (${ended})`).bind(today),
    db.prepare('DELETE FROM jobs WHERE end_day < ?').bind(today),
    db.prepare('DELETE FROM deleted_posts WHERE end_day < ?').bind(today),
    // A full job may reopen, but never past the first work day.
    db.prepare("UPDATE jobs SET phone = '' WHERE day < ? AND phone <> ''").bind(today),
    db.prepare('DELETE FROM hits WHERE day < ?').bind(today),
    db.prepare('DELETE FROM alerts WHERE until < ?').bind(today),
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
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT id, work, people - ${acceptedCount} AS people, pay, days, day, lat, lon, ${distanceSql} AS km FROM jobs
         WHERE status = 'open' AND day IN (?, ?) AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?
         AND (? = '' OR work = ?)
       ) WHERE people > 0 AND km <= ? ORDER BY day, km LIMIT ?`,
    )
    .bind(lat, lat, lon, today, tomorrow, ...box(lat, lon, radius), work, work, radius, MAX_RESULTS)
    .all();
  const jobs = results.map(({ day, km, ...job }) => ({ ...job, when: whenOf(day, today), km: Math.round(km * 10) / 10 }));
  return json({ jobs });
}

async function unavailableJob(db, id) {
  const cancelled = await db.prepare(
    `SELECT id FROM jobs WHERE id = ? AND status = 'cancelled'
     UNION ALL SELECT id FROM deleted_posts WHERE id = ?`,
  ).bind(id, id).first();
  return new Problem(410, cancelled ? 'cancelled' : 'gone');
}

async function getJob(db, id, today) {
  const job = await db
    .prepare(
      `SELECT id, work, people - ${acceptedCount} AS people, pay, days, day, lat, lon FROM jobs
       WHERE id = ? AND status = 'open' AND day >= ?`,
    )
    .bind(id, today)
    .first();
  if (!job || job.people < 1) throw await unavailableJob(db, id);
  const { day, ...rest } = job;
  return json({ job: { ...rest, when: whenOf(day, today) } });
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

async function findPlace(env, url) {
  const q = (url.searchParams.get('q') || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  const hasPoint = url.searchParams.has('lat') || url.searchParams.has('lon');
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  if (hasPoint && !inIndia(lat, lon)) throw new Problem(400, 'where');
  if (!q && !hasPoint) throw new Problem(400, 'bad');
  if (q && (q.length < 2 || q.length > 80)) throw new Problem(400, 'bad');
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

async function postJob(env, request, today, tomorrow, now, waitUntil) {
  const db = env.DB;
  const body = await readBody(request);
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  const phone = normalizePhone(body.phone);
  const days = body.days ?? 1;
  if (!WORK.includes(body.work) || !PEOPLE.includes(body.people)) throw new Problem(400, 'bad');
  if (!Number.isInteger(body.pay) || body.pay < 1 || body.pay > MAX_PAY) throw new Problem(400, 'badpay');
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Problem(400, 'bad');
  if (!['today', 'tomorrow'].includes(body.when) || !LANGS.includes(body.lang)) throw new Problem(400, 'bad');
  if (body.consent !== true) throw new Problem(400, 'consent');
  if (!inIndia(lat, lon)) throw new Problem(400, 'where');
  if (!phone) throw new Problem(400, 'badphone');
  // New clients save these two independent random values before sending. Older clients get a server-issued pair.
  if (body.id !== undefined || body.token !== undefined) {
    if (typeof body.id !== 'string' || typeof body.token !== 'string' ||
        !uuid.test(body.id) || !uuid.test(body.token) || body.id === body.token) throw new Problem(400, 'bad');
  }
  const id = body.id ?? randomId(9);
  const token = body.token ?? randomId(18);
  const profile = await jobProfile(db, body.profileKey, phone);
  const hash = await sha256(token);
  const day = body.when === 'today' ? today : tomorrow;
  const job = {
    id, work: body.work, people: body.people, pay: body.pay, days, day,
    lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000,
  };
  const created = await db
    .prepare(
      `INSERT INTO jobs(id, token_hash, work, people, pay, day, days, end_day, lat, lon, phone, lang, created_at, profile_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted_posts WHERE id = ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(id, hash, job.work, job.people, job.pay, day, days, addDays(day, days - 1), job.lat, job.lon, phone,
      body.lang, now, profile, id)
    .run();
  if (!created.meta.changes) {
    const same = await db.prepare(`SELECT id FROM jobs WHERE id = ? AND token_hash = ? AND status IN ${activeStates}`).bind(id, hash).first();
    if (same) return json({ id, token }, 201);
    throw new Problem(409, 'bad');
  }
  waitUntil(notifyNearby(db, job, today, body.quiet));
  return json({ id, token }, 201);
}

async function callJob(db, id, today) {
  const row = await db
    .prepare("UPDATE jobs SET calls = calls + 1 WHERE id = ? AND status = 'open' AND phone <> '' AND day >= ? RETURNING phone")
    .bind(id, today)
    .first();
  if (!row) throw await unavailableJob(db, id);
  return json({ phone: row.phone });
}

function reservationKey(id, worker) {
  if (typeof worker !== 'string' || !/^[\w-]{24,64}$/.test(worker)) throw new Problem(400, 'bad');
  return sha256(`${id}|${worker}`);
}

async function acceptJob(env, request, id, today) {
  const db = env.DB;
  const body = await readBody(request);
  if (body.agreed !== true || body.share !== true) throw new Problem(400, 'consent');
  const key = await reservationKey(id, body.worker);
  const name = contactName(body.name);
  const phone = normalizePhone(body.phone);
  const places = body.places ?? 1;
  if (!phone) throw new Problem(400, 'badphone');
  if (!Number.isInteger(places) || places < 1 || places > PEOPLE.at(-1)) throw new Problem(400, 'bad');
  const profile = await jobProfile(db, body.profileKey, phone);

  // Only a new reservation that fits the places left may record a contact. D1 commits these statements together.
  const [, , , receipt] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO acceptance_contacts(job_id, worker, name, phone)
       SELECT id, ?, ?, ? FROM jobs
       WHERE id = ? AND status = 'open' AND day >= ? AND phone <> ? AND ${acceptedCount} + ? <= people
       AND NOT EXISTS (SELECT 1 FROM acceptances WHERE job_id = jobs.id AND worker = ?)`,
    ).bind(key, name, phone, id, today, phone, places, key),
    db.prepare(
      `INSERT OR IGNORE INTO acceptances(job_id, worker, places, profile_id)
       SELECT job_id, worker, ?, ? FROM acceptance_contacts WHERE job_id = ? AND worker = ?`,
    ).bind(places, profile, id, key),
    db.prepare(
      `UPDATE jobs SET status = 'full'
       WHERE id = ? AND status = 'open' AND ${acceptedCount} >= people`,
    ).bind(id),
    db.prepare(
      `SELECT day, days, status, people - ${acceptedCount} AS spare,
       (SELECT places FROM acceptances WHERE job_id = jobs.id AND worker = ?) AS places
       FROM jobs WHERE id = ? AND day >= ? AND status IN ${activeStates}`,
    ).bind(key, id, today),
  ]);
  const job = receipt.results[0];
  if (job?.places === 0) throw new Problem(410, 'withdrawn');
  if (job?.places == null) {
    if (job?.status === 'open' && job.spare > 0 && job.spare < places) throw new Problem(409, 'fewer', { left: job.spare });
    if (job?.status === 'open') throw new Problem(409, 'unavailable');
    throw await unavailableJob(db, id);
  }
  return json({ ok: true, day: job.day, days: job.days, places: job.places });
}

async function workerReceipt(db, request, id, today, action) {
  const { worker, paid, paymentVersion } = await readBody(request);
  const key = await reservationKey(id, worker);
  const receiptQuery = db.prepare(
    `SELECT day, days, work, pay, lat, lon, places, status, paid, payment_version AS paymentVersion
     FROM jobs JOIN acceptances ON job_id = jobs.id
     WHERE jobs.id = ? AND worker = ? AND end_day >= ?`,
  ).bind(id, key, today);
  let job;
  if (action === 'payment') {
    if (typeof paid !== 'boolean' || !Number.isSafeInteger(paymentVersion) || paymentVersion < 0) throw new Problem(400, 'bad');
    // Set an explicit value; a delayed Undo must not unlock a newer payment.
    const [, result] = await db.batch([
      db.prepare(
        `UPDATE acceptances SET paid = ?, payment_version = payment_version + 1
         WHERE job_id = ? AND worker = ? AND places > 0 AND paid <> ? AND payment_version = ?
         AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND end_day >= ? AND status IN ${activeStates})`,
      ).bind(Number(paid), id, key, Number(paid), paymentVersion, id, today),
      receiptQuery,
    ]);
    job = result.results[0];
  } else {
    job = await receiptQuery.first();
  }
  if (!job) {
    // The owner can delete an empty post before the worker receives the last withdrawal response.
    if (await db.prepare('SELECT id FROM deleted_posts WHERE id = ?').bind(id).first()) throw new Problem(410, 'cancelled');
    throw new Problem(404, 'notfound');
  }
  if (!job.places) throw new Problem(410, 'withdrawn');
  const { status, lat, lon, paid: recorded, paymentVersion: version, ...receipt } = job;
  if (status === 'cancelled') {
    if (action === 'payment') throw new Problem(410, 'cancelled');
    return json({ ...receipt, cancelled: true });
  }
  if (status === 'removed') throw new Problem(410, 'removed');
  const active = { ...receipt, lat, lon, paid: !!recorded, paymentVersion: version };
  if (action === 'payment' && active.paid !== paid) throw new Problem(409, 'paymentChanged', active);
  return json(active);
}

async function withdraw(db, request, id, today) {
  const { worker } = await readBody(request);
  const key = await reservationKey(id, worker);
  // A zero-place key makes withdrawal idempotent and blocks late retries of the old acceptance.
  const [, , , result] = await db.batch([
    db.prepare(
      `UPDATE acceptances SET places = 0 WHERE job_id = ? AND worker = ? AND places > 0 AND paid = 0
       AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND day >= ? AND status IN ${activeStates})`,
    ).bind(id, key, id, today),
    db.prepare(
      `DELETE FROM acceptance_contacts WHERE job_id = ? AND worker = ?
       AND EXISTS (SELECT 1 FROM acceptances WHERE job_id = ? AND worker = ? AND places = 0)`,
    ).bind(id, key, id, key),
    db.prepare(
      `UPDATE jobs SET status = 'open' WHERE id = ? AND status = 'full' AND day >= ? AND phone <> ''
       AND ${acceptedCount} < people AND reports < ?
       AND EXISTS (SELECT 1 FROM acceptances WHERE job_id = ? AND worker = ? AND places = 0)`,
    ).bind(id, today, HIDE_AT_REPORTS, id, key),
    db.prepare(
      `SELECT places, day, status, paid FROM acceptances JOIN jobs ON jobs.id = job_id
       WHERE job_id = ? AND worker = ?`,
    ).bind(id, key),
  ]);
  const booking = result.results[0];
  if (!booking) throw new Problem(404, 'notfound');
  if (booking.day < today) throw new Problem(409, 'tooLate');
  if (booking.paid && booking.status !== 'removed') throw new Problem(409, 'paymentLocked');
  if (booking.places) throw new Problem(410, booking.status === 'cancelled' ? 'cancelled' : 'removed');
  return json({ ok: true });
}

async function reportJob(db, request, env, id, today) {
  const who = await visitor(request, env, today);
  const job = await db.prepare('SELECT id FROM jobs WHERE id = ?').bind(id).first();
  if (!job) throw new Problem(404, 'notfound');
  const added = await db.prepare('INSERT OR IGNORE INTO reports(job_id, who) SELECT id, ? FROM jobs WHERE id = ?').bind(who, id).run();
  if (added.meta.changes) {
    await db.batch([
      db.prepare('UPDATE jobs SET reports = reports + 1 WHERE id = ?').bind(id),
      db.prepare("UPDATE jobs SET status = 'removed', phone = '' WHERE id = ? AND status IN ('open', 'full') AND reports >= ?")
        .bind(id, HIDE_AT_REPORTS),
      db.prepare("DELETE FROM acceptance_contacts WHERE job_id IN (SELECT id FROM jobs WHERE id = ? AND status = 'removed')")
        .bind(id),
    ]);
  }
  return json({ ok: true });
}

async function manageJob(db, request, id, today, action) {
  const { token, accepted } = await readBody(request);
  if (typeof token !== 'string' || !token) throw new Problem(400, 'bad');
  const hash = await sha256(token);
  if (action === 'close') {
    const closed = await db.prepare(
      `UPDATE jobs SET status = 'filled', phone = '' WHERE id = ? AND token_hash = ? AND status IN ${activeStates}
       RETURNING id`,
    ).bind(id, hash).first();
    if (!closed) throw new Problem(404, 'notfound');
    return json({ ok: true });
  }

  // Check both the confirmed count and payment lock in the write, not in a prior read.
  const target = `id = ? AND token_hash = ? AND day >= ? AND status IN ${activeStates}
                  AND ${acceptedCount} = ? AND NOT ${paymentLocked}`;
  if (action === 'delete') {
    const deleted = 'SELECT id FROM deleted_posts WHERE id = ? AND token_hash = ?';
    const [, , , , , check] = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO deleted_posts(id, token_hash, end_day)
                  SELECT id, token_hash, end_day FROM jobs WHERE ${target}`).bind(id, hash, today, 0),
      ...['reports', 'acceptance_contacts', 'acceptances'].map(table =>
        db.prepare(`DELETE FROM ${table} WHERE job_id IN (${deleted})`).bind(id, hash)),
      db.prepare(`DELETE FROM jobs WHERE id IN (${deleted})`).bind(id, hash),
      db.prepare(deleted).bind(id, hash),
    ]);
    if (check.results.length) return json({ ok: true });
  } else {
    if (!Number.isInteger(accepted) || accepted < 1 || accepted > PEOPLE.at(-1)) throw new Problem(400, 'bad');
    const [changed] = await db.batch([
      db.prepare(`UPDATE jobs SET status = 'cancelled', phone = '', lat = 0, lon = 0 WHERE ${target}`)
        .bind(id, hash, today, accepted),
      db.prepare(`DELETE FROM acceptance_contacts WHERE job_id IN
                  (SELECT id FROM jobs WHERE id = ? AND token_hash = ? AND status = 'cancelled')`).bind(id, hash),
    ]);
    if (changed.meta.changes) return json({ ok: true });
  }
  const job = await db.prepare(`SELECT status, day, ${paymentLocked} AS locked FROM jobs WHERE id = ? AND token_hash = ?`)
    .bind(id, hash).first();
  if (!job) throw new Problem(404, 'notfound');
  if (job.day < today) throw new Problem(409, 'tooLate');
  if (job.locked) throw new Problem(409, 'paymentLocked');
  if (action === 'cancel' && job.status === 'cancelled') return json({ ok: true });
  throw new Problem(409, 'bookingsChanged');
}

const marks = (list) => list.map(() => '?').join(', ');

// Batch by ID: D1 limits queries per request and parameters per query.
async function mine(db, request, today) {
  const { items } = await readBody(request, MAX_MINE_BODY);
  if (!Array.isArray(items) || items.length > MAX_MINE) throw new Problem(400, 'bad');
  const wanted = new Map();
  for (const item of items) {
    if (typeof item?.id !== 'string' || !/^[\w-]{6,40}$/.test(item.id) || typeof item?.token !== 'string') continue;
    if (!wanted.has(item.id)) wanted.set(item.id, await sha256(item.token));
  }
  if (!wanted.size) return json({ jobs: [] });
  const ids = [...wanted.keys()];
  const { results } = await db
    .prepare(`SELECT id, token_hash, work, people, ${acceptedCount} AS accepted, pay, day, days, calls, status,
                     ${paymentLocked} AS locked
              FROM jobs WHERE id IN (${marks(ids)}) AND end_day >= ?`)
    .bind(...ids, today)
    .all();
  const owned = new Map(results.filter((job) => job.token_hash === wanted.get(job.id)).map((job) => [job.id, job]));
  const shared = [...owned.values()].filter((job) => job.accepted && !['removed', 'cancelled'].includes(job.status)).map((job) => job.id);
  const contacts = new Map(shared.map((id) => [id, []]));
  if (shared.length) {
    const { results: rows } = await db
      .prepare(`SELECT c.job_id, c.name, c.phone, a.places FROM acceptance_contacts c
                JOIN acceptances a ON a.job_id = c.job_id AND a.worker = c.worker
                WHERE c.job_id IN (${marks(shared)}) ORDER BY c.rowid`)
      .bind(...shared)
      .all();
    for (const { job_id: jobId, ...contact } of rows) contacts.get(jobId).push(contact);
  }
  const jobs = ids.filter((id) => owned.has(id)).map((id) => {
    const { token_hash: _, locked, ...job } = owned.get(id);
    if (locked) job.paymentLocked = true;
    if (job.status === 'full') {
      job.status = 'filled';
      if (job.day >= today) job.reopens = true;
    }
    return { ...job, contacts: contacts.get(id) || [], when: whenOf(job.day, today) };
  });
  const missing = ids.filter((id) => !owned.has(id));
  if (!missing.length) return json({ jobs });
  const { results: deleted } = await db.prepare(
    `SELECT id, token_hash FROM deleted_posts WHERE id IN (${marks(missing)})`,
  ).bind(...missing).all();
  return json({ jobs, deleted: deleted.filter((p) => p.token_hash === wanted.get(p.id)).map((p) => p.id) });
}

function pushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 1000) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && PUSH_HOSTS.test(url.hostname)
      ? url.href
      : '';
  } catch {
    return '';
  }
}

async function saveAlert(db, request, today, now) {
  const body = await readBody(request);
  const endpoint = pushEndpoint(body.endpoint);
  const p256dh = fromB64u(body.keys?.p256dh);
  const auth = fromB64u(body.keys?.auth);
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  if (!endpoint || p256dh?.length !== 65 || auth?.length !== 16 || !LANGS.includes(body.lang)) throw new Problem(400, 'bad');
  if (!inIndia(lat, lon)) throw new Problem(400, 'where');
  try {
    await crypto.subtle.importKey('raw', p256dh, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  } catch {
    throw new Problem(400, 'bad');
  }
  const until = istDay(now + ALERT_DAYS * DAY_MS);
  await db
    .prepare(
      `INSERT INTO alerts(id, endpoint, p256dh, auth, lat, lon, lang, until, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, lat = excluded.lat,
       lon = excluded.lon, lang = excluded.lang, until = excluded.until`,
    )
    // About 1 km is enough to find nearby work.
    .bind(await sha256(endpoint), endpoint, b64u(p256dh), b64u(auth), Math.round(lat * 100) / 100,
      Math.round(lon * 100) / 100, body.lang, until, now)
    .run();
  return json({ ok: true, until });
}

async function stopAlert(db, request) {
  const { endpoint } = await readBody(request);
  if (typeof endpoint !== 'string' || !endpoint) throw new Problem(400, 'bad');
  await db.prepare('DELETE FROM alerts WHERE id = ?').bind(await sha256(pushEndpoint(endpoint) || endpoint)).run();
  return json({ ok: true });
}

// VAPID keys are made once and kept in D1, so a fresh deployment needs no secrets.
async function loadVapid(db) {
  const read = () => db.prepare("SELECT value FROM settings WHERE key = 'vapid'").first();
  let row = await read();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    await db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES('vapid', ?)").bind(JSON.stringify({ jwk, pub })).run();
    row = await read();
  }
  const { jwk, pub } = JSON.parse(row.value);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key, pub };
}

function vapid(db) {
  let pending = vapidKeys.get(db);
  if (!pending) {
    pending = loadVapid(db).catch((error) => {
      vapidKeys.delete(db);
      throw error;
    });
    vapidKeys.set(db, pending);
  }
  return pending;
}

async function vapidAuth(keys, endpoint) {
  const part = (value) => b64u(utf8(JSON.stringify(value)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUSH_CONTACT };
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.key, utf8(unsigned));
  return `vapid t=${unsigned}.${b64u(new Uint8Array(signature))}, k=${keys.pub}`;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

// Message encryption for Web Push (RFC 8291, aes128gcm). Tests may fix the salt and sender key.
export async function encryptPush(subscription, payload, { salt = crypto.getRandomValues(new Uint8Array(16)), local } = {}) {
  const uaPublic = fromB64u(subscription.p256dh);
  const authSecret = fromB64u(subscription.auth);
  local ??= await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, concat(utf8('WebPush: info\0'), uaPublic, asPublic, [1]));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, utf8('Content-Encoding: aes128gcm\0\x01'))).slice(0, 16);
  const nonce = (await hmac(prk, utf8('Content-Encoding: nonce\0\x01'))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(payload, [2])));
  return concat(salt, [0, 0, 16, 0], [asPublic.length], asPublic, sealed);
}

function rupees(n) {
  return '₹' + (n < 1000 ? String(n) : `${Math.floor(n / 1000)},${String(n % 1000).padStart(3, '0')}`);
}

function alertMessage(job, subscriber, today) {
  const l = Math.max(0, LANGS.indexOf(subscriber.lang));
  const pick = (...words) => words[l];
  const { km } = subscriber;
  const n = job.people;
  const parts = [
    WORK_TEXT[job.work][l],
    pick(`${n} మంది`, `${n} ${n === 1 ? 'व्यक्ति' : 'लोग'}`, `${n} ${n === 1 ? 'person' : 'people'}`),
    pick(`రోజుకు ${rupees(job.pay)}`, `${rupees(job.pay)} प्रतिदिन`, `${rupees(job.pay)} a day`),
    ...(job.days > 1 ? [pick(`${job.days} రోజులు`, `${job.days} दिन`, `${job.days} days`)] : []),
    job.day === today ? pick('ఈ రోజు', 'आज', 'Today') : pick('రేపు', 'कल', 'Tomorrow'),
    `${km < 1 ? '< 1' : Math.round(km)} ${pick('కి.మీ.', 'कि.मी.', 'km')}`,
  ];
  return { title: pick('దగ్గరలో కొత్త పని', 'पास में नया काम', 'New work near you'), body: parts.join(' · '), job: job.id, lang: LANGS[l] };
}

async function notifyNearby(db, job, today, quiet) {
  try {
    const skip = typeof quiet === 'string' && quiet ? await sha256(pushEndpoint(quiet) || quiet) : '';
    const { results: near } = await db
      .prepare(
        `SELECT * FROM (
           SELECT id, endpoint, p256dh, auth, lang, ${distanceSql} AS km FROM alerts
           WHERE until >= ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND id <> ?
         ) WHERE km <= ? ORDER BY km LIMIT ?`,
      )
      .bind(job.lat, job.lat, job.lon, today, ...box(job.lat, job.lon, ALERT_KM), skip, ALERT_KM, MAX_ALERTS_PER_JOB)
      .all();
    if (!near.length) return 0;
    const keys = await vapid(db);
    const gone = [];
    let sent = 0;
    await Promise.all(near.map(async (sub) => {
      try {
        const body = await encryptPush(sub, utf8(JSON.stringify(alertMessage(job, sub, today))));
        const response = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            authorization: await vapidAuth(keys, sub.endpoint),
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(PUSH_TTL_S),
            urgency: 'high',
          },
          body,
          signal: AbortSignal.timeout(8000),
        });
        if (response.status === 404 || response.status === 410) gone.push(sub.id);
        else if (response.ok) sent++;
        else console.warn('Push refused', response.status, new URL(sub.endpoint).hostname);
      } catch (error) {
        console.warn('Push failed', String(error));
      }
    }));
    if (gone.length) await db.batch(gone.map((id) => db.prepare('DELETE FROM alerts WHERE id = ?').bind(id)));
    return sent;
  } catch (error) {
    console.error('Alerts failed', error);
    return 0;
  }
}

export async function handle(request, env, now = Date.now(), waitUntil = () => {}) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  try {
    if (path === '/api/config') {
      if (request.method !== 'GET') throw new Problem(405, 'method');
      let push = '';
      if (env.DB) {
        try {
          await setup(env.DB);
          push = (await vapid(env.DB)).pub;
        } catch (error) {
          console.error('Alerts unavailable', error);
        }
      }
      return json({ help: normalizePhone(env.HELP_PHONE), push });
    }
    if (!env.DB) throw new Problem(503, 'setup');
    if (path === '/api/place') {
      if (request.method !== 'GET') throw new Problem(405, 'method');
      return await findPlace(env, url);
    }
    const db = env.DB;
    const today = istDay(now);
    const tomorrow = istDay(now + DAY_MS);
    await setup(db);
    if (request.method === 'POST') {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) throw new Problem(403, 'origin');
      if (path === '/api/profile') return await profileRequest(db, request, today);
      await cleanup(db, today);
    }
    if (path === '/api/profile') throw new Problem(405, 'method');
    if (path === '/api/jobs') {
      if (request.method === 'GET') return await listJobs(db, url, today, tomorrow);
      if (request.method === 'POST') return await postJob(env, request, today, tomorrow, now, waitUntil);
      throw new Problem(405, 'method');
    }
    if (path === '/api/mine') {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      return await mine(db, request, today);
    }
    if (path === '/api/alerts' || path === '/api/alerts/off') {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      return path === '/api/alerts' ? await saveAlert(db, request, today, now) : await stopAlert(db, request);
    }
    const single = path.match(/^\/api\/jobs\/([\w-]{6,40})$/);
    if (single) {
      if (request.method !== 'GET') throw new Problem(405, 'method');
      return await getJob(db, single[1], today);
    }
    const match = path.match(/^\/api\/jobs\/([\w-]{6,40})\/(call|accept|receipt|payment|withdraw|report|close|delete|cancel)$/);
    if (match) {
      if (request.method !== 'POST') throw new Problem(405, 'method');
      const [, id, action] = match;
      if (action === 'call') return await callJob(db, id, today);
      if (action === 'accept') return await acceptJob(env, request, id, today);
      if (action === 'receipt' || action === 'payment') return await workerReceipt(db, request, id, today, action);
      if (action === 'withdraw') return await withdraw(db, request, id, today);
      if (action === 'report') return await reportJob(db, request, env, id, today);
      return await manageJob(db, request, id, today, action);
    }
    throw new Problem(404, 'notfound');
  } catch (error) {
    if (error instanceof Problem) return json({ error: error.message, ...error.extra }, error.status);
    console.error('API failure', error);
    return json({ error: 'oops' }, 500);
  }
}
