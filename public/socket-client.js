/* =========================================================
   Общая логика клиента: сессия, Socket.IO, навигация между
   страницами, переподключение, 3D-фон, утилиты интерфейса.
   Подключается на всех страницах ПОСЛЕ /socket.io/socket.io.js и sfx.js
   ========================================================= */
(function () {
  'use strict';

  // ---------- localStorage ----------
  const LS = {
    get(k, d) {
      try {
        const v = localStorage.getItem('trivia.' + k);
        return v == null ? d : JSON.parse(v);
      } catch (e) {
        return d;
      }
    },
    set(k, v) {
      try {
        if (v == null) localStorage.removeItem('trivia.' + k);
        else localStorage.setItem('trivia.' + k, JSON.stringify(v));
      } catch (e) {
        /* приватный режим — игнорируем */
      }
    },
  };

  // ---------- Персонажи ----------
  const AVATARS = {
    fox: { n: 'Лис', c: ['#fb923c', '#7c2d12'], img: true },
    cat: { n: 'Кот', c: ['#a855f7', '#1e1b4b'], img: true },
    robot: { n: 'Робот', c: ['#8b5cf6', '#0f172a'], img: true },
    alien: { n: 'Пришелец', c: ['#84cc16', '#052e16'], img: true },
    ninja: { n: 'Ниндзя', c: ['#64748b', '#020617'], img: true },
    wizard: { n: 'Маг', c: ['#c4b5fd', '#3b0764'], img: true },
    dragon: { n: 'Дракон', c: ['#f97316', '#450a0a'], img: true },
    panda: { n: 'Панда', c: ['#e2e8f0', '#1e293b'], img: true },
    unicorn: { n: 'Единорог', c: ['#d8b4fe', '#2e1065'], img: true },
    ghost: { n: 'Призрак', c: ['#a78bfa', '#1e1b4b'], img: true },
    astronaut: { n: 'Космонавт', c: ['#60a5fa', '#172554'], img: true },
    octopus: { n: 'Осьминог', c: ['#9333ea', '#1e1b4b'], img: true },
    // особые «армии» командного режима
    team: { e: '🛡️', n: 'Команда', c: ['#3b8bff', '#1e3a8a'] },
    boss: { e: '👾', n: 'ИИ', c: ['#ff4d6d', '#4c0519'] },
  };

  // ---------- Утилиты ----------
  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    let s = '';
    for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function normCode(c) {
    return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }

  function orb(avatarId, cls, inner) {
    const a = AVATARS[avatarId] || { e: '❔', c: ['#475569', '#1e293b'] };
    const big = /\b(lg|xl)\b/.test(cls || '');
    const face = a.img
      ? `<img class="ava" src="/avatars/${avatarId}${big ? '' : '-sm'}.webp" alt="${a.n}" draggable="false" loading="lazy">`
      : `<span class="emo">${a.e}</span>`;
    return `<div class="orb ${a.img ? 'has-img' : ''} ${cls || ''}" style="--c1:${a.c[0]};--c2:${a.c[1]}">${face}${inner || ''}</div>`;
  }

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function $$(sel, root) {
    return [...(root || document).querySelectorAll(sel)];
  }

  // ---------- Сессия ----------
  const session = {
    get playerId() {
      let id = LS.get('playerId');
      if (!id || String(id).length < 8) {
        id = uid();
        LS.set('playerId', id);
      }
      return id;
    },
    get nick() {
      return LS.get('nick', '');
    },
    set nick(v) {
      LS.set('nick', v);
    },
    get room() {
      return LS.get('room', null);
    },
    set room(v) {
      LS.set('room', v);
    },
  };

  // ---------- Тосты / индикатор связи ----------
  function ensureToasts() {
    let t = $('.toasts');
    if (!t) {
      t = document.createElement('div');
      t.className = 'toasts';
      t.setAttribute('aria-live', 'polite');
      document.body.appendChild(t);
    }
    return t;
  }

  function toast(msg, type, ms) {
    const el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = msg;
    ensureToasts().appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .3s, transform .3s';
      el.style.opacity = '0';
      el.style.transform = 'translateY(10px)';
      setTimeout(() => el.remove(), 320);
    }, ms || 2600);
  }

  let connBanner = null;
  let connTimer = null;
  function showConn(show) {
    clearTimeout(connTimer);
    if (show) {
      connTimer = setTimeout(() => {
        if (!connBanner) {
          connBanner = document.createElement('div');
          connBanner.className = 'conn';
          connBanner.textContent = 'Переподключение…';
          document.body.appendChild(connBanner);
        }
      }, 1200);
    } else if (connBanner) {
      connBanner.remove();
      connBanner = null;
    }
  }

  // ---------- 3D-фон ----------
  function mountScene() {
    if ($('.scene')) return;
    const scene = document.createElement('div');
    scene.className = 'scene';
    scene.setAttribute('aria-hidden', 'true');
    const shapes = [
      { cls: 'cube', l: 8, t: 14, s: 44, d: 0 },
      { cls: 'ring3d', l: 78, t: 10, s: 0, d: -3 },
      { cls: 'cube', l: 84, t: 46, s: 30, d: -6 },
      { cls: 'pyramid', l: 12, t: 58, s: 0, d: -2 },
      { cls: 'cube', l: 52, t: 6, s: 22, d: -4 },
    ];
    let html = '<div class="horizon"></div><div class="floor"></div>';
    for (const s of shapes) {
      const inner = s.cls === 'cube' ? '<i></i><i></i><i></i><i></i><i></i><i></i>' : '';
      const style = s.cls === 'cube' ? `--s:${s.s}px` : '';
      html += `<div class="shape" style="left:${s.l}%;top:${s.t}%;animation-delay:${s.d}s"><div class="${s.cls}" style="${style}">${inner}</div></div>`;
    }
    scene.innerHTML = html;
    document.body.prepend(scene);
  }

  // Наклон карточек за курсором (только мышь — на телефоне не мешаем скроллу)
  function tilt(el, max) {
    if (!el || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    max = max || 8;
    el.classList.add('tilt');
    el.addEventListener('pointermove', (e) => {
      const r = el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width - 0.5;
      const y = (e.clientY - r.top) / r.height - 0.5;
      el.style.transform = `perspective(900px) rotateX(${(-y * max).toFixed(2)}deg) rotateY(${(x * max).toFixed(2)}deg)`;
    });
    el.addEventListener('pointerleave', () => {
      el.style.transform = '';
    });
  }

  // ---------- Socket.IO и состояние ----------
  let socket = null;
  let state = null;
  let offset = 0;
  let page = null;
  let onStateCb = null;
  let roomId = null;
  let leaving = false;
  let joinInFlight = false;

  function now() {
    return Date.now() + offset;
  }

  function go(url, replace) {
    if (leaving) return;
    leaving = true;
    document.body.style.transition = 'opacity .18s ease';
    document.body.style.opacity = '0';
    setTimeout(() => {
      if (replace) location.replace(url);
      else location.href = url;
    }, 160);
    // если переход отменили (например, bfcache) — вернём видимость
    setTimeout(() => {
      leaving = false;
      document.body.style.opacity = '1';
    }, 3000);
  }

  function getSocket() {
    if (socket) return socket;
    if (typeof io !== 'function') {
      toast('Не удалось загрузить Socket.IO', 'err', 5000);
      return null;
    }
    socket = io({
      reconnection: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 4000,
      timeout: 10000,
    });
    socket.on('connect', () => {
      showConn(false);
      if (roomId) join();
    });
    socket.on('disconnect', () => showConn(true));
    socket.on('connect_error', () => showConn(true));
    socket.on('room:state', (st) => handleState(st));
    socket.on('room:notice', (n) => n && n.text && toast(n.text, '', 2600));
    socket.on('room:kicked', () => {
      session.room = null;
      roomId = null;
      toast('Хост исключил тебя из комнаты', 'err', 4000);
      setTimeout(() => go('/', true), 1500);
    });
    return socket;
  }

  function emit(event, data) {
    const s = getSocket();
    return new Promise((resolve) => {
      if (!s) return resolve({ ok: false, error: 'Нет соединения' });
      s.timeout(8000).emit(event, data || {}, (err, res) => {
        if (err) resolve({ ok: false, error: 'Сервер не ответил, проверьте интернет' });
        else resolve(res || { ok: false });
      });
    });
  }

  function targetPage(st) {
    if (!st || !st.me) return null;
    const ok = !!st.me.avatar || st.me.spectator;
    switch (st.phase) {
      case 'lobby':
        if (page === 'character-select') return 'character-select';
        return st.me.avatar || st.me.spectator ? 'lobby' : 'character-select';
      case 'game':
        return ok ? 'game' : 'character-select';
      case 'leaderboard':
        return ok ? 'leaderboard' : 'character-select';
      case 'finished':
        return 'result';
      default:
        return null;
    }
  }

  function handleState(st) {
    if (!st) return;
    offset = st.serverNow - Date.now();
    const prev = state;
    state = st;
    if (st.id) {
      roomId = st.id;
      session.room = st.id;
    }
    const target = targetPage(st);
    if (target && target !== page) {
      go(`/${target}?room=${encodeURIComponent(st.id)}`, true);
      return;
    }
    if (onStateCb) {
      try {
        onStateCb(st, prev);
      } catch (e) {
        console.error(e);
      }
    }
    if (window.Admin) Admin.update(st);
  }

  async function join() {
    if (!roomId || joinInFlight) return;
    joinInFlight = true;
    const res = await emit('room:join', { roomId, playerId: session.playerId });
    joinInFlight = false;
    if (res.ok) {
      handleState(res.state);
      return;
    }
    if (res.code === 'BANNED') {
      session.room = null;
      toast(res.error, 'err', 4000);
      setTimeout(() => go('/', true), 1500);
    } else if (res.code === 'NO_ROOM') {
      session.room = null;
      toast('Комната не найдена или уже закрыта', 'err');
      setTimeout(() => go('/', true), 1200);
    } else if (res.code === 'NEED_NICK' || res.code === 'FULL') {
      go(`/?room=${encodeURIComponent(roomId)}`, true);
    } else if (res.error) {
      toast(res.error, 'err');
    }
  }

  function inviteLink(code) {
    return `${location.origin}/room/${code || roomId}`;
  }

  async function share(code) {
    const url = inviteLink(code);
    const text = `Залетай в Неон Тривиадор — захватим Россию! Код комнаты: ${code || roomId}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Неон Тривиадор', text, url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    copy(url);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Ссылка скопирована', 'ok');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        toast('Ссылка скопирована', 'ok');
      } catch (_) {
        toast(text, '', 6000);
      }
      ta.remove();
    }
  }

  async function leaveRoom() {
    await emit('room:leave', {});
    session.room = null;
    go('/');
  }

  // Возврат во вкладку на телефоне: переподключаемся и запрашиваем свежее состояние
  function setupLifecycle() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const s = getSocket();
      if (!s) return;
      if (!s.connected) s.connect();
      else if (roomId) join();
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        leaving = false;
        document.body.style.opacity = '1';
        const s = getSocket();
        if (s && !s.connected) s.connect();
        else if (roomId) join();
      }
    });
    window.addEventListener('online', () => {
      const s = getSocket();
      if (s && !s.connected) s.connect();
    });
  }

  /**
   * Инициализация страницы.
   * @param {{page:string, onState?:Function, needRoom?:boolean}} opts
   */
  function init(opts) {
    page = opts.page;
    onStateCb = opts.onState || null;
    mountScene();
    ensureToasts();
    if (window.Sfx) {
      Sfx.mountSettings();
      Sfx.mood(opts.mood || 'calm');
    }
    setupLifecycle();
    document.body.style.opacity = '1';
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    if (opts.needRoom === false) return;
    const params = new URLSearchParams(location.search);
    roomId = normCode(params.get('room')) || session.room;
    if (!roomId) {
      go('/', true);
      return;
    }
    if (normCode(params.get('room')) !== roomId) {
      history.replaceState(null, '', `${location.pathname}?room=${roomId}`);
    }
    const s = getSocket();
    if (s && s.connected) join();
  }

  window.App = {
    init,
    emit,
    go,
    now,
    join,
    share,
    copy,
    inviteLink,
    leaveRoom,
    toast,
    tilt,
    orb,
    esc,
    normCode,
    $,
    $$,
    LS,
    AVATARS,
    session,
    getSocket,
    get state() {
      return state;
    },
    get roomId() {
      return roomId;
    },
    set roomId(v) {
      roomId = v;
    },
  };
})();
