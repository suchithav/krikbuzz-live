const crypto = require('crypto');
const { WebSocket } = require('ws');
const BASE_URL = (process.env.BASE_URL || 'http://localhost:4000').replace(/\/$/, '');
const WS_BASE = BASE_URL.replace(/^http/, 'ws');
const MATCH_ID = 'demo';

const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); console.log('PASS:', m); };
const req = async (p, o = {}) => { const r = await fetch(BASE_URL + p, o); return { status: r.status, json: await r.json().catch(() => null) }; };
const waitBall = (ws) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('WS timeout')), 9000);
  const fn = (raw) => { const m = JSON.parse(raw.toString()); if (m.type === 'ball') { clearTimeout(t); ws.off('message', fn); res(m); } };
  ws.on('message', fn);
});

(async () => {
  assert((await req('/api/health')).status === 200, 'health');
  const email = `fan_${crypto.randomUUID().slice(0, 6)}@test.local`;
  const su = await req('/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Fan', email, password: 'Password123!' }) });
  assert(su.status === 201 && su.json?.token, 'signup');
  const token = su.json.token;

  // Latest seq eduthu connect panrom so replay balls mix aagaadhu
  const latest = (await req(`/api/matches/${MATCH_ID}/balls?since=0`)).json?.balls || [];
  const sinceSeq = latest.length ? latest[latest.length - 1].seq : 0;

  const sockets = await Promise.all(Array.from({ length: 50 }, () => new Promise((res, rej) => {
    const ws = new WebSocket(`${WS_BASE}/ws?matchId=${MATCH_ID}&since=${sinceSeq}`);
    ws.once('open', () => res(ws)); ws.once('error', rej);
  })));
  const balls = await Promise.all(sockets.map(waitBall));
  assert(new Set(balls.map((b) => b.seq)).size === 1, '50 WS clients sync');
  sockets.forEach((s) => s.close());

  const abuse = await req(`/api/matches/${MATCH_ID}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ text: 'you idiot trash' }) });
  assert(abuse.status === 422, 'chat 422 moderation');
  console.log('ALL CHECKS PASSED!');
})().catch((e) => { console.error(e.message); process.exit(1); });