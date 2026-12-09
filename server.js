// Office Dota 2 Team Builder — live snake draft server
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');

// Load .env when present (Node 20.12+). Real environment variables take precedence.
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const PORT = process.env.PORT || 3000;
// All state (draft, casters, YouTube links, match start times) lives in MongoDB.
const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('MONGODB_URI is required (see .env.example)');
  process.exit(1);
}
const MONGODB_DB = process.env.MONGODB_DB || 'dotaleague';
const SECRET = process.env.SECRET || 'change-me-steppe-secret';
const ACCOUNTS = process.env.ACCOUNTS_JSON
  ? JSON.parse(process.env.ACCOUNTS_JSON)
  : JSON.parse(fs.readFileSync(path.join(__dirname, 'accounts.json'), 'utf8'));
if (process.env.TEAM6_PASSWORD) {
  const team6 = ACCOUNTS.find((account) => account.username === 'team6' && account.team === 6);
  if (team6) team6.password = process.env.TEAM6_PASSWORD;
  else if (!ACCOUNTS.some((account) => account.team === 6)) {
    ACCOUNTS.push({ username: 'team6', password: process.env.TEAM6_PASSWORD, role: 'captain', team: 6 });
  }
}
// Finished draft committed to the repo. Seeds an empty database (or one without a finished draft).
const FINAL_DRAFT = JSON.parse(fs.readFileSync(path.join(__dirname, 'draft-final.json'), 'utf8'));
const TEAM_COUNT = 6;
const MIN_PLAYERS = TEAM_COUNT * 5;
const STATE_VERSION = 2;

// ---------- state ----------
function rankDraftTiers(players) {
  const ranked = [...players].sort((a, b) => b.mmr - a.mmr || Number(a.id.slice(1)) - Number(b.id.slice(1)));
  return Object.fromEntries(ranked.slice(0, MIN_PLAYERS).map((player, index) => [
    player.id, Math.floor(index / TEAM_COUNT) + 1,
  ]));
}

let stateCollection; // { _id: 'main', state, rev, updatedAt }
let logoCollection; // team images: { _id: teamNo, data: Binary, contentType, updatedAt }
let nameLogCollection; // append-only: { at, teamNo, from, to, by, role }
let shotCollection; // match result screenshots: { _id: '<matchId>:<game>', data: Binary, contentType, updatedAt }
async function connectDb() {
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(MONGODB_DB);
  stateCollection = db.collection('state');
  logoCollection = db.collection('teamLogos');
  nameLogCollection = db.collection('teamNameLog');
  shotCollection = db.collection('matchShots');
  await nameLogCollection.createIndex({ at: -1 });
}

// Several server processes may share the database (a local `npm start`, or two Render instances
// during a deploy). Every write is a compare-and-swap on `rev`, and each process re-reads the
// document before changing it, so no process overwrites another's changes with stale memory.
let stateRev = null;
async function pullState() {
  const head = await stateCollection.findOne({ _id: 'main' }, { projection: { rev: 1 } });
  if (!head || (head.rev ?? 0) === stateRev) return false;
  const doc = await stateCollection.findOne({ _id: 'main' });
  if (!doc) return false;
  const rev = doc.rev ?? 0;
  state = loadState(doc.state);
  state.matchDetails ??= {};
  stateRev = rev;
  return true;
}
async function save() {
  const result = await stateCollection.updateOne(
    stateRev === 0 ? { _id: 'main', $or: [{ rev: 0 }, { rev: { $exists: false } }] } : { _id: 'main', rev: stateRev },
    { $set: { state, rev: stateRev + 1, updatedAt: new Date() } },
  );
  if (!result.matchedCount) return false; // someone else wrote first
  stateRev += 1;
  return true;
}

function loadState(saved) {
  // Keep a saved finished draft (it may hold later company/player edits); anything else
  // falls back to the committed final draft.
  if (!saved || saved.version !== STATE_VERSION || saved.phase !== 'done') return structuredClone(FINAL_DRAFT);
  if (!saved.draftTiers) saved.draftTiers = rankDraftTiers(saved.players);
  return saved;
}

let state;

function leagueMatches() {
  if (state.phase !== 'done') return [];
  const rotation = state.teams.map(team => team.no);
  const matches = [];
  for (let round = 1; round < rotation.length; round++) {
    for (let i = 0; i < rotation.length / 2; i++) {
      const home = rotation[i];
      const away = rotation[rotation.length - 1 - i];
      const id = [home, away].sort((a, b) => a - b).join('-');
      matches.push({ id, round, home, away, ...state.matchDetails[id] });
    }
    rotation.splice(1, 0, rotation.pop());
  }
  return matches;
}

function getMatch(id) {
  const match = leagueMatches().find(match => match.id === id);
  if (!match) throw new Error('Тоглолт олдсонгүй');
  return match;
}

// Merge changes into a match's details; undefined removes a field, and an empty entry is dropped.
function updateMatch(id, changes) {
  const details = { ...state.matchDetails[id], ...changes };
  for (const key of Object.keys(details)) if (details[key] === undefined) delete details[key];
  if (Object.keys(details).length) state.matchDetails[id] = details;
  else delete state.matchDetails[id];
}

// Captains may only touch their own team; admin any team.
function editableTeam(a, no) {
  const team = state.teams.find((t) => t.no === Number(no));
  if (!team) throw new Error('Баг олдсонгүй');
  if (a.role !== 'admin' && a.team !== team.no) throw new Error('Зөвхөн өөрийн багийг өөрчилнө');
  return team;
}

// Captains may report only their own team's matches, and only once the match has started.
function reportableMatch(a, id) {
  const match = getMatch(id);
  if (a.role !== 'admin') {
    if (![match.home, match.away].includes(a.team)) throw new Error('Зөвхөн өөрийн багийн тоглолтод оруулна');
    if (!match.startedAt) throw new Error('Тоглолт эхлээгүй байна');
  }
  return match;
}
const GAMES = [1, 2]; // BO2: one screenshot per game
function gameNo(value) {
  const game = Number(value);
  if (!GAMES.includes(game)) throw new Error('Тоглолтын дугаар буруу');
  return game;
}
function checkImage(buf, maxBytes) {
  if (!Buffer.isBuffer(buf)) throw new Error('Зураг сонгоно уу');
  if (buf.length > maxBytes) throw new Error(`Зураг ${Math.round(maxBytes / 1024)}KB-аас ихгүй байх ёстой`);
  const contentType = imageType(buf);
  if (!contentType) throw new Error('PNG, JPG эсвэл WEBP зураг оруулна уу');
  return contentType;
}
const MAX_SHOT_BYTES = 1024 * 1024;
const MAX_LOGO_BYTES = 512 * 1024;
function imageType(buf) { // raster only (no SVG), checked by magic bytes
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function youtubeVideoId(value) {
  const link = typeof value === 'string' ? value.trim() : '';
  if (!link) return '';
  let id;
  try {
    const url = new URL(link);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
      if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
        id = url.pathname === '/watch'
          ? url.searchParams.get('v')
          : url.pathname.match(/^\/(?:live|embed)\/([^/]+)\/?$/)?.[1];
      }
    }
  } catch {}
  if (!id || !/^[\w-]{11}$/.test(id)) throw new Error('YouTube бичлэг эсвэл live холбоос оруулна уу');
  return id;
}


// ---------- auth (stateless signed tokens) ----------
const sign = (u) => crypto.createHmac('sha256', SECRET).update(u.username + ':' + u.password).digest('hex').slice(0, 32);
const makeToken = (u) => u.username + '.' + sign(u);
function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [name, sig] = token.split('.');
  const u = ACCOUNTS.find((a) => a.username === name);
  if (!u || sign(u) !== sig) return null;
  return { username: u.username, role: u.role, team: u.team || null };
}

// ---------- draft logic ----------
const clean = (s, n = 40) => String(s || '').trim().slice(0, n);
const getP = (id) => state.players.find((p) => p.id === id);
const pickedIds = () => new Set(state.teams.flatMap((t) => t.players));

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function buildOrder(teamCount, poolSize) {
  const total = Math.min(poolSize, teamCount * 4);
  const order = [];
  for (let r = 0; order.length < total; r++) {
    const round = Array.from({ length: teamCount }, (_, i) => i + 1);
    if (r % 2 === 1) round.reverse();
    for (const t of round) if (order.length < total) order.push(t);
  }
  return order;
}

const COMPANIES = ['MCST', 'EM', 'TPG', 'TPI', 'FP', 'AA'];
function playerFrom(d) {
  const mmr = Math.max(0, Math.min(15000, parseInt(d.mmr, 10) || 0));
  const pos = Math.max(1, Math.min(5, parseInt(d.pos, 10) || 1));
  const sec = Math.max(1, Math.min(5, parseInt(d.sec, 10) || pos));
  const name = clean(d.name).toUpperCase();
  if (!name) throw new Error('Нэр оруулна уу');
  const company = String(d.company || '').trim().toUpperCase();
  if (!COMPANIES.includes(company)) throw new Error('Компани сонгоно уу');
  return { name, medal: clean(d.medal, 20) || 'Herald', mmr, pos, sec, company };
}

const actions = {
  setMatchCaster(a, data) {
    const match = getMatch(data.id);
    updateMatch(match.id, {
      caster: clean(data.caster, 80) || undefined,
      videoId: youtubeVideoId(data.youtubeUrl) || undefined,
    });
  },
  clearMatchCaster(a, data) {
    updateMatch(getMatch(data.id).id, { caster: undefined, videoId: undefined });
  },
  endMatch(a, data) {
    const match = getMatch(data.id);
    if (!match.startedAt) throw new Error('Тоглолт эхлээгүй байна');
    if (!match.endedAt) updateMatch(match.id, { endedAt: Date.now() });
  },
  reopenMatch(a, data) { // undo "end": back to live
    updateMatch(getMatch(data.id).id, { endedAt: undefined });
  },
  cancelMatchStart(a, data) { // undo an accidental start: back to not started
    const match = getMatch(data.id);
    if (match.result) throw new Error('Эхлээд үр дүнг арилгана уу');
    updateMatch(match.id, { startedAt: undefined, endedAt: undefined });
  },
  // BO2 result as the home team's game wins (2 = 2:0, 1 = 1:1, 0 = 0:2). Reporting ends the match.
  setMatchResult(a, data) {
    const match = reportableMatch(a, data.id);
    const home = Number(data.home);
    if (![0, 1, 2].includes(home)) throw new Error('Үр дүн буруу');
    const now = Date.now();
    updateMatch(match.id, {
      result: { home, away: 2 - home, by: a.username, at: now },
      startedAt: match.startedAt ?? now,
      endedAt: match.endedAt ?? now,
    });
  },
  clearMatchResult(a, data) { // admin only
    updateMatch(getMatch(data.id).id, { result: undefined });
  },
  async setMatchShot(a, data) {
    const match = reportableMatch(a, data.id);
    const game = gameNo(data.game);
    const contentType = checkImage(data.image, MAX_SHOT_BYTES);
    const updatedAt = new Date();
    await shotCollection.replaceOne({ _id: `${match.id}:${game}` }, { data: data.image, contentType, updatedAt }, { upsert: true });
    updateMatch(match.id, { shots: { ...match.shots, [game]: updatedAt.getTime() } });
  },
  async removeMatchShot(a, data) {
    const match = reportableMatch(a, data.id);
    const game = gameNo(data.game);
    await shotCollection.deleteOne({ _id: `${match.id}:${game}` });
    const shots = { ...match.shots };
    delete shots[game];
    updateMatch(match.id, { shots: Object.keys(shots).length ? shots : undefined });
  },
  setTeamName(a, data) { // empty resets to "Баг N"
    const team = editableTeam(a, data.no);
    const name = clean(data.name, 24).replace(/\s+/g, ' ');
    if (name && state.teams.some((t) => t !== team && t.name?.toLowerCase() === name.toLowerCase())) {
      throw new Error('Ийм нэртэй баг байна');
    }
    const from = team.name ?? null;
    if (name) team.name = name; else delete team.name;
    if (from === (name || null)) return null;
    return { log: { at: new Date(), teamNo: team.no, from, to: name || null, by: a.username, role: a.role } };
  },
  async setTeamLogo(a, data) {
    const team = editableTeam(a, data.no);
    const contentType = checkImage(data.image, MAX_LOGO_BYTES);
    const updatedAt = new Date();
    await logoCollection.replaceOne({ _id: team.no }, { data: data.image, contentType, updatedAt }, { upsert: true });
    team.logo = updatedAt.getTime(); // version for the image URL (cache busting)
  },
  async removeTeamLogo(a, data) {
    const team = editableTeam(a, data.no);
    await logoCollection.deleteOne({ _id: team.no });
    delete team.logo;
  },
  startMatch(a, data) {
    const match = getMatch(data.id);
    if (match.startedAt) return;
    updateMatch(match.id, { startedAt: Date.now() });
  },
  // ---- admin ----
  addPlayer(a, d) {
    if (state.phase !== 'setup') throw new Error('Тоглогчийг драфт эхлэхээс өмнө нэмнэ үү');
    const player = playerFrom(d);
    state.players.push({ id: 'p' + state.nextId++, ...player });
  },
  editPlayer(a, d) { const p = getP(d.id); if (!p) throw new Error('Тоглогч олдсонгүй'); Object.assign(p, playerFrom(d)); },
  deletePlayer(a, d) {
    if (state.phase !== 'setup') throw new Error('Драфтын үед устгах боломжгүй');
    state.players = state.players.filter((p) => p.id !== d.id);
    if (state.captains.includes(d.id)) {
      state.captains = state.captains.filter((c) => c !== d.id);
      state.captainsLocked = false;
    }
  },
  toggleCaptain(a, d) {
    if (state.phase !== 'setup') throw new Error('Драфт эхэлсэн байна');
    if (!getP(d.id)) return;
    if (state.captains.includes(d.id)) state.captains = state.captains.filter((c) => c !== d.id);
    else { if (state.captains.length >= state.teamCount) throw new Error(`Яг ${state.teamCount} ахлагч сонгоно`); state.captains.push(d.id); }
    state.captainsLocked = false;
  },
  lockCaptains() {
    if (state.phase !== 'setup') throw new Error('Драфт эхэлсэн байна');
    if (state.captains.length !== state.teamCount) throw new Error(`Яг ${state.teamCount} ахлагч сонгоно уу`);
    state.captainsLocked = true;
    state.captainOrder = shuffle(state.captains); // random: index 0 = Team 1
  },
  startDraft() {
    if (state.phase !== 'setup') throw new Error('Драфт аль хэдийн эхэлсэн');
    if (!state.captainsLocked) throw new Error('Эхлээд ахлагчдаа хадгална уу');
    if (state.players.length < MIN_PLAYERS) throw new Error(`Дор хаяж ${MIN_PLAYERS} тоглогч хэрэгтэй`);
    // team numbers decided randomly when captains were locked
    const valid = state.captainOrder && state.captainOrder.length === state.captains.length &&
      state.captains.every((c) => state.captainOrder.includes(c));
    if (!valid) state.captainOrder = shuffle(state.captains);
    const tiers = rankDraftTiers(state.players);
    if (state.captains.some((id) => !tiers[id])) {
      throw new Error('Ахлагч бүр эхний таван tier-д багтсан байх ёстой');
    }
    state.draftTiers = tiers;
    const caps = state.captainOrder.map(getP);
    state.teams = caps.map((c, i) => ({ no: i + 1, captainId: c.id, players: [c.id] }));
    state.order = buildOrder(state.teamCount, Object.keys(tiers).length - caps.length);
    state.pickIndex = 0; state.history = []; state.phase = state.order.length ? 'draft' : 'done';
  },
  undo() {
    if (state.phase === 'done') throw new Error('Драфт дууссан тул түгжигдсэн');
    const h = state.history.pop(); if (!h) throw new Error('Буцаах сонголт алга');
    const t = state.teams.find((x) => x.no === h.team); t.players = t.players.filter((p) => p !== h.playerId);
    state.pickIndex--; state.phase = 'draft';
  },
  resetDraft() {
    if (state.phase === 'done') throw new Error('Драфт дууссан тул түгжигдсэн');
    Object.assign(state, { phase: 'setup', teams: [], order: [], pickIndex: 0, history: [], draftTiers: null }); },
  setCompany(a, d) { // An empty value clears the company.
    const p = getP(d.id); if (!p) throw new Error('Тоглогч олдсонгүй');
    const c = String(d.company || '').trim().toUpperCase();
    if (c && !COMPANIES.includes(c)) throw new Error('Буруу компани');
    if (c) p.company = c; else delete p.company;
  },
  // ---- captain or admin ----
  pick(a, d) {
    if (state.phase !== 'draft') throw new Error('Драфт идэвхгүй байна');
    const teamNo = state.order[state.pickIndex];
    if (a.role === 'captain' && a.team !== teamNo) throw new Error(`Одоо Баг ${teamNo}-ийн ээлж`);
    const p = getP(d.playerId);
    if (!p || pickedIds().has(p.id)) throw new Error('Тоглогч сонгох боломжгүй');
    const team = state.teams.find((t) => t.no === teamNo);
    const conflict = draftTierConflict();
    if (conflict) throw new Error(conflict);
    const tier = state.draftTiers[p.id];
    if (!tier) throw new Error('Нөөц тоглогчийг сонгох боломжгүй');
    if (team.players.some((id) => state.draftTiers[id] === tier)) {
      throw new Error(`Танай баг Tier ${tier}-ээс тоглогч авсан байна`);
    }
    team.players.push(p.id);
    state.history.push({ team: teamNo, playerId: p.id, by: a.username, at: Date.now() });
    state.pickIndex++;
    if (state.pickIndex >= state.order.length) state.phase = 'done';
  },
};
// Captains: only their own team's name and image. Everything else is admin-only.
const CAPTAIN_ALLOWED = new Set([
  'setTeamName', 'setTeamLogo', 'removeTeamLogo', // own team
  'setMatchResult', 'setMatchShot', 'removeMatchShot', // own team's started matches
]);

// ---------- server ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.send('ok'));
function sendImage(res, doc) {
  if (!doc) return res.sendStatus(404);
  res.set({
    'Content-Type': doc.contentType,
    'Cache-Control': 'public, max-age=31536000, immutable', // URL carries ?v=<version>
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(Buffer.from(doc.data.buffer));
}
app.get('/team-logo/:no', async (req, res, next) => {
  try {
    const no = Number(req.params.no);
    if (!state?.teams.some((team) => team.no === no)) return res.sendStatus(404);
    sendImage(res, await logoCollection.findOne({ _id: no }));
  } catch (error) { next(error); }
});
app.get('/match-shot/:id/:game', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!GAMES.includes(Number(req.params.game)) || !state || !leagueMatches().some((m) => m.id === id)) return res.sendStatus(404);
    sendImage(res, await shotCollection.findOne({ _id: `${id}:${Number(req.params.game)}` }));
  } catch (error) { next(error); }
});
const server = http.createServer(app);
// Covers the 1MB result screenshot plus overhead.
const io = new Server(server, { cors: { origin: false }, maxHttpBufferSize: 1200 * 1024 });

// ---------- abuse limits ----------
// Per-IP limits are generous because an office shares one public IP.
const MAX_CONNECTIONS_PER_IP = 100;
const connectionsByIp = new Map();
function clientIp(socket) { // Render puts the client address first in X-Forwarded-For
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  return (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || socket.handshake.address;
}
// Fixed-window counter: `limit` hits per `windowMs` for each key.
function windowCounter(limit, windowMs) {
  const hits = new Map();
  const entry = (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset <= now) { e = { count: 0, reset: now + windowMs }; hits.set(key, e); }
    return e;
  };
  setInterval(() => {
    const now = Date.now();
    for (const [key, e] of hits) if (e.reset <= now) hits.delete(key);
  }, windowMs).unref();
  return { blocked: (key) => entry(key).count >= limit, hit: (key) => { entry(key).count++; } };
}
const newConnections = windowCounter(120, 60_000); // per IP
const loginFailuresByIp = windowCounter(20, 5 * 60_000);
const loginFailuresByUser = windowCounter(30, 5 * 60_000); // also stops guessing spread over many IPs
const actionRate = windowCounter(20, 10_000); // per socket
const TOO_MANY = 'Хэт олон хүсэлт. Түр хүлээгээд дахин оролдоно уу';

io.use((socket, next) => {
  const ip = clientIp(socket);
  const open = connectionsByIp.get(ip) || 0;
  if (open >= MAX_CONNECTIONS_PER_IP || newConnections.blocked(ip)) return next(new Error(TOO_MANY));
  newConnections.hit(ip);
  connectionsByIp.set(ip, open + 1);
  socket.data.ip = ip;
  socket.on('disconnect', () => {
    const left = (connectionsByIp.get(ip) || 1) - 1;
    if (left) connectionsByIp.set(ip, left); else connectionsByIp.delete(ip);
  });
  next();
});

function draftTierConflict() {
  if (!state.draftTiers) return null;
  for (const team of state.teams) {
    const used = new Set();
    for (const id of team.players) {
      const tier = state.draftTiers[id];
      if (!tier) return `Баг ${team.no} нөөц тоглогч авсан байна. Сонголтыг буцаана уу.`;
      if (used.has(tier)) return `Баг ${team.no} Tier ${tier}-ээс хоёр хүн авсан байна. Сонголтыг буцаана уу.`;
      used.add(tier);
    }
  }
  return null;
}

const statePayload = () => ({ ...state, matches: leagueMatches(), tierConflict: draftTierConflict() });
function sendState(socket, payload = statePayload()) {
  socket.emit('state', socket.data.acct?.role === 'admin' ? { ...payload, online: io.engine.clientsCount } : payload);
}
const broadcast = () => {
  const payload = statePayload();
  io.sockets.sockets.forEach((socket) => sendState(socket, payload));
};
// Joins/leaves only change the admins' online counter: batch them into one update per second
// instead of re-sending the whole state to everyone on every connection.
let onlineTimer = null;
function scheduleOnlineUpdate() {
  if (onlineTimer) return;
  onlineTimer = setTimeout(() => {
    onlineTimer = null;
    const payload = statePayload();
    io.sockets.sockets.forEach((socket) => { if (socket.data.acct?.role === 'admin') sendState(socket, payload); });
  }, 1000);
}
const latestNameLog = () => nameLogCollection.find({}, { projection: { _id: 0 } }).sort({ at: -1 }).limit(200).toArray();
async function sendNameLogToAdmins() {
  const admins = [...io.sockets.sockets.values()].filter((socket) => socket.data.acct?.role === 'admin');
  if (!admins.length) return;
  const entries = await latestNameLog().catch(() => null);
  if (entries) admins.forEach((socket) => socket.emit('teamNameLog', entries));
}
// Clients may send anything: never trust the payload shape or that the ack is a function.
const ackOf = (cb) => (typeof cb === 'function' ? cb : () => {});
const fields = (payload) => (payload && typeof payload === 'object' ? payload : {});

io.on('connection', (socket) => {
  socket.data.acct = verify(socket.handshake.auth && socket.handshake.auth.token);
  socket.emit('me', socket.data.acct);
  sendState(socket);
  scheduleOnlineUpdate();

  socket.on('login', (payload, cb) => {
    const reply = ackOf(cb);
    const { username, password } = fields(payload);
    const name = String(username || '').trim().toLowerCase().slice(0, 40);
    if (loginFailuresByIp.blocked(socket.data.ip) || loginFailuresByUser.blocked(name)) return reply({ error: TOO_MANY });
    const u = ACCOUNTS.find((x) => x.username === name && x.password === password);
    if (!u) {
      loginFailuresByIp.hit(socket.data.ip);
      loginFailuresByUser.hit(name);
      return reply({ error: 'Нэвтрэх нэр эсвэл нууц үг буруу' });
    }
    socket.data.acct = { username: u.username, role: u.role, team: u.team || null };
    reply({ token: makeToken(u), me: socket.data.acct });
    sendState(socket);
  });
  socket.on('logout', () => { socket.data.acct = null; socket.emit('me', null); sendState(socket); });

  socket.on('teamNameLog', async (_, cb) => {
    const reply = ackOf(cb);
    if (socket.data.acct?.role !== 'admin') return reply({ error: 'Зөвхөн админ' });
    if (actionRate.blocked(socket.id)) return reply({ error: TOO_MANY });
    actionRate.hit(socket.id);
    try { reply({ entries: await latestNameLog() }); } catch { reply({ error: 'Лог уншиж чадсангүй' }); }
  });

  // Actions run one at a time so an async save never interleaves with another change.
  // Cheap checks happen before queueing so junk requests cannot delay real ones.
  socket.on('action', (payload, cb) => {
    const reply = ackOf(cb);
    const { type, data } = fields(payload);
    const a = socket.data.acct;
    const fn = typeof type === 'string' && Object.hasOwn(actions, type) ? actions[type] : null;
    if (!a) return reply({ error: 'Нэвтэрнэ үү' });
    if (actionRate.blocked(socket.id)) return reply({ error: TOO_MANY });
    actionRate.hit(socket.id);
    if (!fn) return reply({ error: 'Үл мэдэгдэх үйлдэл' });
    if (a.role !== 'admin' && !CAPTAIN_ALLOWED.has(type)) return reply({ error: 'Зөвхөн админ' });
    actionQueue = actionQueue.then(async () => {
      try {
        let result;
        for (let attempt = 0; ; attempt++) {
          await pullState(); // start from what is in the database, not from memory
          const previousState = state;
          state = structuredClone(previousState);
          try {
            result = await fn(a, fields(data));
            if (await save()) break;
          } catch (error) {
            state = previousState;
            if (error.name?.startsWith('Mongo')) console.error('save failed', error);
            throw error;
          }
          state = previousState; // lost the race: re-read and apply again
          if (attempt === 4) throw new Error('Өөр өөрчлөлттэй давхцлаа, дахин оролдоно уу');
        }
        broadcast();
        if (result?.log) {
          await nameLogCollection.insertOne(result.log).catch((error) => console.error('name log failed', error));
          sendNameLogToAdmins();
        }
        reply({ ok: true });
      } catch (e) { reply({ error: e.name?.startsWith('Mongo') ? 'Хадгалж чадсангүй, дахин оролдоно уу' : e.message }); }
    });
  });
  socket.on('disconnect', scheduleOnlineUpdate);
});

let actionQueue = Promise.resolve();

(async () => {
  await connectDb();
  if (!(await pullState())) {
    // Empty database: seed it with the committed final draft (another process may win the race).
    state = structuredClone(FINAL_DRAFT);
    state.matchDetails = {};
    await stateCollection.insertOne({ _id: 'main', state, rev: 0, updatedAt: new Date() })
      .catch((error) => { if (error.code !== 11000) throw error; });
    await pullState();
  }
  // Pick up changes written by other processes and push them to this process's viewers.
  // Runs through the action queue so it never swaps state under an action in progress.
  setInterval(() => {
    actionQueue = actionQueue.then(() => pullState())
      .then((changed) => changed && broadcast())
      .catch((error) => console.error('sync failed', error.message));
  }, 30_000).unref();
  server.listen(PORT, () => console.log(`Snake draft running on http://localhost:${PORT} (storage: MongoDB ${MONGODB_DB})`));
})().catch((error) => {
  console.error('Startup failed', error);
  process.exit(1);
});
