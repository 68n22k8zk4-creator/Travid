/* =========================================================
   2.5D-карта: SVG-территории на наклонённой плоскости,
   «выдавленная» толщина материка, объёмные фишки (замки, флаги),
   зум кнопками/колёсиком/двойным тапом и перетаскивание.
   ========================================================= */
(function () {
  'use strict';

  const PLAYER_COLORS = [
    { main: '#ff4d6d', dark: '#9f1239', name: 'красный' },
    { main: '#22e584', dark: '#047857', name: 'зелёный' },
    { main: '#3b8bff', dark: '#1e3a8a', name: 'синий' },
    { main: '#fbbf24', dark: '#92400e', name: 'золотой' },
    { main: '#b07cff', dark: '#5b21b6', name: 'фиолетовый' },
    { main: '#22d3ee', dark: '#0e7490', name: 'бирюзовый' },
    { main: '#fb923c', dark: '#9a3412', name: 'оранжевый' },
    { main: '#f472b6', dark: '#9d174d', name: 'розовый' },
  ];
  const TILT = 24;
  const mapCache = {};

  function loadMap(id) {
    id = id || 'russia';
    if (!mapCache[id]) mapCache[id] = fetch(`/maps/${id}.json`).then((r) => r.json());
    return mapCache[id];
  }

  const SVGNS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs, parent) => {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };

  async function create(container, opts) {
    opts = opts || {};
    const data = await loadMap(opts.mapId);
    const W = data.w;
    const H = data.h;
    const narrow = window.innerWidth < 700;
    const tilt = opts.flat ? 0 : opts.tilt != null ? opts.tilt : narrow ? 15 : TILT;

    container.classList.add('mapview');
    if (opts.compact) container.classList.add('compact');
    container.innerHTML = `
      <div class="map-stage">
        <div class="map-plane" style="aspect-ratio:${W}/${H};max-width:min(100%, calc(${opts.compact ? 52 : 70}dvh * ${(W / H).toFixed(3)}));margin:0 auto">
          <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Карта: ${data.name}"></svg>
          <div class="tokens"></div>
        </div>
      </div>
      ${opts.interactive ? '<div class="map-zoom"><button type="button" data-z="in" aria-label="Приблизить">+</button><button type="button" data-z="out" aria-label="Отдалить">−</button><button type="button" data-z="reset" aria-label="Вся карта">⤢</button></div>' : ''}
      <div class="map-credit">карта: amCharts</div>`;
    const stage = container.querySelector('.map-stage');
    const plane = container.querySelector('.map-plane');
    const svg = container.querySelector('svg');
    const tokensBox = container.querySelector('.tokens');
    plane.style.setProperty('--tilt', tilt + 'deg');

    // --- defs: градиенты игроков, штриховка свободных земель, свечение ---
    const defs = el('defs', {}, svg);
    PLAYER_COLORS.forEach((c, i) => {
      const lg = el('linearGradient', { id: `pg${i}`, x1: 0, y1: 0, x2: 0.4, y2: 1 }, defs);
      el('stop', { offset: 0, 'stop-color': c.main, 'stop-opacity': 0.95 }, lg);
      el('stop', { offset: 1, 'stop-color': c.dark, 'stop-opacity': 0.95 }, lg);
    });
    const pat = el('pattern', { id: 'hatch', width: 10, height: 10, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(35)' }, defs);
    el('rect', { width: 10, height: 10, fill: '#1b1930' }, pat);
    el('line', { x1: 0, y1: 0, x2: 0, y2: 10, stroke: '#2a2748', 'stroke-width': 4 }, pat);
    const land = el('linearGradient', { id: 'side', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    el('stop', { offset: 0, 'stop-color': '#5b3fd6' }, land);
    el('stop', { offset: 1, 'stop-color': '#160f33' }, land);

    // --- толщина материка: контур, сдвинутый вниз несколько раз ---
    const extrude = el('g', { class: 'extrude' }, svg);
    const depth = opts.compact ? 6 : 12;
    for (let k = depth; k >= 1; k -= opts.compact ? 2 : 1) {
      el('path', { d: data.outline, transform: `translate(0 ${k})`, fill: k === depth ? '#05030f' : 'url(#side)', opacity: k === depth ? 0.8 : 1 }, extrude);
    }
    el('path', { d: data.outline, class: 'outline-glow' }, svg);

    const terrGroup = el('g', { class: 'terrs' }, svg);
    const paths = {};
    const tokens = {};
    data.territories.forEach((t) => {
      const p = el('path', { d: t.d, class: 'terr free', 'data-id': t.id }, terrGroup);
      const title = el('title', {}, p);
      title.textContent = t.name;
      paths[t.id] = p;
      const tok = document.createElement('div');
      tok.className = 'token empty';
      tok.style.left = (t.x / W) * 100 + '%';
      tok.style.top = (t.y / H) * 100 + '%';
      tok.dataset.id = t.id;
      tokensBox.appendChild(tok);
      tokens[t.id] = tok;
    });
    const names = Object.fromEntries(data.territories.map((t) => [t.id, t.name]));
    const neighbors = Object.fromEntries(data.territories.map((t) => [t.id, t.n]));

    // --- зум и перетаскивание ---
    const view = { s: 1, x: 0, y: 0 };
    function apply(animate) {
      const r = plane.getBoundingClientRect();
      const maxX = ((view.s - 1) * (r.width / view.s)) / 2 + 1;
      const maxY = ((view.s - 1) * (r.height / view.s)) / 2 + 1;
      view.x = Math.max(-maxX, Math.min(maxX, view.x));
      view.y = Math.max(-maxY, Math.min(maxY, view.y));
      plane.style.transition = animate ? 'transform .45s cubic-bezier(.2,.9,.25,1.05)' : 'none';
      plane.style.transform = `rotateX(${tilt}deg) scale(${view.s}) translate(${view.x}px, ${view.y}px)`;
      stage.classList.toggle('zoomed', view.s > 1.01);
      tokensBox.style.setProperty('--ts', String(1 / Math.sqrt(view.s)));
    }
    function zoomTo(s, cx, cy, animate) {
      s = Math.max(1, Math.min(3.2, s));
      if (cx != null) {
        // держим точку (cx, cy) в доле от размера плоскости на месте
        const r = plane.getBoundingClientRect();
        const w = r.width / view.s;
        const h = r.height / view.s;
        view.x = -(cx - 0.5) * w;
        view.y = -(cy - 0.5) * h;
      }
      view.s = s;
      if (s <= 1.01) {
        view.x = 0;
        view.y = 0;
      }
      apply(animate !== false);
    }
    function focus(ids) {
      if (!ids || !ids.length) return zoomTo(1);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      ids.forEach((id) => {
        const b = paths[id].getBBox();
        x0 = Math.min(x0, b.x);
        y0 = Math.min(y0, b.y);
        x1 = Math.max(x1, b.x + b.width);
        y1 = Math.max(y1, b.y + b.height);
      });
      const s = Math.min(2.6, 0.85 * Math.min(W / (x1 - x0), H / (y1 - y0)));
      if (s < 1.3) return zoomTo(1);
      zoomTo(s, (x0 + x1) / 2 / W, (y0 + y1) / 2 / H);
    }

    let suppressClick = false;
    if (opts.interactive) {
      const pts = new Map();
      let start = null;
      stage.addEventListener('pointerdown', (e) => {
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        start = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, s: view.s, d: null, moved: false };
        if (pts.size === 2) {
          const [a, b] = [...pts.values()];
          start.d = Math.hypot(a.x - b.x, a.y - b.y);
        }
      });
      stage.addEventListener('pointermove', (e) => {
        if (!pts.has(e.pointerId) || !start) return;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pts.size === 2 && start.d) {
          const [a, b] = [...pts.values()];
          view.s = Math.max(1, Math.min(3.2, start.s * (Math.hypot(a.x - b.x, a.y - b.y) / start.d)));
          start.moved = true;
          apply(false);
          return;
        }
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (Math.abs(dx) + Math.abs(dy) > 8) start.moved = true;
        if (view.s > 1.01 && start.moved) {
          view.x = start.vx + dx / view.s;
          view.y = start.vy + dy / view.s;
          apply(false);
        }
      });
      const end = (e) => {
        pts.delete(e.pointerId);
        if (start && start.moved) {
          suppressClick = true;
          setTimeout(() => (suppressClick = false), 80);
        }
        if (!pts.size) start = null;
      };
      stage.addEventListener('pointerup', end);
      stage.addEventListener('pointercancel', end);
      stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        zoomTo(view.s * (e.deltaY < 0 ? 1.2 : 1 / 1.2), null, null, false);
      }, { passive: false });
      let lastTap = 0;
      stage.addEventListener('pointerup', (e) => {
        const now = Date.now();
        if (now - lastTap < 300 && e.pointerType === 'touch') {
          const r = plane.getBoundingClientRect();
          zoomTo(view.s > 1.5 ? 1 : 2, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
        }
        lastTap = now;
      });
      container.querySelector('.map-zoom').addEventListener('click', (e) => {
        const b = e.target.closest('[data-z]');
        if (!b) return;
        if (b.dataset.z === 'in') zoomTo(view.s * 1.4, null, null);
        else if (b.dataset.z === 'out') zoomTo(view.s / 1.4, null, null);
        else zoomTo(1);
      });
    }

    svg.addEventListener('click', (e) => {
      if (suppressClick) return;
      const p = e.target.closest('.terr');
      if (p && p.classList.contains('sel') && opts.onPick) opts.onPick(p.dataset.id);
    });
    tokensBox.addEventListener('click', (e) => {
      if (suppressClick) return;
      const t = e.target.closest('.token');
      if (t && paths[t.dataset.id].classList.contains('sel') && opts.onPick) opts.onPick(t.dataset.id);
    });

    const resize = () => {
      tokensBox.style.fontSize = Math.max(7, plane.getBoundingClientRect().width / view.s / (opts.compact ? 70 : 52)) + 'px';
    };
    new ResizeObserver(resize).observe(stage);
    apply(false);
    resize();

    // --- обновление по состоянию игры ---
    let prev = {};
    function update(game, players, meId) {
      if (!game) return;
      const color = {};
      players.forEach((p) => (color[p.id] = p.color));
      const mine = game.turnPid === meId || (game.mySide === game.turnPid && game.captain === meId);
      const myTurn = mine && ['castle', 'expand-pick', 'attack-pick'].includes(game.stage);
      const sel = new Set(myTurn ? game.selectable : []);
      const watchSel = new Set(!myTurn && ['castle', 'expand-pick', 'attack-pick'].includes(game.stage) ? game.selectable : []);
      svg.classList.toggle('picking', myTurn);
      const b = game.battle;
      const showBattle = b && ['duel-q', 'duel-reveal', 'tie-q', 'tie-reveal', 'battle-result'].includes(game.stage);

      for (const id in paths) {
        const t = game.terr[id];
        const p = paths[id];
        const c = t.owner != null ? color[t.owner] : null;
        p.setAttribute('class', 'terr');
        if (c == null) {
          p.classList.add('free');
          p.style.fill = '';
          p.style.stroke = '';
        } else {
          p.style.fill = `url(#pg${c})`;
          p.style.stroke = PLAYER_COLORS[c].main;
        }
        if (sel.has(id)) p.classList.add('sel');
        if (watchSel.has(id)) p.classList.add('watch');
        if (showBattle && b.target === id) p.classList.add('target');
        if (prev[id] && prev[id] !== String(t.owner)) {
          p.classList.add('flash');
        }

        const tok = tokens[id];
        const changed = prev[id] !== undefined && prev[id] !== String(t.owner);
        if (!t.owner) {
          tok.className = 'token empty' + (sel.has(id) ? ' selhint' : '');
          tok.innerHTML = sel.has(id) ? '<span class="pin">＋</span>' : '';
        } else {
          const pc = PLAYER_COLORS[c] || PLAYER_COLORS[0];
          tok.className = 'token ' + (t.castle ? 'castle' : 'flag') + (changed ? ' pop' : '') + (sel.has(id) ? ' selhint' : '');
          tok.style.setProperty('--pc', pc.main);
          tok.style.setProperty('--pd', pc.dark);
          if (t.castle) {
            const hp = [0, 1, 2].map((i) => `<i class="${i < t.hp ? 'on' : ''}"></i>`).join('');
            tok.innerHTML = `<span class="ico">🏰</span><span class="hp">${hp}</span><span class="val">${t.value}</span>`;
          } else {
            tok.innerHTML = `<span class="shield"><span class="val">${t.value}</span></span>`;
          }
        }
        if (showBattle && b.target === id) tok.insertAdjacentHTML('beforeend', '<span class="swords">⚔️</span>');
        prev[id] = String(t.owner);
      }
      setTimeout(() => Object.values(paths).forEach((p) => p.classList.remove('flash')), 900);
    }

    return { update, focus, zoomTo, names, neighbors, colors: PLAYER_COLORS, data };
  }

  window.MapView = { create, colors: PLAYER_COLORS, loadMap };
})();
