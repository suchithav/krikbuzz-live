const express = require('express');
const http = require('http');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');
require('dotenv').config();

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || 'krikbuzz-dev-secret-change-me';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const STATE_FILE = path.join(__dirname, 'state.json');

const state = {
  users: [],
  matches: {
    demo: {
      id: 'demo',
      title: 'Krikbuzz Live: IND vs AUS',
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      status: 'live',
      innings: 1,
      currentOver: 0,
      seq: 0,
    },
  },
  balls: { demo: [] },
  predictions: { demo: [] },
  chat: { demo: [] },
};

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw.users) state.users = raw.users;
    if (raw.matches?.demo) state.matches = raw.matches;
    if (raw.balls?.demo) state.balls = raw.balls;
    if (raw.predictions?.demo) state.predictions = raw.predictions;
    if (raw.chat?.demo) state.chat = raw.chat;
  } catch {}
}

let saveQueue = Promise.resolve();
function persistState() {
  const snapshot = JSON.stringify(state);
  saveQueue = saveQueue.then(() => fs.promises.writeFile(STATE_FILE, snapshot, 'utf8')).catch(() => {});
  return saveQueue;
}
loadState();

const BATTERS = ['Virat K.', 'Rohit S.', 'Surya Y.', 'Hardik P.', 'Rishabh P.'];
const BOWLERS = ['Pat C.', 'Mitchell S.', 'Josh H.', 'Adam Z.'];

function computeScorecard(matchId = 'demo') {
  const match = state.matches[matchId];
  const balls = (state.balls[matchId] || []).filter((b) => b.innings === match.innings);
  let runs = 0, wickets = 0, legalBalls = 0;
  for (const b of balls) {
    runs += Number(b.runs || 0) + Number(b.extras || 0);
    if (b.is_wicket) wickets += 1;
    if (b.is_legal) legalBalls += 1;
  }
  const overs = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
  const runRate = legalBalls > 0 ? Number((runs / (legalBalls / 6)).toFixed(2)) : 0;
  return { matchId, innings: match.innings, currentOver: match.currentOver, runs, wickets, legalBalls, overs, runRate, latestSeq: match.seq };
}

function getBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scoreBucket(pred, actual) {
  if (pred === actual) return 10;
  const order = ['0-5', '6-10', '11+'];
  return Math.abs(order.indexOf(pred) - order.indexOf(actual)) === 1 ? 3 : 0;
}

const rooms = new Map();
function addClient(matchId, client) {
  if (!rooms.has(matchId)) rooms.set(matchId, new Set());
  rooms.get(matchId).add(client);
}
function removeClient(client) {
  const room = rooms.get(client.matchId);
  if (!room) return;
  room.delete(client);
  if (room.size === 0) rooms.delete(client.matchId);
}
function safeSend(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}
function broadcast(matchId, payload) {
  const room = rooms.get(matchId);
  if (!room) return;
  for (const client of room) {
    if (client.ws.readyState !== client.ws.OPEN) continue;
    if (client.isReplaying) { client.buffer.push(payload); continue; }
    if (payload.type === 'ball') {
      if (payload.seq <= client.lastSeq) continue;
      client.lastSeq = payload.seq;
    }
    safeSend(client.ws, payload);
  }
}

async function callLLM(systemPrompt, userPrompt, maxTokens = 120) {
  if (GROQ_API_KEY) {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'llama-3.1-8b-instant', temperature: 0.2, max_tokens: maxTokens, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }] }),
    });
    if (r.ok) { const d = await r.json(); return (d.choices?.[0]?.message?.content || '').trim(); }
  }
  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`;
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }], generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens } }) });
    if (r.ok) { const d = await r.json(); return (d.candidates?.[0]?.content?.parts?.[0]?.text || '').trim(); }
  }
  return null;
}

async function moderateChat(text) {
  if (/\b(idiot|stupid|dumb|kill|trash|shut up|f+u+c+k+|b+i+t+c+h+|c+h+u+t+|t+h+a+i+l+i)\b/i.test(text)) return false;
  const verdict = await callLLM('Reply ONLY SAFE or UNSAFE.', `Message: ${text}`, 10);
  if (!verdict) return true;
  return !verdict.toUpperCase().includes('UNSAFE');
}

function generateCommentaryNonBlocking(matchId, ball) {
  const fallback = ball.is_wicket
    ? `WICKET! ${ball.bowler} removes ${ball.batter} on over ${ball.over_num}.${ball.ball_in_over}.`
    : ball.runs === 6 ? `SIX! ${ball.batter} hits ${ball.bowler} for six.`
    : ball.runs === 4 ? `FOUR! Boundary by ${ball.batter}.`
    : `${ball.batter} scores ${ball.runs + ball.extras} off ${ball.bowler}.`;

  setImmediate(async () => {
    try {
      const aiText = (await callLLM('One line cricket commentary from this JSON only.', JSON.stringify(ball), 60)) || fallback;
      ball.commentary = aiText;
      await persistState();
      broadcast(matchId, { type: 'commentary', seq: ball.seq, commentary: aiText });
    } catch {
      ball.commentary = fallback;
      broadcast(matchId, { type: 'commentary', seq: ball.seq, commentary: fallback });
    }
  });
}

let simBusy = false;
async function simulateBall(matchId = 'demo') {
  if (simBusy) return null;
  simBusy = true;
  try {
    const match = state.matches[matchId];
    if (!match) return null;
    const balls = state.balls[matchId] || (state.balls[matchId] = []);
    let sc = computeScorecard(matchId);
    if (sc.legalBalls >= 120 || sc.wickets >= 10) {
      match.innings = match.innings === 1 ? 2 : 1;
      match.currentOver = 0;
      sc = computeScorecard(matchId);
    }
    const legal = balls.filter((b) => b.innings === match.innings && b.is_legal).length;
    const overNum = Math.floor(legal / 6);
    const ballInOver = (legal % 6) + 1;
    const r = Math.random();
    const outcome =
      r < 0.04 ? { runs: 0, extras: 0, extra_type: null, is_legal: true, is_wicket: true } :
      r < 0.11 ? { runs: 6, extras: 0, extra_type: null, is_legal: true, is_wicket: false } :
      r < 0.23 ? { runs: 4, extras: 0, extra_type: null, is_legal: true, is_wicket: false } :
      r < 0.35 ? { runs: 2, extras: 0, extra_type: null, is_legal: true, is_wicket: false } :
      r < 0.65 ? { runs: 1, extras: 0, extra_type: null, is_legal: true, is_wicket: false } :
      r < 0.95 ? { runs: 0, extras: 0, extra_type: null, is_legal: true, is_wicket: false } :
      r < 0.98 ? { runs: 0, extras: 1, extra_type: 'wd', is_legal: false, is_wicket: false } :
                 { runs: 1, extras: 1, extra_type: 'nb', is_legal: false, is_wicket: false };

    const ball = { seq: ++match.seq, matchId, innings: match.innings, over_num: overNum, ball_in_over: ballInOver, batter: BATTERS[overNum % BATTERS.length], bowler: BOWLERS[overNum % BOWLERS.length], ...outcome, commentary: null, createdAt: new Date().toISOString() };
    balls.push(ball);
    const nextSc = computeScorecard(matchId);
    const completedOvers = Math.floor(nextSc.legalBalls / 6);
    if (completedOvers !== match.currentOver) {
      const finishedOver = match.currentOver;
      match.currentOver = completedOvers;
      const overRuns = balls.filter((b) => b.innings === match.innings && b.over_num === finishedOver).reduce((s, b) => s + b.runs + b.extras, 0);
      const actualBucket = getBucket(overRuns);
      for (const p of state.predictions[matchId] || []) {
        if (p.innings === match.innings && p.over === finishedOver && p.points === null) p.points = scoreBucket(p.bucket, actualBucket);
      }
      broadcast(matchId, { type: 'over_scored', innings: match.innings, over: finishedOver, runs: overRuns, bucket: actualBucket });
    }
    await persistState();
    broadcast(matchId, { type: 'ball', ...ball, scorecard: nextSc });
    generateCommentaryNonBlocking(matchId, ball);
    return { ball, scorecard: nextSc };
  } finally { simBusy = false; }
}

const app = express();
app.use(cors());
app.use(express.json());
const signToken = (u) => jwt.sign({ sub: u.id, email: u.email, name: u.name, role: u.role }, JWT_SECRET, { expiresIn: '7d' });

function authRequired(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Bearer token required' });
  try { const p = jwt.verify(token, JWT_SECRET); req.user = { id: p.sub, email: p.email, name: p.name, role: p.role }; return next(); }
  catch { return res.status(401).json({ error: 'Invalid token' }); }
}
const adminRequired = (req, res, next) => (req.user?.role !== 'admin' ? res.status(403).json({ error: 'Admin required' }) : next());

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.post('/api/auth/signup', async (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) return res.status(400).json({ error: 'Missing fields' });
  const norm = String(email).trim().toLowerCase();
  if (state.users.some((u) => u.email === norm)) return res.status(409).json({ error: 'Email exists' });
  const user = { id: crypto.randomUUID(), name: String(name).trim(), email: norm, passwordHash: await bcrypt.hash(String(password), 10), role: ADMIN_EMAIL && norm === ADMIN_EMAIL ? 'admin' : 'fan' };
  state.users.push(user); await persistState();
  const safe = { id: user.id, name: user.name, email: user.email, role: user.role };
  return res.status(201).json({ token: signToken(safe), user: safe });
});
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const user = state.users.find((u) => u.email === String(email || '').trim().toLowerCase());
  if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash))) return res.status(401).json({ error: 'Invalid credentials' });
  const safe = { id: user.id, name: user.name, email: user.email, role: user.role };
  return res.json({ token: signToken(safe), user: safe });
});
app.get('/api/matches', (_req, res) => res.json({ matches: Object.values(state.matches).map((m) => ({ ...m, scorecard: computeScorecard(m.id) })) }));
app.get('/api/matches/:id/balls', (req, res) => {
  const since = Math.max(0, Number(req.query.since || 0) || 0);
  return res.json({ balls: (state.balls[req.params.id] || []).filter((b) => b.seq > since) });
});
app.post('/api/matches/:id/simulate', authRequired, adminRequired, async (req, res) => res.json(await simulateBall(req.params.id)));
app.post('/api/matches/:id/predictions', authRequired, async (req, res) => {
  const match = state.matches[req.params.id];
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const { innings = match.innings, over, bucket } = req.body || {};
  if (!['0-5', '6-10', '11+'].includes(bucket)) return res.status(400).json({ error: 'Invalid bucket' });
  const targetOver = Number(over);
  if (Number(innings) < match.innings || (Number(innings) === match.innings && targetOver <= match.currentOver)) return res.status(400).json({ error: 'Locked' });
  const list = state.predictions[req.params.id] || (state.predictions[req.params.id] = []);
  if (list.some((p) => p.userId === req.user.id && p.innings === Number(innings) && p.over === targetOver)) return res.status(409).json({ error: 'Duplicate' });
  const pred = { id: crypto.randomUUID(), userId: req.user.id, userName: req.user.name, innings: Number(innings), over: targetOver, bucket, points: null };
  list.push(pred); await persistState();
  return res.status(201).json({ prediction: pred });
});
app.get('/api/matches/:id/leaderboard', (req, res) => {
  const map = new Map();
  for (const p of state.predictions[req.params.id] || []) {
    const cur = map.get(p.userId) || { userId: p.userId, name: p.userName, points: 0 };
    cur.points += Number(p.points || 0); map.set(p.userId, cur);
  }
  return res.json({ leaderboard: [...map.values()].sort((a, b) => b.points - a.points) });
});
const chatRateMap = new Map();
app.post('/api/matches/:id/chat', authRequired, async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  const now = Date.now();
  const stamps = (chatRateMap.get(req.user.id) || []).filter((t) => now - t < 10000);
  if (stamps.length >= 5) return res.status(429).json({ error: 'Rate limit' });
  stamps.push(now); chatRateMap.set(req.user.id, stamps);
  if (!(await moderateChat(text))) return res.status(422).json({ error: 'Blocked by AI moderation' });
  const msg = { id: crypto.randomUUID(), userId: req.user.id, userName: req.user.name, text, createdAt: new Date().toISOString() };
  (state.chat[req.params.id] || (state.chat[req.params.id] = [])).push(msg); await persistState();
  broadcast(req.params.id, { type: 'chat', ...msg });
  return res.status(201).json({ message: msg });
});
app.post('/api/matches/:id/ask', async (req, res) => {
  const sc = computeScorecard(req.params.id);
  const balls = state.balls[req.params.id] || [];
  const batterRuns = {};
  for (const b of balls) batterRuns[b.batter] = (batterRuns[b.batter] || 0) + Number(b.runs || 0);
  const top = Object.entries(batterRuns).sort((a, b) => b[1] - a[1])[0];
  const answer = (await callLLM('Answer ONLY from this data. Never invent stats.', JSON.stringify({ scorecard: sc, topScorer: top ? { batter: top[0], runs: top[1] } : null }), 120))
    || `Score: ${sc.runs}/${sc.wickets} in ${sc.overs} overs (RR ${sc.runRate}).`;
  return res.json({ answer });
});

app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Krikbuzz Live</title>
  <style>body{font-family:system-ui;max-width:520px;margin:0 auto;padding:12px;background:#0b1020;color:#eef2ff}.card{background:#151d36;padding:12px;border-radius:10px;margin-bottom:10px}button,input,select{padding:8px;border-radius:8px;border:0;margin:4px 0}button{background:#2563eb;color:#fff}</style></head><body>
  <h2>Krikbuzz Live</h2><div class="card" id="score">Loading...</div>
  <div class="card"><input id="email" placeholder="email"><input id="pass" type="password" placeholder="pass"><input id="name" placeholder="name"><button onclick="auth('signup')">Signup</button><button onclick="auth('login')">Login</button><div id="me"></div></div>
  <div class="card"><b>Balls</b><div id="balls"></div></div>
  <div class="card"><b>Chat</b><div id="chat"></div><input id="chatIn" placeholder="Say something"><button onclick="sendChat()">Send</button></div>
  <script>
  let token='',lastSeq=0;
  const api=(p,o={})=>fetch(p,{...o,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})}});
  async function auth(k){const r=await api('/api/auth/'+k,{method:'POST',body:JSON.stringify({email:email.value,password:pass.value,name:name.value||'Fan'})});const d=await r.json();if(d.token){token=d.token;me.textContent='Logged in: '+d.user.name;}else alert(d.error);}
  function connect(){const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/ws?matchId=demo&since='+lastSeq);
    ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.type==='ball'){lastSeq=Math.max(lastSeq,m.seq);if(m.scorecard)score.textContent=m.scorecard.runs+'/'+m.scorecard.wickets+' ('+m.scorecard.overs+' ov)';const d=document.createElement('div');d.textContent='#'+m.seq+' '+m.batter+' '+(m.is_wicket?'W':(m.runs+m.extras));balls.prepend(d);}
    if(m.type==='chat'){const d=document.createElement('div');d.textContent=m.userName+': '+m.text;chat.prepend(d);}};
    ws.onclose=()=>setTimeout(connect,1000);}
  async function sendChat(){const r=await api('/api/matches/demo/chat',{method:'POST',body:JSON.stringify({text:chatIn.value})});const d=await r.json();if(!r.ok)alert(d.error);chatIn.value='';}
  connect();
  </script></body></html>`);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (u.pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, u.searchParams));
});
wss.on('connection', (ws, params) => {
  const matchId = params.get('matchId') || 'demo';
  const since = Math.max(0, Number(params.get('since') || 0) || 0);
  if (!state.matches[matchId]) return ws.close();
  const client = { ws, matchId, lastSeq: since, isReplaying: true, buffer: [] };
  addClient(matchId, client);
  ws.on('close', () => removeClient(client));
  ws.on('error', () => removeClient(client));
  const missed = (state.balls[matchId] || []).filter((b) => b.seq > since).sort((a, b) => a.seq - b.seq);
  for (const b of missed) { safeSend(ws, { type: 'ball', ...b }); client.lastSeq = Math.max(client.lastSeq, b.seq); }
  const buf = client.buffer.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  client.buffer = []; client.isReplaying = false;
  for (const item of buf) safeSend(ws, item);
});
server.listen(PORT, () => { console.log(`Running on http://localhost:${PORT}`); setInterval(() => simulateBall('demo').catch(() => {}), 3000); });