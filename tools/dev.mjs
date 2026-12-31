// Local server: serves public/ like Cloudflare Pages (including _headers) and runs the API on node:sqlite.
// Usage: node tools/dev.mjs [--port 8788] [--db .dev.sqlite | --memory]
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminConfigured, handle } from '../src/api.js';
import { handleAdmin } from '../src/admin.js';
import { LocalD1 } from './d1-sqlite.mjs';

const root = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > -1 ? process.argv[at + 1] : fallback;
};
const port = Number(option('--port', process.env.PORT || 8788));
const db = new LocalD1(process.argv.includes('--memory') ? ':memory:' : option('--db', '.dev.sqlite'));
const { ADDA_ADMIN_EMAIL, ADDA_ADMIN_PASSCODE } = process.env;
const env = { DB: db, HELP_PHONE: process.env.HELP_PHONE || '', SALT: 'dev', ADDA_ADMIN_EMAIL, ADDA_ADMIN_PASSCODE };
const localOnly = Boolean(ADDA_ADMIN_EMAIL || ADDA_ADMIN_PASSCODE);
if (localOnly && !adminConfigured(env)) {
  console.warn('Admin disabled: set a valid ADDA_ADMIN_EMAIL and an ADDA_ADMIN_PASSCODE of at least 16 characters.');
}
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.voice': 'application/octet-stream',
};

async function pagesHeaders() {
  const rules = [];
  let current;
  for (const line of (await readFile(join(root, '_headers'), 'utf8')).split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) rules.push((current = { pattern: line.trim(), headers: [] }));
    else {
      const at = line.indexOf(':');
      current.headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
    }
  }
  return (path) =>
    rules
      .filter(({ pattern }) => (pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern))
      .flatMap(({ headers }) => headers);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${port}`);
    const isAdmin = url.pathname === '/admin' || url.pathname === '/admin/';
    if (isAdmin || url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers(req.headers);
      if (isAdmin || !headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', req.socket.remoteAddress);
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
      const request = new Request(url, { method: req.method, headers, body });
      const response = isAdmin ? await handleAdmin(request, env, timingSafeEqual) : await handle(request, env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    let path = normalize(decodeURIComponent(url.pathname)).replace(/\\/g, '/');
    if (path.endsWith('/')) path += 'index.html';
    const file = resolve(join(root, path));
    if (!file.startsWith(root) || path.split('/').some((part) => part.startsWith('_') || part.startsWith('.'))) {
      res.writeHead(404).end();
      return;
    }
    if (!(await stat(file).catch(() => null))?.isFile()) {
      res.writeHead(404).end();
      return;
    }
    const headers = { 'content-type': types[extname(file)] || 'application/octet-stream' };
    for (const [name, value] of (await pagesHeaders())(url.pathname)) headers[name] = value;
    res.writeHead(200, headers);
    res.end(await readFile(file));
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
}).listen(port, localOnly ? 'localhost' : undefined,
  () => console.log(`Adda Relay running at http://localhost:${port}`));
