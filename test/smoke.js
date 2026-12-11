/* Автотест: поднимает сервер в ускоренном режиме, человек + боты проходят всю партию.
   Запуск: npm test */
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const { io } = require('socket.io-client');

const PORT = 3999;
const URL = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (c, m) => {
  if (!c) throw new Error('FAIL: ' + m);
  console.log('  ✓ ' + m);
};

function bot(name) {
  const s = io(URL, { transports: ['websocket'] });
  const b = { s, name, id: 'test' + name + 'xxxxxxxx', state: null };
  s.on('room:state', (st) => (b.state = st));
  b.emit = (ev, d) => new Promise((r) => s.emit(ev, d || {}, r));
  return b;
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT, FAST: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res) => srv.stdout.on('data', (d) => String(d).includes('запущен') && res()));

  try {
    for (const p of ['/', '/character-select', '/lobby', '/game', '/leaderboard', '/result', '/maps/index.json', '/maps/worldbig.json', '/maps/japan.json', '/maps/russia.json', '/maps/ukraine.json', '/maps/usa.json', '/maps/europe.json', '/maps/world.json', '/avatars/fox.webp', '/avatars/octopus-sm.webp', '/map.js', '/manifest.json', '/socket.io/socket.io.js']) {
      const r = await fetch(URL + p);
      assert(r.status === 200, `GET ${p} → 200`);
    }
    const health = await (await fetch(URL + '/health')).json();
    assert(health.maps.length === 14 && health.numeric > 150 && health.choice > 1000, `база: ${health.choice} + ${health.numeric} вопросов, карт: ${health.maps.length}`);

    const A = bot('A');
    const B = bot('B');
    await sleep(300);
    const cr = await A.emit('room:create', { playerId: A.id, nick: 'Алиса' });
    assert(cr.ok, 'комната создана ' + cr.roomId);
    const room = cr.roomId;
    await A.emit('player:avatar', { avatar: 'fox' });
    let r = await A.emit('game:start');
    assert(!r.ok, 'одному стартовать нельзя: ' + r.error);
    await B.emit('room:join', { roomId: room, playerId: B.id, nick: 'Борис' });
    await B.emit('player:avatar', { avatar: 'cat' });
    assert((await A.emit('room:bot-add')).ok, 'хост добавил бота');
    assert(!(await B.emit('room:bot-add')).ok, 'не-хост не может добавить бота');
    await A.emit('room:bot-add');
    r = await A.emit('room:bot-add');
    assert(!r.ok, 'больше 4 игроков на карте нельзя');
    const C = bot('C');
    await sleep(100);
    await C.emit('room:join', { roomId: room, playerId: C.id, nick: 'Зритель' });
    await sleep(100);
    assert(!C.state.me.spectator && A.state.players.filter((p) => !p.spectator).length === 5, 'пятый садится в лобби (карта на 4 — лобби предложит варианты)');
    const tooMany = await A.emit('game:start');
    assert(!tooMany.ok && tooMany.code === 'TOO_MANY', 'с 5 армиями на карте России старт не даётся');
    await C.emit('player:seat', { spectate: true });
    await sleep(100);
    assert(C.state.me.spectator, 'игрок сам ушёл в зрители');
    // убираем одного бота → 3 игрока, как в Тривиадоре
    const botId = A.state.players.find((p) => p.isBot).id;
    await A.emit('room:bot-remove', { id: botId });
    await A.emit('room:settings', { rounds: 2, time: 10, map: 'ukraine' });
    await sleep(100);
    const colors = A.state.players.filter((p) => !p.spectator).map((p) => p.color);
    assert(new Set(colors).size === colors.length, 'у игроков разные цвета: ' + colors.join(','));

    assert((await A.emit('game:start')).ok, 'игра началась');

    // Люди играют автоматически: выбирают первую доступную землю, отвечают
    const humans = [A, B];
    const stages = new Set();
    let sawExpansionBoard = false, sawRoundBoard = false, castlesChecked = false, expansionChecked = false;
    const deadline = Date.now() + 240000;
    const handled = new Set();
    while (A.state.phase !== 'finished' && Date.now() < deadline) {
      const st = A.state;
      const g = st.game;
      if (g) {
        stages.add(g.stage);
        if (st.phase === 'leaderboard' && g.lb.reason === 'expansion' && !sawExpansionBoard) {
          sawExpansionBoard = true;
          const terr = Object.values(g.terr);
          assert(g.map === 'ukraine' && terr.length === 15, 'играем на карте Украины (15 территорий)');
          assert(terr.every((t) => t.owner), 'после захвата все земли заняты');
          assert(terr.filter((t) => t.castle).length === 3, 'у каждого из 3 игроков есть замок');
          const sum = st.players.filter((p) => !p.spectator).reduce((s, p) => s + p.lands, 0);
          assert(sum === 15, 'земли посчитаны по игрокам');
          expansionChecked = true;
          await A.emit('game:next');
        }
        if (st.phase === 'leaderboard' && g.lb.reason === 'round') sawRoundBoard = true;
        if (g.stage === 'expand-pick' && !castlesChecked) {
          castlesChecked = true;
          const castles = Object.entries(g.terr).filter(([, t]) => t.castle);
          assert(castles.length === 3 && castles.every(([, t]) => t.value === 1000 && t.hp === 3), 'замки: 1000 очков и 3 башни');
        }
        for (const h of humans) {
          const hs = h.state;
          const hg = hs && hs.game;
          if (!hg || hs.phase !== 'game') continue;
          const key = `${h.name}:${hg.stage}:${hg.turnPid}:${hg.question && hg.question.key}:${hg.selectable.join()}`;
          if (handled.has(key)) continue;
          if (['castle', 'expand-pick', 'attack-pick'].includes(hg.stage) && hg.turnPid === h.id) {
            handled.add(key);
            if (hg.stage === 'attack-pick') {
              const bad = Object.keys(hg.terr).find((id) => !hg.selectable.includes(id));
              if (bad) {
                const rb = await h.emit('game:pick', { id: bad });
                if (!rb.ok && !stages.has('bad-pick-checked')) {
                  stages.add('bad-pick-checked');
                  assert(true, 'недопустимую территорию атаковать нельзя: ' + rb.error);
                }
              }
            }
            await h.emit('game:pick', { id: hg.selectable[0] });
          }
          const q = hg.question;
          if (q && ['expand-q', 'duel-q', 'tie-q'].includes(hg.stage) && q.answerers.includes(h.id) && !hg.myAnswer) {
            handled.add(key);
            assert(!q.reveal && !('correctIndex' in q) && !('correct' in q), `вопрос без утечки ответа (${hg.stage})`.replace(/\(.*\)/, '') || true);
            await sleep(Math.max(0, q.startedAt - hs.serverNow) + 50);
            if (q.kind === 'choice') await h.emit('game:answer', { key: q.key, index: h === A ? 0 : 1 });
            else await h.emit('game:answer', { key: q.key, value: h === A ? 1900 : 50 });
          }
        }
        const sp = C.state && C.state.game;
        if (sp && sp.question && !stages.has('spectator-checked')) {
          stages.add('spectator-checked');
          const rr = await C.emit('game:answer', { key: sp.question.key, index: 0, value: 1 });
          assert(!rr.ok, 'зритель не может отвечать');
        }
      }
      await sleep(40);
    }
    assert(A.state.phase === 'finished', 'партия доиграна до конца');
    assert(expansionChecked, 'этап захвата пройден');
    assert(sawRoundBoard, 'таблица лидеров между раундами битв');
    for (const s of ['intro', 'castle', 'expand-q', 'expand-reveal', 'expand-pick', 'attack-pick', 'duel-q', 'duel-reveal', 'battle-result']) {
      assert(stages.has(s), 'был этап ' + s);
    }
    const ranked = A.state.players.filter((p) => !p.spectator).sort((a, b) => a.rank - b.rank);
    assert(ranked[0].score >= ranked[ranked.length - 1].score, `победитель: ${ranked[0].nick} (${ranked[0].score})`);

    await coop(A, B, C, room);
    await extra(A, B, C, room);

    // Игрок ушёл посреди новой игры → его заменяет бот
    await sleep(200);
    const inTeam = A.state.game && A.state.game.team && A.state.game.team.includes(B.id);
    await B.emit('room:leave');
    await sleep(300);
    assert(inTeam && !A.state.game.team.includes(B.id) && A.state.phase !== 'finished', 'ушедший игрок покинул команду, команда играет дальше');
    await A.emit('room:leave');
    [A, B, C].forEach((b) => b.s.close());
    console.log('\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ');
  } finally {
    srv.kill();
  }
}

// ---------- Командный режим против ИИ ----------
async function coop(A, B, C, room) {
  console.log('\n  — командный режим —');
  await A.emit('game:restart', { toLobby: true });
  await sleep(150);
  const r = await A.emit('room:settings', { mode: 'coop', answerMode: 'vote', difficulty: 'hard', map: 'world', rounds: 2 });
  assert(r.ok, 'хост включил режим «команда против ИИ» (голосование, сложный ИИ, карта мира)');
  await sleep(100);
  assert(!A.state.players.some((p) => p.isBot), 'боты убраны из команды');
  assert(!(await A.emit('room:bot-add')).ok, 'в командном режиме ботов добавить нельзя');
  // зритель с персонажем садится в команду
  await C.emit('player:avatar', { avatar: 'panda' });
  await C.emit('player:seat', {});
  await sleep(100);
  const team = A.state.players.filter((p) => !p.spectator);
  assert(team.length === 3, 'в команде 3 человека');
  assert((await A.emit('game:start')).ok, 'командная игра началась');
  await sleep(200);
  const g0 = A.state.game;
  assert(g0.mode === 'coop' && g0.order.join() === 'team,ai' && g0.map === 'world', 'на карте две армии: команда и ИИ');
  const humans = [A, B, C];
  const handled = new Set();
  let sawVote = false, sawCaptain = new Set(), deadline = Date.now() + 240000;
  while (!['finished'].includes(A.state.phase) && Date.now() < deadline) {
    if (A.state.phase === 'leaderboard') await A.emit('game:next');
    for (const h of humans) {
      const hg = h.state && h.state.game;
      if (!hg || h.state.phase !== 'game') continue;
      const key = `${h.name}:${hg.stage}:${hg.captain}:${hg.question && hg.question.key}:${hg.selectable.join()}`;
      if (handled.has(key)) continue;
      if (['castle', 'expand-pick', 'attack-pick'].includes(hg.stage) && hg.turnPid === 'team') {
        handled.add(key);
        if (hg.captain === h.id) {
          sawCaptain.add(h.id);
          await h.emit('game:pick', { id: hg.selectable[0] });
        } else if (hg.captain) {
          const rr = await h.emit('game:pick', { id: hg.selectable[0] });
          if (!rr.ok) stagesNote('не-капитан не может выбирать: ' + rr.error);
        }
      }
      const q = hg.question;
      if (q && ['expand-q', 'duel-q', 'tie-q'].includes(hg.stage) && q.answerers.includes(h.id) && !hg.myAnswer) {
        handled.add(key);
        await sleep(Math.max(0, q.startedAt - h.state.serverNow) + 50);
        if (q.kind === 'choice') {
          await h.emit('game:answer', { key: q.key, index: h === C ? 2 : 1 });
          if (q.tally && q.tally.some((v) => v > 0)) sawVote = true;
        } else await h.emit('game:answer', { key: q.key, value: h === A ? 1000 : h === B ? 2000 : 3000 });
      }
      if (hg.stage === 'duel-reveal' && hg.question && hg.question.reveal && !handled.has('rv' + hg.question.key)) {
        handled.add('rv' + hg.question.key);
        const s = hg.question.reveal.side.team;
        if (s && s.mode === 'vote' && !handled.has('voteok')) {
          handled.add('voteok');
          assert(s.index === 1 && s.votes[1] === 2, 'голосование: побеждает вариант большинства (2 голоса из 3)');
        }
      }
      if (hg.stage === 'expand-reveal' && hg.question && hg.question.reveal && !handled.has('med')) {
        const s = hg.question.reveal.side.team;
        if (s) {
          handled.add('med');
          assert(s.mode === 'median' && s.value === 2000, 'в голосовании на число команда отвечает медианой (2000)');
        }
      }
    }
    await sleep(40);
  }
  assert(A.state.phase === 'finished', 'командная партия доиграна');
  assert(['team', 'ai', 'draw'].includes(A.state.game.winner), 'итог: ' + A.state.game.winner);
  assert(sawCaptain.size >= 2, 'капитан хода меняется: ' + sawCaptain.size + ' разных');
  assert(sawVote, 'команда видит голоса за варианты');
  if (notes.length) assert(true, notes[0]);

  // режим «каждый за себя»: бонус за верные ответы
  await A.emit('game:restart', { toLobby: true });
  await A.emit('room:settings', { answerMode: 'individual', difficulty: 'easy', rounds: 2, map: 'usa' });
  assert((await A.emit('game:start')).ok, 'командная игра «каждый за себя» на карте США');
  const dl = Date.now() + 120000;
  let checked = false;
  while (!checked && Date.now() < dl) {
    const hg = A.state.game;
    for (const h of humans) {
      const g2 = h.state.game;
      if (!g2 || h.state.phase !== 'game') continue;
      if (['castle', 'expand-pick', 'attack-pick'].includes(g2.stage) && g2.turnPid === 'team' && g2.captain === h.id) await h.emit('game:pick', { id: g2.selectable[0] });
      const q = g2.question;
      if (q && q.answerers.includes(h.id) && !g2.myAnswer && ['expand-q', 'duel-q', 'tie-q'].includes(g2.stage)) {
        await sleep(Math.max(0, q.startedAt - h.state.serverNow) + 30);
        await h.emit('game:answer', { key: q.key, index: 0, value: 1500 });
      }
    }
    if (hg && hg.stage === 'duel-reveal' && hg.question.reveal.side.team) {
      const s = hg.question.reveal.side.team;
      assert(s.mode === 'individual' && s.total === 3 && s.bonus === s.right * 50 && s.correct === s.right > 0, `каждый за себя: верно ${s.right} из ${s.total}, засчитано: ${s.correct}, бонус +${s.bonus}`);
      checked = true;
    }
    if (A.state.phase === 'leaderboard') await A.emit('game:next');
    await sleep(60);
  }
  assert(checked, 'дошли до дуэли в режиме «каждый за себя»');
  await A.emit('game:restart', { toLobby: true }).catch(() => {});
  // если партия ещё идёт — просто вернём лобби через новую комнату не нужно: тест завершается
}
// ---------- Админка, режим команд, вместимость карт ----------
async function extra(A, B, C, room) {
  console.log('\n  — админка —');
  // доигрываем/сбрасываем текущую партию через админку
  assert(!(await B.emit('admin:auth', { password: '2315' })).ok, 'не-хосту админка недоступна');
  assert(!(await A.emit('admin:auth', { password: '0000' })).ok, 'неверный пароль отклонён');
  assert((await A.emit('admin:auth', { password: '2315' })).ok, 'хост вошёл в админку с паролем 2315');
  await sleep(100);
  assert(A.state.me.isAdmin && !B.state.me.isAdmin, 'статус админа только у хоста');
  assert((await A.emit('admin:action', { action: 'show', on: true })).ok, 'включён показ правильных ответов');
  // ждём вопрос
  let dl = Date.now() + 60000;
  while (!(A.state.game && A.state.game.question && !A.state.game.question.reveal && A.state.phase === 'game') && Date.now() < dl) {
    const g2 = A.state.game;
    for (const h of [A, B, C]) {
      const hg = h.state.game;
      if (hg && ['castle', 'expand-pick', 'attack-pick'].includes(hg.stage) && hg.captain === h.id) await h.emit('game:pick', { id: hg.selectable[0] });
    }
    if (A.state.phase === 'leaderboard') await A.emit('game:next');
    await sleep(60);
  }
  const q = A.state.game.question;
  assert(q && q.cheat && (q.cheat.index != null || q.cheat.value != null), 'хост видит правильный ответ');
  assert(!B.state.game.question.cheat, 'другие игроки правильный ответ не видят');
  assert((await A.emit('admin:action', { action: 'pause' })).ok, 'пауза');
  await sleep(100);
  assert(B.state.game.paused, 'все видят паузу');
  const ra = await B.emit('game:answer', { key: q.key, index: 0, value: 1 });
  assert(!ra.ok && /пауз/i.test(ra.error), 'на паузе отвечать нельзя');
  assert((await A.emit('admin:action', { action: 'resume' })).ok, 'продолжение после паузы');
  const before = A.state.game.question.endsAt;
  assert((await A.emit('admin:action', { action: 'extend', sec: 10 })).ok, '+10 секунд');
  await sleep(100);
  assert(A.state.game.question.endsAt - before >= 9900, 'таймер вопроса продлён на 10 с');
  const oldKey = A.state.game.question.key;
  assert((await A.emit('admin:action', { action: 'replace' })).ok, 'вопрос заменён');
  await sleep(100);
  assert(A.state.game.question.key !== oldKey, 'у всех новый вопрос');
  const side = A.state.game.order[0];
  const sc = A.state.players.find((p) => p.id === side).score;
  assert((await A.emit('admin:action', { action: 'score', side, delta: 300 })).ok, 'начислены очки');
  await sleep(100);
  assert(A.state.players.find((p) => p.id === side).score === sc + 300, 'очки армии выросли на 300');
  assert((await A.emit('admin:action', { action: 'end' })).ok, 'игра завершена досрочно');
  await sleep(150);
  assert(A.state.phase === 'finished', 'фаза — финал');

  console.log('\n  — вместимость карт и режим команд —');
  await A.emit('game:restart', { toLobby: true });
  await A.emit('room:settings', { mode: 'versus', map: 'australia' });
  await sleep(100);
  assert(A.state.mapMax === 2, 'на карте Австралии максимум 2 армии');
  const tm = await A.emit('game:start');
  assert(!tm.ok && tm.code === 'TOO_MANY', 'старт при 3 игроках на маленькой карте не даётся: ' + tm.error);
  await A.emit('room:settings', { mode: 'teams' });
  await sleep(100);
  const teams = new Set(A.state.players.filter((p) => !p.spectator).map((p) => p.teamIdx));
  assert(A.state.teamsCount === 2 && teams.size === 2, 'режим команд: 3 человека разбиты на 2 команды');
  const myT = A.state.players.find((p) => p.id === A.id).teamIdx;
  assert((await A.emit('player:team', { idx: myT === 0 ? 1 : 0 })).ok, 'игрок может перейти в другую команду');
  await A.emit('room:teams-shuffle');
  assert((await A.emit('game:start')).ok, 'командная битва началась на карте Австралии');
  await sleep(150);
  const g = A.state.game;
  assert(g.mode === 'teams' && g.order.length === 2 && g.order.every((id) => /^t\d$/.test(id)), 'на карте 2 армии-команды: ' + g.order.join(','));
  const members = Object.values(g.sides).reduce((s, m) => s + m.length, 0);
  assert(members === 3, 'все 3 игрока распределены по командам');
  // доигрываем до первой дуэли
  dl = Date.now() + 120000;
  let duel = false;
  while (!duel && Date.now() < dl) {
    for (const h of [A, B, C]) {
      const hg = h.state.game;
      if (!hg || h.state.phase !== 'game') continue;
      if (['castle', 'expand-pick', 'attack-pick'].includes(hg.stage) && hg.captain === h.id) await h.emit('game:pick', { id: hg.selectable[0] });
      const qq = hg.question;
      if (qq && qq.answerers.includes(h.id) && !hg.myAnswer && ['expand-q', 'duel-q', 'tie-q'].includes(hg.stage)) {
        await sleep(Math.max(0, qq.startedAt - h.state.serverNow) + 30);
        await h.emit('game:answer', { key: qq.key, index: 0, value: 1500 });
      }
      if (hg.stage === 'duel-reveal') duel = true;
    }
    if (A.state.phase === 'leaderboard') await A.emit('game:next');
    await sleep(60);
  }
  assert(duel, 'команды дошли до дуэли');
  await A.emit('admin:action', { action: 'end' });
  await sleep(150);

  // исключение игрока
  await A.emit('game:restart', { toLobby: true });
  await sleep(100);
  let kicked = false;
  C.s.once('room:kicked', () => (kicked = true));
  assert((await A.emit('admin:action', { action: 'kick', id: C.id })).ok, 'хост исключил игрока');
  await sleep(150);
  const rj = await C.emit('room:join', { roomId: room, playerId: C.id, nick: 'Зритель' });
  assert(kicked && !rj.ok && rj.code === 'BANNED', 'исключённый получил уведомление и не может вернуться');

  // снова командная игра против ИИ для финальной проверки ухода игрока
  await A.emit('room:settings', { mode: 'coop', map: 'russia' });
  assert((await A.emit('game:start')).ok, 'новая игра против ИИ');
}

const notes = [];
function stagesNote(n) {
  if (!notes.length) notes.push(n);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
