'use strict';

/**
 * Неон Тривиадор — сервер.
 * Express отдаёт отдельные HTML-страницы, Socket.IO синхронизирует комнаты.
 * Состояние комнат хранится в памяти процесса (Map rooms по коду комнаты).
 * Игровая механика (замки, захват, битвы) — в game.js.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { createEngine, BOT_NAMES, MAPS, MAP_INDEX, AI_LEVELS, TEAM_NAMES } = require('./game');

// ---------- Конфигурация (всё необязательно) ----------
const num = (v, def, min, max) => {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
};

const CONFIG = {
  PORT: process.env.PORT || 3000,
  DEFAULT_ROUNDS: num(process.env.DEFAULT_ROUNDS, 4, 2, 8),
  DEFAULT_ANSWER_TIME: num(process.env.DEFAULT_ANSWER_TIME, 15, 10, 15),
  MAX_MEMBERS: 16, // всего в комнате вместе со зрителями
  ADMIN_PASSWORD: String(process.env.ADMIN_PASSWORD || '2315'), // пароль админки хоста
  LOBBY_GRACE_MS: 45 * 1000,
  HOST_GRACE_MS: 60 * 1000,
  ROOM_EMPTY_TTL_MS: 20 * 60 * 1000,
  ROOM_MAX_AGE_MS: 6 * 60 * 60 * 1000,
};

// Длительности этапов (мс). FAST=1 ускоряет всё для автотестов.
const FAST = process.env.FAST === '1';
const T = {
  INTRO: FAST ? 300 : 3500,
  PICK: num(process.env.PICK_TIME_MS, 15000, 1000, 60000),
  EXP_PICK: FAST ? 1500 : 10000,
  ATTACK: FAST ? 1500 : 15000,
  NUM: FAST ? 3000 : num(process.env.NUMBER_TIME_MS, 20000, 5000, 60000),
  LEAD: FAST ? 100 : 1200,
  NUM_REVEAL: FAST ? 300 : 5000,
  DUEL_REVEAL: FAST ? 300 : 3500,
  TIE_REVEAL: FAST ? 300 : 4500,
  RESULT: FAST ? 300 : 3200,
  LEADERBOARD: FAST ? 500 : num(process.env.LEADERBOARD_TIME_MS, 10000, 3000, 60000),
};
if (FAST) T.PICK = 1500;

const AVATARS = [
  'fox', 'cat', 'robot', 'alien', 'ninja', 'wizard',
  'dragon', 'panda', 'unicorn', 'ghost', 'astronaut', 'octopus',
];
const COLORS = 8; // красный, зелёный, синий, золотой, фиолетовый, бирюзовый, оранжевый, розовый

// ---------- База вопросов ----------
const QDB = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
const CHOICE = QDB.choice;
const NUMERIC = QDB.numeric;
const CHOICE_BY_ID = new Map(CHOICE.map((q) => [q.id, q]));
const NUMERIC_BY_ID = new Map(NUMERIC.map((q) => [q.id, q]));
const CATEGORIES = [...new Set(CHOICE.map((q) => q.category))];
console.log(`[questions] с вариантами: ${CHOICE.length}, на число: ${NUMERIC.length}, категорий: ${CATEGORIES.length}`);

// ---------- Утилиты ----------
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeRoomCode() {
  for (let attempt = 0; attempt < 1000; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('Не удалось создать код комнаты');
}

const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
const armies = (n) => `${n} ${plural(n, 'армия', 'армии', 'армий')}`;

const cleanNick = (nick) =>
  String(nick || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
const cleanId = (id) => {
  const s = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return s.length >= 8 ? s : null;
};
const normCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

// ---------- Комнаты ----------
/** @type {Map<string, any>} */
const rooms = new Map();

function createRoom(hostId) {
  const id = makeRoomCode();
  const room = {
    id,
    hostId,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    emptySince: null,
    phase: 'lobby', // lobby | game | leaderboard | finished
    settings: {
      rounds: CONFIG.DEFAULT_ROUNDS,
      time: CONFIG.DEFAULT_ANSWER_TIME,
      categories: CATEGORIES.slice(),
      map: MAPS[process.env.DEFAULT_MAP] ? process.env.DEFAULT_MAP : 'russia',
      mode: 'versus', // versus | teams | coop
      answerMode: 'individual', // individual | vote (для coop)
      difficulty: 'normal', // easy | normal | hard (для coop)
    },
    players: new Map(),
    // Для каждой новой комнаты — свой случайный порядок вопросов
    deckChoice: shuffle(CHOICE.map((q) => q.id)),
    deckNumeric: shuffle(NUMERIC.map((q) => q.id)),
    usedChoice: new Set(),
    usedNumeric: new Set(),
    game: null,
    admin: { authed: new Set(), show: false, fails: 0, lockUntil: 0 },
    banned: new Set(),
    timer: null,
    botTimers: [],
    phaseEndsAt: null,
    gameNo: 0,
  };
  rooms.set(id, room);
  return room;
}

// Следующий неиспользованный вопрос из колоды комнаты (вопросы не повторяются)
function drawFrom(room, deckKey, usedKey, all, byId, filter) {
  let idx = room[deckKey].findIndex((id) => !room[usedKey].has(id) && filter(byId.get(id)));
  if (idx === -1) {
    for (const id of [...room[usedKey]]) if (filter(byId.get(id))) room[usedKey].delete(id);
    room[deckKey] = shuffle(all.map((q) => q.id));
    idx = room[deckKey].findIndex((id) => !room[usedKey].has(id) && filter(byId.get(id)));
  }
  const id = room[deckKey][idx];
  room[deckKey].splice(idx, 1);
  room[usedKey].add(id);
  return byId.get(id);
}

function drawChoice(room) {
  const allowed = new Set(room.settings.categories.length ? room.settings.categories : CATEGORIES);
  return drawFrom(room, 'deckChoice', 'usedChoice', CHOICE, CHOICE_BY_ID, (q) => allowed.has(q.category));
}

function drawNumeric(room) {
  return drawFrom(room, 'deckNumeric', 'usedNumeric', NUMERIC, NUMERIC_BY_ID, () => true);
}

const membersArray = (room) => [...room.players.values()].sort((a, b) => a.joinedAt - b.joinedAt);
const activePlayers = (room) => membersArray(room).filter((p) => !p.spectator);
// Сколько армий помещается на карте (зависит от числа территорий)
const mapMax = (room) => (MAPS[room.settings.map] ? MAPS[room.settings.map].maxPlayers : 4);
const maxPlayers = (room) => (room.settings.mode === 'versus' ? mapMax(room) : CONFIG.MAX_MEMBERS);
// В режиме команд: столько команд, чтобы в каждой было 2–3 человека и все поместились на карту
const teamsCount = (room) => Math.max(2, Math.min(mapMax(room), Math.floor(activePlayers(room).length / 2)));

function normalizeTeams(room) {
  if (room.settings.mode !== 'teams') return;
  const n = teamsCount(room);
  const sizes = new Array(n).fill(0);
  const act = activePlayers(room);
  act.forEach((p) => {
    if (p.teamIdx != null && p.teamIdx < n) sizes[p.teamIdx]++;
  });
  act.forEach((p) => {
    if (p.teamIdx == null || p.teamIdx >= n) {
      const i = sizes.indexOf(Math.min(...sizes));
      p.teamIdx = i;
      sizes[i]++;
    }
  });
}

function shuffleTeams(room) {
  const n = teamsCount(room);
  shuffle(activePlayers(room)).forEach((p, i) => (p.teamIdx = i % n));
}

function freeColor(room) {
  if (room.settings.mode !== 'versus') return null;
  const used = new Set(activePlayers(room).map((p) => p.color));
  for (let c = 0; c < COLORS; c++) if (!used.has(c)) return c;
  return null;
}

function publicState(room, forPlayerId) {
  engine.computeScores(room);
  const players = membersArray(room).concat(room.phase !== 'lobby' ? engine.virtualPlayers(room) : []).map((p) => ({
    id: p.id,
    nick: p.nick,
    avatar: p.avatar,
    color: p.color,
    teamIdx: p.teamIdx == null ? null : p.teamIdx,
    isBot: !!p.isBot,
    virtual: !!p.virtual,
    spectator: !!p.spectator,
    connected: p.connected,
    isHost: p.id === room.hostId,
    eliminated: !!p.eliminated,
    score: p.score || 0,
    lands: p.lands || 0,
    castleHp: p.castleHp || 0,
    correct: p.correct || 0,
    rank: p.rank || 1,
    prevRank: p.prevRank || 1,
  }));
  const me = forPlayerId ? room.players.get(forPlayerId) : null;
  return {
    id: room.id,
    phase: room.phase,
    hostId: room.hostId,
    settings: room.settings,
    allCategories: CATEGORIES,
    avatars: AVATARS,
    maxPlayers: maxPlayers(room),
    mapMax: mapMax(room),
    teamsCount: room.settings.mode === 'teams' ? teamsCount(room) : 0,
    teamNames: TEAM_NAMES,
    maps: MAP_INDEX,
    aiLevels: Object.fromEntries(Object.entries(AI_LEVELS).map(([k, v]) => [k, v.name])),
    players,
    phaseEndsAt: room.phaseEndsAt,
    serverNow: Date.now(),
    gameNo: room.gameNo,
    game: room.game && room.phase !== 'lobby' ? engine.publicGame(room, forPlayerId) : null,
    me: me
      ? {
          id: me.id,
          nick: me.nick,
          avatar: me.avatar,
          color: me.color,
          spectator: !!me.spectator,
          isHost: me.id === room.hostId,
          isAdmin: me.id === room.hostId && room.admin.authed.has(me.id),
          adminShow: room.admin.show,
        }
      : null,
  };
}

function broadcast(room) {
  room.lastActivity = Date.now();
  for (const p of room.players.values()) {
    if (!p.sockets || !p.sockets.size) continue;
    const st = publicState(room, p.id);
    for (const sid of p.sockets) io.to(sid).emit('room:state', st);
  }
}

function clearTimer(room) {
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
  room.phaseEndsAt = null;
}

function schedule(room, ms, fn) {
  if (room.timer) clearTimeout(room.timer);
  room.phaseEndsAt = Date.now() + ms;
  room.timer = setTimeout(() => {
    room.timer = null;
    try {
      fn();
    } catch (e) {
      console.error('[timer]', e);
    }
  }, ms);
}

const engine = createEngine({ broadcast, schedule, clearTimer, drawChoice, drawNumeric, shuffle, T });

function ensureHost(room) {
  const host = room.players.get(room.hostId);
  if (host && !host.isBot && (host.connected || Date.now() - (host.disconnectedAt || 0) < CONFIG.HOST_GRACE_MS)) return false;
  const candidate = membersArray(room).find((p) => p.connected && !p.isBot);
  if (candidate && candidate.id !== room.hostId) {
    room.hostId = candidate.id;
    return true;
  }
  return false;
}

function uniqueNick(room, nick, selfId) {
  const taken = new Set([...room.players.values()].filter((p) => p.id !== selfId).map((p) => p.nick.toLowerCase()));
  if (!taken.has(nick.toLowerCase())) return nick;
  for (let i = 2; i < 100; i++) {
    const n = `${nick.slice(0, 13)} ${i}`;
    if (!taken.has(n.toLowerCase())) return n;
  }
  return nick;
}

function addMember(room, playerId, nick, extra) {
  // в лобби садятся все: если армий больше, чем мест на карте, лобби предложит варианты
  const spectator = room.phase !== 'lobby' || activePlayers(room).length >= CONFIG.MAX_MEMBERS;
  const p = Object.assign(
    {
      id: playerId,
      nick: uniqueNick(room, nick, playerId),
      avatar: null,
      color: spectator ? null : freeColor(room),
      spectator,
      isBot: false,
      eliminated: false,
      score: 0,
      lands: 0,
      castleHp: 0,
      correct: 0,
      rank: 1,
      prevRank: 1,
      connected: false,
      disconnectedAt: null,
      joinedAt: Date.now(),
      sockets: new Set(),
    },
    extra || {}
  );
  room.players.set(playerId, p);
  normalizeTeams(room);
  return p;
}

function backToLobby(room, promote = true) {
  clearTimer(room);
  engine.clearBots(room);
  room.phase = 'lobby';
  room.game = null;
  for (const p of [...room.players.values()]) {
    if (!p.isBot && !p.connected && p.disconnectedAt && Date.now() - p.disconnectedAt > CONFIG.LOBBY_GRACE_MS) {
      room.players.delete(p.id);
      continue;
    }
    Object.assign(p, { eliminated: false, score: 0, lands: 0, castleHp: 0, correct: 0, rank: 1, prevRank: 1 });
    p.nick = p.nick.replace(/ \(бот\)$/, '');
  }
  // зрители занимают освободившиеся места
  for (const p of promote ? membersArray(room) : []) {
    if (p.spectator && !p.isBot && activePlayers(room).length < maxPlayers(room)) {
      p.spectator = false;
      p.color = freeColor(room);
    }
  }
  normalizeTeams(room);
  ensureHost(room);
  broadcast(room);
}

// ---------- Express ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

const PAGES = path.join(__dirname, 'public', 'pages');
const sendPage = (file) => (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(PAGES, file));
};

app.get('/', sendPage('index.html'));
app.get('/character-select', sendPage('character-select.html'));
app.get('/lobby', sendPage('lobby.html'));
app.get('/game', sendPage('game.html'));
app.get('/leaderboard', sendPage('leaderboard.html'));
app.get('/result', sendPage('result.html'));

app.get('/room/:code', (req, res) => {
  res.redirect(302, `/?room=${encodeURIComponent(normCode(req.params.code))}`);
});

app.get('/api/room/:code', (req, res) => {
  const room = rooms.get(normCode(req.params.code));
  if (!room) return res.status(404).json({ exists: false });
  res.json({
    exists: true,
    phase: room.phase,
    players: activePlayers(room).length,
    members: room.players.size,
    full: room.players.size >= CONFIG.MAX_MEMBERS,
    seats: room.phase === 'lobby' && activePlayers(room).length < maxPlayers(room),
    mode: room.settings.mode,
    map: room.settings.map,
  });
});

app.get('/health', (req, res) =>
  res.json({ ok: true, rooms: rooms.size, choice: CHOICE.length, numeric: NUMERIC.length, maps: MAP_INDEX })
);

app.use(
  express.static(path.join(__dirname, 'public'), {
    index: false,
    setHeaders(res, filePath) {
      if (/\.(html|js|css|json)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=604800');
    },
  })
);

app.use((req, res) => res.redirect('/'));

// ---------- Socket.IO ----------
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,
  pingTimeout: 8000,
  connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000 },
});

io.on('connection', (socket) => {
  socket.data.roomId = null;
  socket.data.playerId = null;

  const ack = (cb, payload) => typeof cb === 'function' && cb(payload);
  const ctx = () => {
    const room = rooms.get(socket.data.roomId);
    const player = room ? room.players.get(socket.data.playerId) : null;
    return { room, player };
  };
  const isHost = (room, player) => room && player && room.hostId === player.id;

  function attach(room, player) {
    if (socket.data.roomId && socket.data.roomId !== room.id) detach();
    socket.data.roomId = room.id;
    socket.data.playerId = player.id;
    socket.join(room.id);
    player.sockets.add(socket.id);
    player.connected = true;
    player.disconnectedAt = null;
    room.emptySince = null;
  }

  function detach() {
    const { room, player } = ctx();
    if (!room) return;
    socket.leave(room.id);
    if (player) {
      player.sockets.delete(socket.id);
      if (!player.sockets.size && !player.isBot) {
        player.connected = false;
        player.disconnectedAt = Date.now();
        scheduleCleanup(room, player.id);
      }
    }
    if (![...room.players.values()].some((p) => p.connected && !p.isBot)) room.emptySince = Date.now();
    socket.data.roomId = null;
    socket.data.playerId = null;
    broadcast(room);
  }

  socket.on('time:sync', (_, cb) => ack(cb, { serverNow: Date.now() }));

  socket.on('room:create', (data, cb) => {
    const playerId = cleanId(data && data.playerId);
    const nick = cleanNick(data && data.nick);
    if (!playerId) return ack(cb, { ok: false, error: 'Нет идентификатора игрока' });
    if (!nick) return ack(cb, { ok: false, error: 'Введите никнейм' });
    const room = createRoom(playerId);
    const player = addMember(room, playerId, nick);
    attach(room, player);
    console.log(`[room] ${room.id} создана игроком ${player.nick}`);
    ack(cb, { ok: true, roomId: room.id, state: publicState(room, playerId) });
    broadcast(room);
  });

  socket.on('room:join', (data, cb) => {
    const room = rooms.get(normCode(data && data.roomId));
    const playerId = cleanId(data && data.playerId);
    const nick = cleanNick(data && data.nick);
    if (!room) return ack(cb, { ok: false, error: 'Комната не найдена', code: 'NO_ROOM' });
    if (!playerId) return ack(cb, { ok: false, error: 'Нет идентификатора игрока' });
    let player = room.players.get(playerId);
    if (room.banned.has(playerId)) return ack(cb, { ok: false, error: 'Хост исключил тебя из этой комнаты', code: 'BANNED' });
    if (!player) {
      if (!nick) return ack(cb, { ok: false, error: 'Введите никнейм', code: 'NEED_NICK' });
      if (room.players.size >= CONFIG.MAX_MEMBERS) return ack(cb, { ok: false, error: 'Комната заполнена', code: 'FULL' });
      player = addMember(room, playerId, nick);
      console.log(`[room] ${room.id}: вошёл ${player.nick}${player.spectator ? ' (зритель)' : ''}`);
    } else if (nick && nick !== player.nick && !player.isBot) {
      player.nick = uniqueNick(room, nick, playerId);
    }
    if (player.isBot && !player.botFromStart) {
      // игрок вернулся после того, как его заменил бот
      player.isBot = false;
      player.nick = player.nick.replace(/ \(бот\)$/, '');
    }
    attach(room, player);
    ensureHost(room);
    ack(cb, { ok: true, roomId: room.id, state: publicState(room, playerId) });
    broadcast(room);
  });

  socket.on('room:leave', (_, cb) => {
    const { room, player } = ctx();
    if (room && player) {
      player.sockets.delete(socket.id);
      socket.leave(room.id);
      socket.data.roomId = null;
      socket.data.playerId = null;
      removeFromRoom(room, player);
      normalizeTeams(room);
      ensureHost(room);
      if (![...room.players.values()].some((p) => !p.isBot)) {
        clearTimer(room);
        engine.clearBots(room);
        rooms.delete(room.id);
      } else broadcast(room);
    }
    ack(cb, { ok: true });
  });

  socket.on('player:avatar', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player) return ack(cb, { ok: false, error: 'Вы не в комнате' });
    const avatar = String((data && data.avatar) || '');
    if (!AVATARS.includes(avatar)) return ack(cb, { ok: false, error: 'Неизвестный персонаж' });
    const takenBy = [...room.players.values()].find((p) => p.avatar === avatar && p.id !== player.id);
    if (takenBy) return ack(cb, { ok: false, error: `Этого персонажа уже выбрал ${takenBy.nick}` });
    player.avatar = avatar;
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('player:nick', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player) return ack(cb, { ok: false });
    const nick = cleanNick(data && data.nick);
    if (!nick) return ack(cb, { ok: false, error: 'Пустой ник' });
    player.nick = uniqueNick(room, nick, player.id);
    ack(cb, { ok: true, nick: player.nick });
    broadcast(room);
  });

  // Зритель ↔ игрок в лобби
  socket.on('player:seat', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player || room.phase !== 'lobby') return ack(cb, { ok: false });
    if (data && data.spectate) {
      player.spectator = true;
      player.color = null;
    } else {
      if (activePlayers(room).length >= maxPlayers(room)) return ack(cb, { ok: false, error: 'Все места уже заняты' });
      player.spectator = false;
      player.color = freeColor(room);
    }
    normalizeTeams(room);
    ack(cb, { ok: true });
    broadcast(room);
  });

  // Режим команд: игрок сам переходит в другую команду
  socket.on('player:team', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player || room.phase !== 'lobby' || room.settings.mode !== 'teams' || player.spectator) return ack(cb, { ok: false });
    const idx = parseInt(data && data.idx, 10);
    if (!(idx >= 0 && idx < teamsCount(room))) return ack(cb, { ok: false });
    player.teamIdx = idx;
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('room:teams-shuffle', (_, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player) || room.phase !== 'lobby') return ack(cb, { ok: false });
    shuffleTeams(room);
    ack(cb, { ok: true });
    broadcast(room);
  });

  // Карта маленькая, а людей много: последние вошедшие становятся зрителями
  socket.on('room:spectate-extra', (_, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player) || room.phase !== 'lobby') return ack(cb, { ok: false });
    const act = activePlayers(room);
    const max = mapMax(room);
    const keep = [room.players.get(room.hostId)].concat(act.filter((p) => p.id !== room.hostId)).filter(Boolean).slice(0, max);
    for (const p of act) {
      if (keep.includes(p)) continue;
      if (p.isBot) room.players.delete(p.id);
      else Object.assign(p, { spectator: true, color: null });
    }
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('room:bot-add', (_, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player) || room.phase !== 'lobby') return ack(cb, { ok: false, error: 'Только хост в лобби' });
    if (room.settings.mode === 'coop') return ack(cb, { ok: false, error: 'В командном режиме ваш соперник — ИИ' });
    if (room.settings.mode !== 'versus') return ack(cb, { ok: false, error: 'Боты играют только в режиме «каждый сам за себя»' });
    if (activePlayers(room).length >= mapMax(room)) return ack(cb, { ok: false, error: `На этой карте максимум ${armies(mapMax(room))}` });
    if (room.players.size >= CONFIG.MAX_MEMBERS) return ack(cb, { ok: false, error: 'Комната заполнена' });
    const usedAv = new Set([...room.players.values()].map((p) => p.avatar));
    const avatar = shuffle(AVATARS).find((a) => !usedAv.has(a));
    const usedNames = new Set([...room.players.values()].map((p) => p.nick));
    const nick = BOT_NAMES.find((n) => !usedNames.has(n)) || 'Бот';
    const id = 'bot' + crypto.randomBytes(6).toString('hex');
    addMember(room, id, nick, { avatar, isBot: true, botFromStart: true, connected: true });
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('room:bot-remove', (data, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player) || room.phase !== 'lobby') return ack(cb, { ok: false });
    const bot = room.players.get(String((data && data.id) || ''));
    if (bot && bot.isBot) room.players.delete(bot.id);
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('room:settings', (data, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player)) return ack(cb, { ok: false, error: 'Только хост меняет настройки' });
    if (room.phase !== 'lobby') return ack(cb, { ok: false, error: 'Игра уже идёт' });
    const s = room.settings;
    if (data.rounds != null) s.rounds = num(data.rounds, s.rounds, 2, 8);
    if (data.time != null) s.time = num(data.time, s.time, 10, 15);
    if (data.map != null && MAPS[data.map]) s.map = data.map;
    if (data.answerMode === 'individual' || data.answerMode === 'vote') s.answerMode = data.answerMode;
    if (AI_LEVELS[data.difficulty]) s.difficulty = data.difficulty;
    if (['versus', 'teams', 'coop'].includes(data.mode)) {
      s.mode = data.mode;
      if (s.mode !== 'versus') {
        // в командных режимах ботов нет, цвета армий выдаются командам
        for (const p of [...room.players.values()]) if (p.isBot) room.players.delete(p.id);
        for (const p of room.players.values()) p.color = null;
        for (const p of membersArray(room)) if (p.spectator && p.avatar) p.spectator = false;
        if (s.mode === 'teams') shuffleTeams(room);
      } else {
        for (const p of activePlayers(room)) p.color = null;
        for (const p of activePlayers(room)) p.color = freeColor(room);
      }
    }
    normalizeTeams(room);
    if (Array.isArray(data.categories)) {
      const cats = data.categories.filter((c) => CATEGORIES.includes(c));
      s.categories = cats.length ? cats : CATEGORIES.slice();
    }
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('game:start', (_, cb) => {
    const { room, player } = ctx();
    if (!room || !player) return ack(cb, { ok: false, error: 'Вы не в комнате' });
    if (!isHost(room, player)) return ack(cb, { ok: false, error: 'Только хост может начать игру' });
    if (room.phase !== 'lobby') return ack(cb, { ok: false, error: 'Игра уже идёт' });
    // отключившиеся без персонажа — в зрители
    for (const p of activePlayers(room)) if (!p.avatar && !p.connected) Object.assign(p, { spectator: true, color: null });
    const act = activePlayers(room);
    if (room.settings.mode !== 'coop' && act.length < 2) return ack(cb, { ok: false, error: 'Нужно минимум 2 игрока — позови друга или добавь бота' });
    if (room.settings.mode === 'versus' && act.length > mapMax(room)) {
      return ack(cb, { ok: false, code: 'TOO_MANY', error: `На этой карте помещается ${armies(mapMax(room))}, а вас ${act.length}` });
    }
    normalizeTeams(room);
    if (room.settings.mode === 'teams' && new Set(act.map((p) => p.teamIdx)).size < 2) return ack(cb, { ok: false, error: 'Нужно хотя бы 2 команды' });
    if (!act.length) return ack(cb, { ok: false, error: 'В команде пока никого' });
    if (act.some((p) => !p.avatar)) return ack(cb, { ok: false, error: 'Не все выбрали персонажа' });
    room.gameNo += 1;
    console.log(`[room] ${room.id}: старт, игроков ${act.length}`);
    ack(cb, { ok: true });
    engine.start(room);
  });

  socket.on('game:pick', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player) return ack(cb, { ok: false });
    ack(cb, engine.pick(room, player.id, String((data && data.id) || '')));
  });

  socket.on('game:answer', (data, cb) => {
    const { room, player } = ctx();
    if (!room || !player) return ack(cb, { ok: false });
    ack(cb, engine.answer(room, player.id, data || {}));
  });

  socket.on('game:next', (_, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player)) return ack(cb, { ok: false });
    engine.skipLeaderboard(room);
    ack(cb, { ok: true });
  });

  // ---------- Админка хоста (вход по паролю) ----------
  socket.on('admin:auth', (data, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player)) return ack(cb, { ok: false, error: 'Админка доступна только хосту' });
    const a = room.admin;
    if (Date.now() < a.lockUntil) return ack(cb, { ok: false, error: `Слишком много попыток. Подожди ${Math.ceil((a.lockUntil - Date.now()) / 1000)} с` });
    if (String((data && data.password) || '') !== CONFIG.ADMIN_PASSWORD) {
      a.fails += 1;
      if (a.fails >= 5) {
        a.fails = 0;
        a.lockUntil = Date.now() + 60 * 1000;
      }
      return ack(cb, { ok: false, error: 'Неверный пароль' });
    }
    a.fails = 0;
    a.authed.add(player.id);
    ack(cb, { ok: true });
    broadcast(room);
  });

  socket.on('admin:action', (data, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player) || !room.admin.authed.has(player.id)) return ack(cb, { ok: false, error: 'Нет доступа к админке' });
    const act = String((data && data.action) || '');
    const notice = (text) => io.to(room.id).emit('room:notice', { text });
    const inGame = room.game && room.phase !== 'lobby' && room.phase !== 'finished';
    let res = { ok: true };
    switch (act) {
      case 'show': // видеть правильные ответы — только хосту, остальные не знают
        room.admin.show = !!(data && data.on);
        broadcast(room);
        break;
      case 'pause':
        res = inGame ? engine.pause(room) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice('⏸ Хост поставил игру на паузу');
        break;
      case 'resume':
        res = inGame ? engine.resume(room) : { ok: false };
        if (res.ok) notice('▶ Игра продолжается');
        break;
      case 'extend': {
        const sec = Math.max(5, Math.min(60, parseInt(data && data.sec, 10) || 10));
        res = inGame ? engine.extend(room, sec * 1000) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice(`⏱ Хост добавил ${sec} секунд`);
        break;
      }
      case 'skip':
        res = inGame ? engine.skipStage(room) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice('⏭ Хост пропустил этап');
        break;
      case 'replace':
        res = inGame ? engine.replaceQuestion(room) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice('🔄 Хост заменил вопрос');
        break;
      case 'score': {
        const delta = Math.max(-1000, Math.min(1000, parseInt(data && data.delta, 10) || 0));
        res = inGame || room.phase === 'finished' ? engine.adjustScore(room, String(data && data.side), delta) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice(`${delta >= 0 ? '🎁' : '⚖️'} Хост: ${res.nick} ${delta >= 0 ? '+' : ''}${delta} очков`);
        break;
      }
      case 'end':
        res = inGame ? (engine.finish(room), { ok: true }) : { ok: false, error: 'Игра не идёт' };
        if (res.ok) notice('🏁 Хост завершил игру досрочно');
        break;
      case 'kick': {
        const target = room.players.get(String(data && data.id));
        if (!target || target.id === player.id) {
          res = { ok: false, error: 'Нельзя исключить' };
          break;
        }
        for (const sid of target.sockets || []) {
          io.to(sid).emit('room:kicked', {});
          const sk = io.sockets.sockets.get(sid);
          if (sk) {
            sk.leave(room.id);
            sk.data.roomId = null;
            sk.data.playerId = null;
          }
        }
        if (!target.isBot) room.banned.add(target.id);
        removeFromRoom(room, target);
        normalizeTeams(room);
        notice(`🚫 ${target.nick} исключён из комнаты`);
        broadcast(room);
        break;
      }
      case 'host': {
        const target = room.players.get(String(data && data.id));
        if (!target || target.isBot || !target.connected) {
          res = { ok: false, error: 'Передать можно только подключённому игроку' };
          break;
        }
        room.hostId = target.id;
        notice(`👑 Новый хост — ${target.nick}`);
        broadcast(room);
        break;
      }
      case 'next':
        engine.skipLeaderboard(room);
        break;
      default:
        res = { ok: false, error: 'Неизвестное действие' };
    }
    ack(cb, res);
  });

  socket.on('game:restart', (data, cb) => {
    const { room, player } = ctx();
    if (!isHost(room, player)) return ack(cb, { ok: false, error: 'Только хост' });
    if (room.phase !== 'finished') return ack(cb, { ok: false });
    if (data && data.toLobby) {
      backToLobby(room);
    } else {
      backToLobby(room, false);
      const act = activePlayers(room);
      if (act.length >= (room.settings.mode === 'coop' ? 1 : 2) && act.every((p) => p.avatar)) {
        room.gameNo += 1;
        engine.start(room);
      }
    }
    ack(cb, { ok: true });
  });

  socket.on('disconnect', () => detach());
});

// Игрок уходит из комнаты (сам или его исключил хост)
function removeFromRoom(room, player) {
  const g = room.phase !== 'lobby' && !player.spectator ? room.game : null;
  if (g && Object.values(g.sides).some((m) => m.includes(player.id))) {
    engine.replaceWithBot(room, player.id); // убираем из команды, команда играет дальше
    room.players.delete(player.id);
  } else if (g && g.order.includes(player.id)) {
    engine.replaceWithBot(room, player.id); // на карте его заменяет бот
    player.sockets = new Set();
  } else {
    room.players.delete(player.id);
  }
}

function scheduleCleanup(room, playerId) {
  setTimeout(() => {
    if (!rooms.has(room.id)) return;
    const p = room.players.get(playerId);
    if (!p || p.connected) return;
    let changed = false;
    if (room.phase === 'lobby' && Date.now() - p.disconnectedAt >= CONFIG.LOBBY_GRACE_MS) {
      room.players.delete(playerId);
      changed = true;
    }
    if (ensureHost(room)) changed = true;
    if (changed) broadcast(room);
  }, Math.max(CONFIG.LOBBY_GRACE_MS, CONFIG.HOST_GRACE_MS) + 500);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    const empty = room.emptySince && now - room.emptySince > CONFIG.ROOM_EMPTY_TTL_MS;
    const old = now - room.createdAt > CONFIG.ROOM_MAX_AGE_MS && now - room.lastActivity > 10 * 60 * 1000;
    if (empty || old || !room.players.size) {
      clearTimer(room);
      engine.clearBots(room);
      rooms.delete(id);
      console.log(`[room] ${id} удалена`);
    }
  }
}, 60 * 1000).unref();

server.listen(CONFIG.PORT, () => {
  console.log(`[server] Неон Тривиадор запущен на порту ${CONFIG.PORT}`);
});

module.exports = { app, server };
