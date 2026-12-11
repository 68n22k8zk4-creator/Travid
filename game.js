'use strict';

/**
 * Движок «Тривиадора».
 *
 * Режимы (room.settings.mode):
 *  versus — каждый сам за себя (число армий зависит от карты, можно с ботами)
 *  teams  — люди разбиты на команды по 2–3 человека, команды воюют друг с другом
 *  coop   — все люди в одной команде против ИИ
 * В командах армией управляет «капитан хода» (по очереди), а на вопросы отвечают все:
 *   answerMode = individual — каждый отвечает сам; ответ команды засчитан, если верно ответил
 *                хотя бы один; каждый верный ответ даёт команде +50 очков;
 *              = vote       — голосование: засчитывается вариант большинства, при равенстве —
 *                случайный из лидирующих (в вопросах на число — медиана ответов).
 *
 * Этапы (room.game.stage): intro → castle → expand-q → expand-reveal → expand-pick → …
 *   → attack-pick → duel-q → duel-reveal → [tie-q → tie-reveal] → battle-result → … → finished
 */

const fs = require('fs');
const path = require('path');

// ---------- Карты ----------
const MAP_DIR = path.join(__dirname, 'public', 'maps');
const MAP_INDEX = JSON.parse(fs.readFileSync(path.join(MAP_DIR, 'index.json'), 'utf8'));
const MAPS = {};
for (const m of MAP_INDEX) {
  const data = JSON.parse(fs.readFileSync(path.join(MAP_DIR, m.id + '.json'), 'utf8'));
  const terr = data.territories.map((t) => ({ id: t.id, name: t.name, n: t.n }));
  MAPS[m.id] = { id: m.id, name: data.name, flag: data.flag, maxPlayers: m.maxPlayers, list: terr, byId: Object.fromEntries(terr.map((t) => [t.id, t])) };
}

const BOT_NAMES = ['Бот Вольт', 'Бот Пиксель', 'Бот Квант', 'Бот Нейрон', 'Бот Байт'];
const CASTLE_VALUE = 1000;
const LAND_VALUE = 200;
const DEFENSE_BONUS = 100;
const CASTLE_HP = 3;
const TEAM_ANSWER_BONUS = 50;
const AI_LEVELS = {
  easy: { name: 'Лёгкий', acc: 0.5, noise: 0.35, years: 60 },
  normal: { name: 'Средний', acc: 0.65, noise: 0.2, years: 30 },
  hard: { name: 'Сложный', acc: 0.8, noise: 0.1, years: 12 },
};
const TEAM_COLOR = 2; // синий
const AI_COLOR = 0; // красный
const TEAM_NAMES = ['Красные', 'Зелёные', 'Синие', 'Золотые', 'Фиолетовые', 'Бирюзовые', 'Оранжевые', 'Розовые'];

function createEngine(deps) {
  const { broadcast, schedule, clearTimer, drawChoice, drawNumeric, shuffle, T } = deps;
  const rnd = (arr) => arr[Math.floor(Math.random() * arr.length)];

  // ---------- Вспомогательные ----------
  const player = (room, id) => room.players.get(id) || (room.game && room.game.virtual[id]) || null;
  const map = (room) => MAPS[room.game.mapId];
  const alive = (room) => room.game.order.filter((id) => {
    const p = player(room, id);
    return p && !p.eliminated;
  });
  const owned = (room, pid) => Object.keys(room.game.terr).filter((id) => room.game.terr[id].owner === pid);
  const free = (room) => Object.keys(room.game.terr).filter((id) => !room.game.terr[id].owner);
  const allParticipants = (room) => [...room.players.values(), ...Object.values((room.game && room.game.virtual) || {})];

  function computeScores(room) {
    const g = room.game;
    for (const p of allParticipants(room)) {
      p.score = p.bonus || 0;
      p.lands = 0;
      p.castleHp = 0;
    }
    if (!g) return;
    for (const t of Object.values(g.terr)) {
      const p = t.owner && player(room, t.owner);
      if (!p) continue;
      p.score += t.value;
      p.lands += 1;
      if (t.castle) p.castleHp = t.hp;
    }
  }

  function rankPlayers(room) {
    computeScores(room);
    const list = room.game.order.map((id) => player(room, id)).filter(Boolean);
    list.sort((a, b) => b.score - a.score || b.lands - a.lands || (b.correct || 0) - (a.correct || 0));
    let last = null;
    let r = 0;
    list.forEach((p, i) => {
      if (p.score !== last) {
        r = i + 1;
        last = p.score;
      }
      p.rank = r;
    });
    return list;
  }

  // Члены «стороны»: в coop у команды много людей, иначе — сам игрок
  function members(room, sideId) {
    const g = room.game;
    return g.sides[sideId] ? g.sides[sideId].slice() : [sideId];
  }

  // ---------- Этапы ----------
  function setStage(room, stage, ms, next) {
    const g = room.game;
    g.stage = stage;
    g.stageDuration = ms || 0;
    g.stageEndsAt = ms ? Date.now() + ms : null;
    g.next = next || null;
    g.seq += 1;
    clearBots(room);
    if (ms && next) schedule(room, ms, next);
    else clearTimer(room);
    runBots(room);
    broadcast(room);
  }

  function start(room) {
    const s = room.settings;
    const humans = [...room.players.values()].filter((p) => !p.spectator);
    const mapId = MAPS[s.map] ? s.map : 'russia';
    const g = {
      mode: ['coop', 'teams'].includes(s.mode) ? s.mode : 'versus',
      answerMode: s.answerMode === 'vote' ? 'vote' : 'individual',
      difficulty: AI_LEVELS[s.difficulty] ? s.difficulty : 'normal',
      mapId,
      mapName: MAPS[mapId].name,
      order: [],
      sides: {},
      virtual: {},
      captain: null,
      capIdx: {},
      paused: null,
      terr: Object.fromEntries(MAPS[mapId].list.map((t) => [t.id, { owner: null, value: 0, castle: false, hp: 0 }])),
      stage: null,
      stageEndsAt: null,
      stageDuration: 0,
      round: 0,
      totalRounds: s.rounds,
      turn: 0,
      turnPid: null,
      selectable: [],
      queue: [],
      q: null,
      battle: null,
      result: null,
      lb: null,
      seq: 0,
      qseq: 0,
      next: null,
    };
    room.game = g;
    for (const p of allParticipants(room)) {
      Object.assign(p, { eliminated: false, score: 0, bonus: 0, lands: 0, castleHp: 0, correct: 0, rank: 1, prevRank: 1 });
    }
    const base = { eliminated: false, score: 0, bonus: 0, lands: 0, castleHp: 0, correct: 0, rank: 1, prevRank: 1, connected: true, virtual: true };
    if (g.mode === 'teams') {
      const groups = {};
      humans.forEach((p) => (groups[p.teamIdx || 0] = (groups[p.teamIdx || 0] || []).concat(p.id)));
      const idxs = Object.keys(groups).map(Number).sort((a, b) => a - b);
      idxs.forEach((ti) => {
        const id = 't' + ti;
        g.virtual[id] = Object.assign({ id, nick: TEAM_NAMES[ti] || `Команда ${ti + 1}`, avatar: 'team', color: ti % 8, isBot: false }, base);
        g.sides[id] = groups[ti];
      });
      g.order = shuffle(idxs.map((ti) => 't' + ti));
    } else if (g.mode === 'coop') {
      g.virtual.team = Object.assign({ id: 'team', nick: 'Команда', avatar: 'team', color: TEAM_COLOR, isBot: false }, base);
      g.virtual.ai = Object.assign({ id: 'ai', nick: `ИИ «Оракул»`, avatar: 'boss', color: AI_COLOR, isBot: true, ai: AI_LEVELS[g.difficulty] }, base);
      g.sides.team = humans.map((p) => p.id);
      g.order = ['team', 'ai'];
    } else {
      g.order = shuffle(humans.map((p) => p.id));
    }
    room.phase = 'game';
    setStage(room, 'intro', T.INTRO, () => castleTurn(room, 0));
  }

  // Капитан хода команды: по очереди, только из подключённых
  function nextCaptain(room, sideId) {
    const g = room.game;
    const team = g.sides[sideId] || [];
    if (!team.length) return null;
    const cur = g.capIdx[sideId] == null ? -1 : g.capIdx[sideId];
    for (let k = 1; k <= team.length; k++) {
      const idx = (cur + k) % team.length;
      const p = room.players.get(team[idx]);
      if (p && p.connected) {
        g.capIdx[sideId] = idx;
        return p.id;
      }
    }
    g.capIdx[sideId] = (cur + 1) % team.length;
    return team[g.capIdx[sideId]];
  }

  function beginPick(room, stage, pid, options, ms) {
    const g = room.game;
    g.turnPid = pid;
    g.selectable = options;
    g.q = null;
    g.captain = g.sides[pid] ? nextCaptain(room, pid) : null;
    setStage(room, stage, ms, () => pick(room, pid, rnd(g.selectable), true));
  }

  // --- 1. Замки ---
  function castleOptions(room) {
    const g = room.game;
    const m = map(room);
    const castles = Object.keys(g.terr).filter((id) => g.terr[id].castle);
    const blocked = new Set(castles);
    castles.forEach((c) => m.byId[c].n.forEach((n) => blocked.add(n)));
    const opts = free(room).filter((id) => !blocked.has(id));
    return opts.length ? opts : free(room);
  }

  function castleTurn(room, i) {
    const g = room.game;
    if (i >= g.order.length) return expandQuestion(room);
    g.turn = i;
    beginPick(room, 'castle', g.order[i], castleOptions(room), T.PICK);
  }

  // --- 2. Захват земель ---
  function expandOptions(room, pid) {
    const m = map(room);
    const mine = new Set(owned(room, pid));
    const fr = free(room);
    const near = fr.filter((id) => m.byId[id].n.some((n) => mine.has(n)));
    return near.length ? near : fr;
  }

  function expandQuestion(room) {
    const g = room.game;
    if (!free(room).length) return endExpansion(room);
    g.turnPid = null;
    g.captain = null;
    g.selectable = [];
    g.q = makeNumeric(room, alive(room));
    setStage(room, 'expand-q', T.LEAD + T.NUM, () => expandReveal(room));
  }

  function expandReveal(room) {
    const g = room.game;
    const ranking = revealNumeric(room);
    const k = ranking.length;
    const counts = ranking.map((_, r) => (k === 1 ? 2 : k === 2 ? [2, 1][r] : r === 0 ? 2 : r === k - 1 ? 0 : 1));
    g.queue = [];
    ranking.forEach((pid, r) => {
      for (let c = 0; c < counts[r]; c++) g.queue.push(pid);
    });
    setStage(room, 'expand-reveal', T.NUM_REVEAL, () => nextExpandPick(room));
  }

  function nextExpandPick(room) {
    const g = room.game;
    if (!free(room).length) return endExpansion(room);
    if (!g.queue.length) return expandQuestion(room);
    const pid = g.queue[0];
    beginPick(room, 'expand-pick', pid, expandOptions(room, pid), T.EXP_PICK);
  }

  function endExpansion(room) {
    const g = room.game;
    g.queue = [];
    leaderboard(room, { reason: 'expansion' }, () => {
      g.round = 1;
      attackTurn(room, 0);
    });
  }

  // --- 3. Битвы ---
  function attackOptions(room, pid) {
    const g = room.game;
    const m = map(room);
    const mine = new Set(owned(room, pid));
    return Object.keys(g.terr).filter((id) => {
      const t = g.terr[id];
      if (!t.owner || t.owner === pid) return false;
      const o = player(room, t.owner);
      if (!o || o.eliminated) return false;
      return m.byId[id].n.some((n) => mine.has(n));
    });
  }

  function attackTurn(room, i) {
    const g = room.game;
    if (alive(room).length <= 1) return finish(room);
    while (i < g.order.length && (!player(room, g.order[i]) || player(room, g.order[i]).eliminated)) i++;
    if (i >= g.order.length) {
      if (g.round >= g.totalRounds) return finish(room);
      const finished = g.round;
      g.round += 1;
      g.order.push(g.order.shift()); // в следующем раунде первым ходит следующий
      return leaderboard(room, { reason: 'round', round: finished }, () => attackTurn(room, 0));
    }
    g.turn = i;
    g.battle = null;
    g.result = null;
    const pid = g.order[i];
    const opts = attackOptions(room, pid);
    if (!opts.length) {
      g.turnPid = pid;
      g.result = { type: 'skip', attacker: pid };
      return setStage(room, 'battle-result', 2200, () => attackTurn(room, i + 1));
    }
    beginPick(room, 'attack-pick', pid, opts, T.ATTACK);
  }

  function duelQuestion(room) {
    const g = room.game;
    const b = g.battle;
    g.selectable = [];
    g.captain = null;
    g.q = makeChoice(room, [b.attacker, b.defender]);
    setStage(room, 'duel-q', T.LEAD + room.settings.time * 1000, () => duelReveal(room));
  }

  function duelReveal(room) {
    const g = room.game;
    const side = revealChoice(room);
    setStage(room, 'duel-reveal', T.DUEL_REVEAL, () => {
      const b = g.battle;
      const a = side[b.attacker] && side[b.attacker].correct;
      const d = side[b.defender] && side[b.defender].correct;
      if (a && !d) return attackerWins(room);
      if (d && !a) return defenderWins(room);
      if (!a && !d) return battleResult(room, { type: 'nobody' });
      g.q = makeNumeric(room, [b.attacker, b.defender]);
      b.tie = true;
      setStage(room, 'tie-q', T.LEAD + T.NUM, () => {
        const ranking = revealNumeric(room);
        const winner = g.q.reveal.side[ranking[0]] ? ranking[0] : b.defender;
        setStage(room, 'tie-reveal', T.TIE_REVEAL, () => (winner === b.attacker ? attackerWins(room) : defenderWins(room)));
      });
    });
  }

  function attackerWins(room) {
    const g = room.game;
    const b = g.battle;
    const t = g.terr[b.target];
    if (t.castle) {
      t.hp -= 1;
      b.hits += 1;
      if (t.hp > 0) return battleResult(room, { type: 'tower', hp: t.hp });
      const def = player(room, b.defender);
      if (def) def.eliminated = true;
      for (const tt of Object.values(g.terr)) if (tt.owner === b.defender) tt.owner = b.attacker;
      t.castle = false;
      t.hp = 0;
      return battleResult(room, { type: 'eliminated' });
    }
    t.owner = b.attacker;
    return battleResult(room, { type: 'captured' });
  }

  function defenderWins(room) {
    const t = room.game.terr[room.game.battle.target];
    t.value += DEFENSE_BONUS;
    return battleResult(room, { type: 'defended', bonus: DEFENSE_BONUS });
  }

  function battleResult(room, res) {
    const g = room.game;
    const b = g.battle;
    g.result = Object.assign({ attacker: b.attacker, defender: b.defender, target: b.target }, res);
    g.q = null;
    computeScores(room);
    setStage(room, 'battle-result', T.RESULT, () => {
      if (res.type === 'tower') return duelQuestion(room); // штурм замка продолжается
      attackTurn(room, g.turn + 1);
    });
  }

  // ---------- Выбор территории ----------
  function canPick(room, pid) {
    const g = room.game;
    if (pid === g.turnPid) return true;
    if (g.sides[g.turnPid] && g.sides[g.turnPid].includes(pid)) {
      if (pid === g.captain) return true;
      const cap = room.players.get(g.captain);
      return !cap || !cap.connected; // капитан отвалился — может любой из команды
    }
    return false;
  }

  function pick(room, pid, tid, auto) {
    const g = room.game;
    if (!g || room.phase !== 'game') return { ok: false, error: 'Сейчас нельзя' };
    if (!['castle', 'expand-pick', 'attack-pick'].includes(g.stage)) return { ok: false, error: 'Сейчас не время выбирать' };
    const side = g.turnPid;
    if (g.paused && !auto) return { ok: false, error: 'Игра на паузе' };
    if (!auto && !canPick(room, pid)) return { ok: false, error: g.sides[g.turnPid] ? 'Сейчас выбирает капитан хода' : 'Сейчас не твой ход' };
    if (!g.selectable.includes(tid)) return { ok: false, error: 'Эту территорию выбрать нельзя' };
    const t = g.terr[tid];
    g.lastPick = { pid: side, by: pid, tid, auto: !!auto, stage: g.stage };
    if (g.stage === 'castle') {
      Object.assign(t, { owner: side, value: CASTLE_VALUE, castle: true, hp: CASTLE_HP });
      castleTurn(room, g.turn + 1);
    } else if (g.stage === 'expand-pick') {
      Object.assign(t, { owner: side, value: LAND_VALUE });
      g.queue.shift();
      nextExpandPick(room);
    } else {
      g.battle = { attacker: side, defender: t.owner, target: tid, castle: t.castle, hits: 0, tie: false };
      duelQuestion(room);
    }
    return { ok: true };
  }

  // ---------- Вопросы ----------
  function sidesFor(room, sideIds) {
    const out = {};
    sideIds.forEach((s) => (out[s] = members(room, s)));
    return out;
  }

  function baseQuestion(room, sideIds, src, kind, duration) {
    const sides = sidesFor(room, sideIds);
    const startedAt = Date.now() + T.LEAD;
    return {
      key: `${room.game.seq}-${++room.game.qseq}`,
      kind,
      text: src.question,
      category: src.category,
      startedAt,
      endsAt: startedAt + duration,
      duration,
      sides,
      answerers: [].concat(...Object.values(sides)),
      answers: new Map(),
      reveal: null,
    };
  }

  function makeChoice(room, sideIds) {
    const src = drawChoice(room);
    const order = shuffle([0, 1, 2, 3]);
    const q = baseQuestion(room, sideIds, src, 'choice', room.settings.time * 1000);
    q.options = order.map((i) => src.options[i]);
    q.correctIndex = order.indexOf(src.answer);
    return q;
  }

  function makeNumeric(room, sideIds) {
    const src = drawNumeric(room);
    const q = baseQuestion(room, sideIds, src, 'numeric', T.NUM);
    q.correct = src.answer;
    return q;
  }

  const isTeam = (room, sideId) => !!room.game.sides[sideId];

  // Итог по вопросу с вариантами для каждой стороны
  function revealChoice(room) {
    const g = room.game;
    const q = g.q;
    const answers = {};
    for (const pid of q.answerers) {
      const a = q.answers.get(pid);
      answers[pid] = a ? { index: a.index, correct: a.index === q.correctIndex, time: a.time } : null;
      if (a && a.index === q.correctIndex) {
        const p = player(room, pid);
        if (p) p.correct = (p.correct || 0) + 1;
      }
    }
    const side = {};
    for (const [sid, mem] of Object.entries(q.sides)) {
      if (!isTeam(room, sid)) {
        side[sid] = answers[mem[0]];
        continue;
      }
      const got = mem.map((id) => answers[id]).filter(Boolean);
      if (g.answerMode === 'vote') {
        const tally = [0, 0, 0, 0];
        got.forEach((a) => tally[a.index]++);
        const max = Math.max(...tally);
        let index = null;
        let random = false;
        if (max > 0) {
          // голоса разделились поровну — случайный вариант из лидирующих
          const tied = tally.map((v, i) => (v === max ? i : -1)).filter((i) => i >= 0);
          index = rnd(tied);
          random = tied.length > 1;
        }
        side[sid] = index == null ? null : { index, correct: index === q.correctIndex, votes: tally, random, mode: 'vote' };
      } else {
        const right = got.filter((a) => a.correct).length;
        const team = player(room, sid);
        team.bonus = (team.bonus || 0) + right * TEAM_ANSWER_BONUS;
        side[sid] = got.length
          ? { correct: right > 0, right, total: mem.length, bonus: right * TEAM_ANSWER_BONUS, mode: 'individual' }
          : null;
      }
    }
    q.reveal = { correctIndex: q.correctIndex, answers, side };
    return side;
  }

  // «Кто ближе»: точность, затем скорость; не ответившие — в конце
  function revealNumeric(room) {
    const g = room.game;
    const q = g.q;
    const answers = {};
    for (const pid of q.answerers) {
      const a = q.answers.get(pid);
      if (a) {
        const diff = Math.abs(a.value - q.correct);
        answers[pid] = { value: a.value, diff, time: a.time };
        if (diff === 0) {
          const p = player(room, pid);
          if (p) p.correct = (p.correct || 0) + 1;
        }
      } else answers[pid] = null;
    }
    const side = {};
    for (const [sid, mem] of Object.entries(q.sides)) {
      const got = mem.map((id) => answers[id] && Object.assign({ by: id }, answers[id])).filter(Boolean);
      if (!got.length) {
        side[sid] = null;
        continue;
      }
      if (isTeam(room, sid) && g.answerMode === 'vote') {
        const vals = got.map((a) => a.value).sort((x, y) => x - y);
        const mid = Math.floor(vals.length / 2);
        const value = vals.length % 2 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
        side[sid] = { value, diff: Math.abs(value - q.correct), time: Math.max(...got.map((a) => a.time)), mode: 'median' };
      } else {
        got.sort((x, y) => x.diff - y.diff || x.time - y.time);
        side[sid] = Object.assign({ mode: isTeam(room, sid) ? 'best' : 'single' }, got[0]);
        if (isTeam(room, sid)) {
          const exact = got.filter((a) => a.diff === 0).length;
          if (exact) {
            player(room, sid).bonus += exact * TEAM_ANSWER_BONUS;
            side[sid].bonus = exact * TEAM_ANSWER_BONUS;
          }
        }
      }
    }
    const ids = Object.keys(q.sides);
    const withA = ids.filter((s) => side[s]).sort((x, y) => side[x].diff - side[y].diff || side[x].time - side[y].time);
    const ranking = withA.concat(ids.filter((s) => !side[s]));
    q.reveal = { correct: q.correct, answers, side, ranking };
    return ranking;
  }

  function answer(room, pid, data) {
    const g = room.game;
    if (!g || room.phase !== 'game') return { ok: false, error: 'Сейчас нельзя' };
    const q = g.q;
    if (!q || !['expand-q', 'duel-q', 'tie-q'].includes(g.stage)) return { ok: false, error: 'Время вышло' };
    if (data && data.key && data.key !== q.key) return { ok: false, error: 'Старый вопрос' };
    if (g.paused) return { ok: false, error: 'Игра на паузе' };
    if (!q.answerers.includes(pid)) return { ok: false, error: 'Ты сейчас не отвечаешь' };
    if (q.answers.has(pid)) return { ok: false, error: 'Ответ уже принят' };
    const now = Date.now();
    if (now < q.startedAt - 200) return { ok: false, error: 'Рано' };
    if (now > q.endsAt + 500) return { ok: false, error: 'Время вышло' };
    const time = Math.max(0, now - q.startedAt);
    if (q.kind === 'choice') {
      const index = parseInt(data && data.index, 10);
      if (!(index >= 0 && index <= 3)) return { ok: false };
      q.answers.set(pid, { index, time });
    } else {
      const value = Number(data && data.value);
      if (!Number.isFinite(value) || Math.abs(value) > 1e12) return { ok: false, error: 'Введите число' };
      q.answers.set(pid, { value: Math.round(value), time });
    }
    const waiting = q.answerers.filter((id) => {
      const p = player(room, id);
      return p && (p.connected || p.isBot) && !q.answers.has(id);
    });
    if (!waiting.length && g.next) schedule(room, 700, g.next);
    broadcast(room);
    return { ok: true };
  }

  // ---------- Таблица между этапами / финал ----------
  function leaderboard(room, info, next) {
    const g = room.game;
    for (const p of allParticipants(room)) p.prevRank = p.rank || 1;
    rankPlayers(room);
    g.lb = info;
    g.stage = 'leaderboard';
    g.q = null;
    g.selectable = [];
    g.turnPid = null;
    g.captain = null;
    g.next = () => {
      room.phase = 'game';
      next();
    };
    room.phase = 'leaderboard';
    clearBots(room);
    schedule(room, T.LEADERBOARD, g.next);
    broadcast(room);
  }

  function skipLeaderboard(room) {
    if (room.phase === 'leaderboard' && room.game && room.game.next) {
      room.game.paused = null;
      clearTimer(room);
      room.game.next();
    }
  }

  function finish(room) {
    const g = room.game;
    for (const p of allParticipants(room)) p.prevRank = p.rank || 1;
    const ranked = rankPlayers(room);
    clearTimer(room);
    clearBots(room);
    g.stage = 'finished';
    g.q = null;
    g.next = null;
    g.paused = null;
    if (g.mode === 'coop') {
      const team = g.virtual.team;
      const ai = g.virtual.ai;
      g.winner = ai.eliminated ? 'team' : team.eliminated ? 'ai' : team.score > ai.score ? 'team' : team.score < ai.score ? 'ai' : 'draw';
    } else {
      g.winner = ranked[0] && ranked[0].id;
    }
    room.phase = 'finished';
    broadcast(room);
  }

  // ---------- Боты и ИИ ----------
  function clearBots(room) {
    (room.botTimers || []).forEach(clearTimeout);
    room.botTimers = [];
  }

  function botLater(room, ms, fn) {
    const seq = room.game.seq;
    room.botTimers.push(
      setTimeout(() => {
        if (!room.game || room.game.seq !== seq || room.phase !== 'game') return;
        fn();
      }, ms)
    );
  }

  function botChoose(room, p) {
    const g = room.game;
    if (g.stage !== 'attack-pick') return rnd(g.selectable);
    const plain = g.selectable.filter((id) => !g.terr[id].castle);
    if (p.ai) {
      // ИИ бьёт по самым дорогим землям, а по замку — когда тот ослаб
      const weakCastle = g.selectable.find((id) => g.terr[id].castle && g.terr[id].hp <= 1);
      if (weakCastle) return weakCastle;
      const sorted = (plain.length ? plain : g.selectable).slice().sort((a, b) => g.terr[b].value - g.terr[a].value);
      return Math.random() < 0.7 ? sorted[0] : rnd(sorted);
    }
    return plain.length && Math.random() < 0.75 ? rnd(plain) : rnd(g.selectable);
  }

  function runBots(room) {
    const g = room.game;
    if (!g || room.phase !== 'game' || g.paused) return;
    const tp = g.turnPid && player(room, g.turnPid);
    if (tp && tp.isBot && ['castle', 'expand-pick', 'attack-pick'].includes(g.stage) && g.selectable.length) {
      botLater(room, 1200 + Math.random() * 1500, () => pick(room, tp.id, botChoose(room, tp), false));
    }
    if (g.q && ['expand-q', 'duel-q', 'tie-q'].includes(g.stage)) {
      const q = g.q;
      for (const pid of q.answerers) {
        const p = player(room, pid);
        if (!p || !p.isBot) continue;
        const lvl = p.ai || { acc: 0.6, noise: 0.2, years: 30 };
        const delay = Math.max(0, q.startedAt - Date.now()) + 1500 + Math.random() * Math.min(6000, q.duration * 0.5);
        botLater(room, delay, () => {
          if (q.kind === 'choice') {
            const ok = Math.random() < lvl.acc;
            const wrong = [0, 1, 2, 3].filter((i) => i !== q.correctIndex);
            answer(room, pid, { key: q.key, index: ok ? q.correctIndex : rnd(wrong) });
          } else {
            const c = q.correct;
            const isYear = c >= 900 && c <= 2030;
            const noise = isYear ? Math.round((Math.random() - 0.5) * 2 * lvl.years) : Math.round(c * (Math.random() - 0.5) * 2 * lvl.noise);
            answer(room, pid, { key: q.key, value: Math.max(0, c + (Math.random() < lvl.acc * 0.25 ? 0 : noise)) });
          }
        });
      }
    }
  }

  // Игрок покинул партию насовсем
  function replaceWithBot(room, pid) {
    const p = room.players.get(pid);
    if (!p || !room.game) return;
    const g = room.game;
    const sid = Object.keys(g.sides).find((k) => g.sides[k].includes(pid));
    if (sid) {
      // из команды просто убираем, команда играет дальше
      g.sides[sid] = g.sides[sid].filter((id) => id !== pid);
      p.spectator = true;
      if (g.q && g.q.answerers.includes(pid)) {
        g.q.answerers = g.q.answerers.filter((id) => id !== pid);
        if (g.q.sides[sid]) g.q.sides[sid] = g.q.sides[sid].filter((id) => id !== pid);
      }
      if (!g.sides[sid].length) {
        if (g.mode === 'coop') return finish(room);
        // в команде никого не осталось — её армией дальше играет бот
        delete g.sides[sid];
        const v = g.virtual[sid];
        v.isBot = true;
        v.ai = AI_LEVELS.normal;
        v.nick = `${v.nick} (бот)`;
        if (g.q && g.q.sides[sid]) {
          g.q.sides[sid] = [sid];
          g.q.answerers.push(sid);
        }
        clearBots(room);
        runBots(room);
      }
      return;
    }
    p.isBot = true;
    p.connected = true;
    p.nick = `${p.nick} (бот)`.slice(0, 22);
    if (room.phase === 'game') {
      clearBots(room);
      runBots(room);
    }
  }

  // ---------- Публичное состояние ----------
  function publicGame(room, forPid) {
    const g = room.game;
    if (!g) return null;
    const q = g.q;
    let question = null;
    let myAnswer = null;
    if (q) {
      question = {
        key: q.key,
        kind: q.kind,
        text: q.text,
        category: q.category,
        options: q.kind === 'choice' ? q.options : null,
        startedAt: q.startedAt,
        endsAt: q.endsAt,
        duration: q.duration,
        sides: q.sides,
        answerers: q.answerers,
        answered: q.answerers.filter((id) => q.answers.has(id)),
        reveal: q.reveal,
        tally: null,
      };
      // голосование: команда видит, сколько голосов у каждого варианта (только своей команды)
      const ms = mySide(room, forPid);
      if (g.answerMode === 'vote' && q.kind === 'choice' && ms && g.sides[ms] && q.sides[ms] && !q.reveal) {
        const tally = [0, 0, 0, 0];
        q.sides[ms].forEach((id) => {
          const a = q.answers.get(id);
          if (a) tally[a.index]++;
        });
        question.tally = tally;
      }
      // админка: хосту видны правильные ответы
      if (room.admin && room.admin.show && forPid === room.hostId && room.admin.authed.has(forPid)) {
        question.cheat = q.kind === 'choice' ? { index: q.correctIndex } : { value: q.correct };
      }
      const a = q.answers.get(forPid);
      if (a) myAnswer = q.kind === 'choice' ? { index: a.index } : { value: a.value };
    }
    return {
      map: g.mapId,
      mapName: g.mapName,
      mode: g.mode,
      answerMode: g.answerMode,
      difficulty: g.difficulty,
      team: g.sides.team || null,
      sides: g.sides,
      mySide: mySide(room, forPid),
      paused: !!g.paused,
      captain: g.captain,
      stage: g.stage,
      stageEndsAt: g.stageEndsAt,
      stageDuration: g.stageDuration,
      order: g.order,
      turnPid: g.turnPid,
      round: g.round,
      totalRounds: g.totalRounds,
      terr: g.terr,
      selectable: g.selectable,
      queue: g.queue,
      battle: g.battle,
      result: g.result,
      lastPick: g.lastPick || null,
      lb: g.lb,
      winner: g.winner || null,
      question,
      myAnswer,
    };
  }

  function mySide(room, pid) {
    const g = room.game;
    if (!g || !pid) return null;
    if (g.order.includes(pid)) return pid;
    return Object.keys(g.sides).find((k) => g.sides[k].includes(pid)) || null;
  }

  // ---------- Админка хоста ----------
  function pause(room) {
    const g = room.game;
    if (!g || g.paused || !g.next) return { ok: false, error: 'Сейчас нечего ставить на паузу' };
    const remaining = Math.max(500, (room.phaseEndsAt || Date.now()) - Date.now());
    clearTimer(room);
    clearBots(room);
    g.paused = { since: Date.now(), remaining };
    broadcast(room);
    return { ok: true };
  }

  function resume(room) {
    const g = room.game;
    if (!g || !g.paused) return { ok: false };
    const delta = Date.now() - g.paused.since;
    const remaining = g.paused.remaining;
    g.paused = null;
    if (g.stageEndsAt) g.stageEndsAt += delta;
    if (g.q) {
      g.q.startedAt += delta;
      g.q.endsAt += delta;
    }
    if (g.next) schedule(room, remaining, g.next);
    runBots(room);
    broadcast(room);
    return { ok: true };
  }

  function extend(room, ms) {
    const g = room.game;
    if (!g || !g.next) return { ok: false, error: 'Сейчас нет таймера' };
    if (g.stageEndsAt) {
      g.stageEndsAt += ms;
      g.stageDuration += ms;
    }
    if (g.q && !g.q.reveal) {
      g.q.endsAt += ms;
      g.q.duration += ms;
    }
    if (g.paused) g.paused.remaining += ms;
    else schedule(room, Math.max(0, (room.phaseEndsAt || Date.now()) - Date.now()) + ms, g.next);
    broadcast(room);
    return { ok: true };
  }

  function skipStage(room) {
    const g = room.game;
    if (!g || !g.next) return { ok: false, error: 'Сейчас нечего пропускать' };
    g.paused = null;
    schedule(room, 150, g.next);
    return { ok: true };
  }

  function replaceQuestion(room) {
    const g = room.game;
    if (!g || !g.q || g.q.reveal || !['expand-q', 'duel-q', 'tie-q'].includes(g.stage)) return { ok: false, error: 'Сейчас нет вопроса' };
    const sides = Object.keys(g.q.sides);
    const next = g.next;
    g.q = g.q.kind === 'choice' ? makeChoice(room, sides) : makeNumeric(room, sides);
    g.paused = null;
    setStage(room, g.stage, T.LEAD + g.q.duration, next);
    return { ok: true };
  }

  function adjustScore(room, sideId, delta) {
    const p = player(room, sideId);
    if (!room.game || !p || !room.game.order.includes(sideId)) return { ok: false, error: 'Нет такой армии' };
    p.bonus = (p.bonus || 0) + delta;
    broadcast(room);
    return { ok: true, nick: p.nick };
  }

  function virtualPlayers(room) {
    return room.game ? Object.values(room.game.virtual) : [];
  }

  return {
    start,
    pick,
    answer,
    skipLeaderboard,
    finish,
    publicGame,
    computeScores,
    rankPlayers,
    replaceWithBot,
    clearBots,
    virtualPlayers,
    pause,
    resume,
    extend,
    skipStage,
    replaceQuestion,
    adjustScore,
  };
}

module.exports = { createEngine, BOT_NAMES, MAPS, MAP_INDEX, AI_LEVELS, TEAM_NAMES };
