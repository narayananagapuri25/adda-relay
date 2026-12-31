import { adminConfigured, istDay, profileTotals, tableColumns, untilIstMidnight, visitor } from './api.js';

const headers = {
  'cache-control': 'private, no-store',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex, nofollow',
};
const error = (status, message) => new Response(message, { status, headers });
// Best-effort per-instance cooldown. No IP addresses or login attempts are written to D1.
const failures = new Map();

async function snapshot(db, now) {
  const validForMs = Math.min(10 * 60_000, untilIstMidnight(now));
  // A first visit after an upgrade can be an admin read. Never migrate or infer profiles here.
  const have = await tableColumns(db);
  if (!have.jobs.has('profile_id') || !have.acceptances.has('profile_id') || !have.acceptances.has('places')) {
    return { validForMs, users: [] };
  }
  const profiles = await profileTotals(db, istDay(now));
  const users = profiles.map(p => [p.name, p.role, p.posted, p.accepted, p.completed, p.phone]);
  return { validForMs, users };
}

function credentials(email, passcode) {
  const bytes = new TextEncoder().encode(JSON.stringify([email.trim().toLowerCase(), passcode]));
  return crypto.subtle.digest('SHA-256', bytes);
}

export async function handleAdmin(request, env, timingSafeEqual, now = Date.now()) {
  if (!adminConfigured(env)) return error(404, 'Not found');
  const url = new URL(request.url);
  const { ADDA_ADMIN_EMAIL: email, ADDA_ADMIN_PASSCODE: passcode } = env;
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return error(403, 'HTTPS required');
  if (request.method === 'GET') {
    const nonce = crypto.randomUUID().replaceAll('-', '');
    return new Response(adminPage(nonce), { headers: {
      ...headers,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    } });
  }
  if (request.method !== 'POST') return error(405, 'Method not allowed');
  if (request.headers.get('origin') !== url.origin) return error(403, 'Same origin required');
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return error(415, 'JSON required');
  if (Number(request.headers.get('content-length')) > 2048) return error(413, 'Request too large');
  const body = await request.text();
  if (body.length > 2048) return error(413, 'Request too large');
  let login;
  try {
    login = JSON.parse(body);
  } catch (e) {
    if (e instanceof SyntaxError) return error(400, 'Invalid request');
    throw e;
  }
  if (typeof login?.email !== 'string' || typeof login.passcode !== 'string') return error(400, 'Invalid request');
  const [expected, supplied, network] = await Promise.all([
    credentials(email, passcode), credentials(login.email, login.passcode), visitor(request, env, `admin:${istDay(now)}`),
  ]);
  const recent = failures.get(network);
  const attempts = recent?.until > now ? recent : { count: 0, until: now + 60_000 };
  if (attempts.count >= 5) return error(429, 'Too many attempts. Try again in a minute.');
  if (!timingSafeEqual(expected, supplied)) {
    if (!recent && failures.size >= 1024) failures.delete(failures.keys().next().value);
    attempts.count++;
    failures.set(network, attempts);
    return error(401, 'Incorrect email or passcode.');
  }
  failures.delete(network);
  if (!env.DB) return error(503, 'Database unavailable');
  try {
    return Response.json(await snapshot(env.DB, now), { headers });
  } catch (e) {
    console.error('Admin snapshot failed', e.name);
    return error(503, 'Could not load the dashboard.');
  }
}

function adminPage(nonce) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin · Adda Relay</title>
<link rel="icon" href="/icon.svg">
<style nonce="${nonce}">
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#f3f7f4;color:#123d35;font:16px/1.5 system-ui,sans-serif}
header{background:#123d35;color:white}
header div,main{width:min(1160px,92%);margin:auto}
header div{min-height:76px;display:flex;align-items:center;gap:14px}
header strong{font-size:1.4rem;letter-spacing:-.04em}
header span{font-size:.8rem;background:#ffd155;color:#123d35;font-weight:750;padding:3px 10px;border-radius:20px}
form,section{background:white;border:1px solid #d2e1d9;border-radius:20px;box-shadow:0 6px 20px #123d3508}
form{max-width:410px;margin:10vh auto;padding:clamp(20px,5vw,36px)}
h1,p{margin:0}h1{font-size:1.65rem;letter-spacing:-.03em}
p{font-size:.92rem;color:#46665d;margin-top:6px}
label{display:block;margin:20px 0 5px;font-weight:650}
input,button{font:inherit;border-radius:10px;min-height:46px;padding:10px 14px}
input{width:100%;border:1px solid #8ca99d}
button{cursor:pointer;font-weight:700;color:white;background:#086145;border:1px solid #086145}
button:disabled{opacity:.6;cursor:wait}
:focus-visible{outline:3px solid #cd7c00;outline-offset:3px}
form button{width:100%;margin-top:22px}
#error{color:#a23529;font-weight:600}
#out{margin-left:auto;background:transparent;border-color:#b5d6c7;font-size:.9rem}
#report{padding:30px 0}
section{overflow:hidden;margin-top:16px}
#empty{padding:16px}
table{border-collapse:collapse;width:100%;text-align:left;font-size:.94rem;font-variant-numeric:tabular-nums}
th,td{padding:14px 16px;border-top:1px solid #dfebe4;overflow-wrap:anywhere}
th{font-size:.85rem;background:#e8f2ec;color:#34554b}
td:first-child{font-weight:650}
td:last-child{white-space:nowrap}
@media(max-width:720px){
 header div{gap:7px}header strong{font-size:1.15rem}#out{padding:7px 10px}
 table,tbody,tr{display:block}thead{position:absolute;clip-path:inset(100%);width:1px;height:1px;overflow:hidden}
 tr{border-top:1px solid #c9dcd2;padding:12px 16px}tr:nth-child(odd){background:#f8fbf9}
 td{display:grid;grid-template-columns:45% minmax(0,1fr);gap:8px;padding:4px 0;border:0}
 td::before{content:attr(data-label);font-weight:550;color:#46665d;white-space:normal}
}
</style></head><body>
<header><div><strong>Adda Relay</strong><span>Admin</span><button id="out" hidden>Sign out</button></div></header>
<main>
<form id="login" method="post">
<h1>Admin sign-in</h1><p>Private, read-only access to profiles.</p>
<label for="email">Email</label><input type="email" id="email" autocomplete="username" required>
<label for="passcode">Passcode</label><input type="password" id="passcode" autocomplete="current-password" required>
<p role="alert" id="error" hidden></p><button id="submit">Sign in</button>
</form>
<div id="report" hidden>
<h1 id="heading">Profiles</h1>
<section><p id="empty" hidden>No registered profiles yet.</p>
<table aria-labelledby="heading"><thead></thead><tbody></tbody></table></section>
</div></main>
<script nonce="${nonce}">
const get=id=>document.getElementById(id);
const fields=['Name','Role','Jobs posted','Jobs accepted','Jobs completed','Mobile number'];
const table=document.querySelector('table'),head=table.tHead.insertRow(),body=table.tBodies[0];
for(const title of fields){
  const cell=document.createElement('th');cell.scope='col';cell.textContent=title;head.append(cell);
}
let expiry,timer,pending;
function show(rows){
  get('empty').hidden=rows.length!==0;table.hidden=!rows.length;
  for(const values of rows){
    const r=body.insertRow();
    values.forEach((value,i)=>{
      const cell=r.insertCell();cell.dataset.label=fields[i];cell.textContent=value;
    });
  }
}
function lock(){
  clearTimeout(timer);pending?.abort();pending=null;expiry=null;
  body.replaceChildren();
  get('report').hidden=get('out').hidden=true;
  get('submit').disabled=false;
  get('login').reset();get('login').hidden=false;
}
function loginError(message){
  get('error').textContent=message;get('error').hidden=false;
}
get('out').onclick=()=>{lock();get('email').focus()};
addEventListener('pagehide',lock);
addEventListener('offline',lock);
document.addEventListener('visibilitychange',()=>{if(expiry&&Date.now()>=expiry)lock()});
get('login').onsubmit=async event=>{
  event.preventDefault();
  if(pending)return;
  const controller=new AbortController(),started=Date.now();
  pending=controller;
  const timeout=setTimeout(()=>{lock();loginError('Sign-in timed out. Please try again.')},20000);
  get('error').hidden=true;get('submit').disabled=true;
  try{
    const request=fetch('/admin',{method:'POST',credentials:'omit',cache:'no-store',redirect:'error',signal:controller.signal,
      headers:{'content-type':'application/json'},body:JSON.stringify({email:get('email').value,passcode:get('passcode').value})});
    get('passcode').value='';
    const response=await request;
    if(controller.signal.aborted)return;
    if(!response.ok){
      if(response.status===401)return loginError('Incorrect email or passcode.');
      if(response.status===429)return loginError('Too many attempts. Try again in a minute.');
      return loginError('Dashboard unavailable. Please try again.');
    }
    const data=await response.json();
    if(controller.signal.aborted)return;
    expiry=started+data.validForMs;
    if(!Number.isFinite(expiry)||Date.now()>=expiry)return loginError('Snapshot expired. Sign in again.');
    show(data.users);
    get('login').reset();get('login').hidden=true;
    get('report').hidden=get('out').hidden=false;
    timer=setTimeout(lock,expiry-Date.now());
    get('out').focus();
  }catch(e){
    if(controller.signal.aborted)return;
    lock();
    loginError('Could not load the dashboard. Check your connection and try again.');
  }finally{
    clearTimeout(timeout);
    if(pending===controller){pending=null;get('submit').disabled=false}
  }
};
</script></body></html>`;
}
