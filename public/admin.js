/* =========================================================
   Админка хоста: вход по паролю, управление игрой.
   Кнопка 🛠 видна только хосту. Пароль проверяет сервер.
   ========================================================= */
(function () {
  'use strict';

  let st = null;
  let btn = null;
  let modal = null;

  const esc = (s) => (window.App ? App.esc(s) : String(s));
  const $ = (sel, root) => (root || document).querySelector(sel);

  function ensureButton() {
    if (btn) return;
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'admin-btn hidden';
    btn.setAttribute('aria-label', 'Админка хоста');
    btn.textContent = '🛠';
    btn.addEventListener('click', open);
    document.body.appendChild(btn);
  }

  async function act(action, extra) {
    const r = await App.emit('admin:action', Object.assign({ action }, extra || {}));
    if (!r.ok) App.toast(r.error || 'Не получилось', 'err');
    return r;
  }

  function close() {
    if (modal) modal.remove();
    modal = null;
  }

  function open() {
    if (!st || !st.me || !st.me.isHost) return;
    close();
    modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = '<div class="sheet glass glow" role="dialog" aria-modal="true" aria-label="Админка"></div>';
    modal.addEventListener('click', onClick);
    modal.addEventListener('submit', onSubmit);
    document.body.appendChild(modal);
    render();
  }

  function render() {
    if (!modal || !st) return;
    const sheet = $('.sheet', modal);
    const head = `<div class="row" style="justify-content:space-between;margin-bottom:6px">
        <h2>🛠 Админка</h2><button class="btn ghost icon" data-close aria-label="Закрыть">✕</button></div>`;
    if (!st.me.isAdmin) {
      sheet.innerHTML = `${head}
        <form class="stack" id="adminForm" autocomplete="off">
          <p class="muted" style="margin:0">Управление игрой доступно только хосту. Введи пароль.</p>
          <input class="input code" id="adminPass" type="password" inputmode="numeric" maxlength="12" placeholder="••••" aria-label="Пароль админки">
          <button class="btn block gold" type="submit">Войти</button>
        </form>`;
      setTimeout(() => {
        const i = $('#adminPass', modal);
        if (i) i.focus();
      }, 50);
      return;
    }
    const g = st.game;
    const inGame = st.phase === 'game' || st.phase === 'leaderboard';
    const armies = g ? g.order.map((id) => st.players.find((p) => p.id === id)).filter(Boolean) : [];
    const humans = st.players.filter((p) => !p.virtual && !p.isBot && p.id !== st.me.id);
    sheet.innerHTML = `${head}
      <div class="setting"><span class="lbl">👁 Видеть правильные ответы<small>Только ты, другие игроки не видят</small></span>
        <button class="switch" data-act="show" role="switch" aria-checked="${!!st.me.adminShow}"></button></div>
      ${
        inGame
          ? `<h3 style="margin-top:10px">Ход игры</h3>
      <div class="admin-grid">
        ${g && g.paused ? '<button class="btn teal" data-act="resume">▶ Продолжить</button>' : '<button class="btn ghost" data-act="pause">⏸ Пауза</button>'}
        <button class="btn ghost" data-act="extend">⏱ +10 секунд</button>
        <button class="btn ghost" data-act="skip">⏭ Пропустить этап</button>
        <button class="btn ghost" data-act="replace">🔄 Заменить вопрос</button>
        <button class="btn pink" data-act="end" style="grid-column:1/-1">🏁 Завершить игру сейчас</button>
      </div>`
          : '<p class="muted">Управление ходом игры появится, когда начнётся партия.</p>'
      }
      ${
        armies.length
          ? `<h3 style="margin-top:12px">Очки армий</h3>
      ${armies
        .map(
          (p) => `<div class="admin-row"><span class="who">${p.color != null ? `<span class="chip pc${p.color}" style="min-height:24px;padding:0 8px;margin-right:6px"><span style="width:10px;height:10px;border-radius:50%;background:var(--pc)"></span></span>` : ''}${esc(p.nick)} · ${p.score}</span>
          <button class="btn ghost" data-score="-100" data-side="${p.id}">−100</button><button class="btn ghost" data-score="100" data-side="${p.id}">+100</button></div>`
        )
        .join('')}`
          : ''
      }
      ${
        humans.length
          ? `<h3 style="margin-top:12px">Игроки</h3>
      ${humans
        .map(
          (p) => `<div class="admin-row"><span class="who">${esc(p.nick)}${p.connected ? '' : ' <span class="muted">(не в сети)</span>'}</span>
          <button class="btn ghost" data-host="${p.id}" ${p.connected ? '' : 'disabled'}>👑 Хост</button><button class="btn ghost" data-kick="${p.id}">🚫 Исключить</button></div>`
        )
        .join('')}`
          : ''
      }`;
  }

  async function onSubmit(e) {
    e.preventDefault();
    const i = $('#adminPass', modal);
    const r = await App.emit('admin:auth', { password: i ? i.value : '' });
    if (r.ok) {
      App.toast('Доступ к админке открыт', 'ok');
      Sfx.play('correct');
    } else {
      App.toast(r.error || 'Неверный пароль', 'err');
      Sfx.play('wrong');
      if (i) {
        i.value = '';
        i.focus();
      }
    }
  }

  async function onClick(e) {
    if (e.target === modal || e.target.closest('[data-close]')) return close();
    const a = e.target.closest('[data-act]');
    if (a) {
      const action = a.dataset.act;
      if (action === 'show') return act('show', { on: !st.me.adminShow });
      if (action === 'extend') return act('extend', { sec: 10 });
      if (action === 'end' && !confirm('Завершить игру прямо сейчас?')) return;
      return act(action);
    }
    const sc = e.target.closest('[data-score]');
    if (sc) return act('score', { side: sc.dataset.side, delta: +sc.dataset.score });
    const k = e.target.closest('[data-kick]');
    if (k) {
      const p = st.players.find((x) => x.id === k.dataset.kick);
      if (p && confirm(`Исключить ${p.nick} из комнаты? Вернуться он не сможет.`)) act('kick', { id: p.id });
      return;
    }
    const h = e.target.closest('[data-host]');
    if (h) {
      const p = st.players.find((x) => x.id === h.dataset.host);
      if (p && confirm(`Передать роль хоста игроку ${p.nick}?`)) {
        const r = await act('host', { id: p.id });
        if (r.ok) close();
      }
    }
  }

  function update(state) {
    st = state;
    ensureButton();
    const host = !!(st.me && st.me.isHost);
    btn.classList.toggle('hidden', !host);
    btn.classList.toggle('on', !!(st.me && st.me.isAdmin));
    if (!host) close();
    else if (modal && (st.me.isAdmin || !$('#adminForm', modal))) render(); // не сбиваем ввод пароля
    // паузу видят все
    let veil = document.querySelector('.pause-veil');
    const paused = !!(st.game && st.game.paused && st.phase !== 'finished');
    if (paused && !veil) {
      veil = document.createElement('div');
      veil.className = 'pause-veil';
      veil.textContent = '⏸ Пауза';
      document.body.appendChild(veil);
    } else if (!paused && veil) veil.remove();
  }

  window.Admin = { update, open };
})();
