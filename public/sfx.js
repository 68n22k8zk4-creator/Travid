/* =========================================================
   Звук и музыка: всё синтезируется через Web Audio API,
   внешних аудиофайлов нет. Плюс общая панель настроек.
   Музыка привязана к общим часам, поэтому при переходе между
   страницами она продолжается с того же места.
   ========================================================= */
(function () {
  'use strict';

  const KEY = 'trivia.settings';
  const DEFAULTS = { music: true, sfx: true, musicVol: 0.45, sfxVol: 0.8, vibrate: true, fx3d: true };
  let settings = Object.assign({}, DEFAULTS);
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(KEY) || '{}'));
  } catch (e) {
    /* ignore */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch (e) {
      /* ignore */
    }
  };

  let ctx = null;
  let master, musicBus, sfxBus, delay, delayFb, delayWet;
  let unlocked = false;
  let mood = 'calm';

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.9;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      master.connect(comp).connect(ctx.destination);
      musicBus = ctx.createGain();
      sfxBus = ctx.createGain();
      musicBus.connect(master);
      sfxBus.connect(master);
      // лёгкое эхо для музыки
      delay = ctx.createDelay(1);
      delay.delayTime.value = 0.3;
      delayFb = ctx.createGain();
      delayFb.gain.value = 0.32;
      delayWet = ctx.createGain();
      delayWet.gain.value = 0.35;
      delay.connect(delayFb).connect(delay);
      delay.connect(delayWet).connect(musicBus);
      applyVolumes();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  function applyVolumes() {
    if (!ctx) return;
    const t = ctx.currentTime;
    musicBus.gain.setTargetAtTime(settings.music ? settings.musicVol * 0.55 : 0, t, 0.08);
    sfxBus.gain.setTargetAtTime(settings.sfx ? settings.sfxVol : 0, t, 0.02);
  }

  // ---------- Примитивы синтеза ----------
  function tone(o) {
    if (!ctx) return;
    const t = o.when != null ? o.when : ctx.currentTime;
    const dur = o.dur || 0.15;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.f, t);
    if (o.slide) osc.frequency.exponentialRampToValueAtTime(o.slide, t + dur);
    if (o.detune) osc.detune.value = o.detune;
    const vol = o.vol == null ? 0.3 : o.vol;
    const a = o.attack || 0.005;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    let node = osc;
    if (o.lp) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = o.lp;
      f.Q.value = o.q || 0.7;
      osc.connect(f);
      node = f;
    }
    node.connect(g);
    g.connect(o.dest || sfxBus);
    if (o.send) g.connect(delay);
    osc.start(t);
    osc.stop(t + dur + 0.05);
  }

  let noiseBuf = null;
  function noise(o) {
    if (!ctx) return;
    if (!noiseBuf) {
      noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const t = o.when != null ? o.when : ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = o.ftype || 'bandpass';
    f.frequency.setValueAtTime(o.f || 1000, t);
    if (o.slide) f.frequency.exponentialRampToValueAtTime(o.slide, t + o.dur);
    f.Q.value = o.q || 1;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(o.vol || 0.2, t + (o.attack || 0.01));
    g.gain.exponentialRampToValueAtTime(0.0001, t + o.dur);
    src.connect(f).connect(g).connect(o.dest || sfxBus);
    src.start(t);
    src.stop(t + o.dur + 0.05);
  }

  const N = (n) => 440 * Math.pow(2, (n - 69) / 12); // MIDI → Гц

  // ---------- Звуковые эффекты ----------
  const FX = {
    click() {
      tone({ f: 720, type: 'square', dur: 0.05, vol: 0.08, lp: 3000 });
    },
    select() {
      tone({ f: N(76), type: 'triangle', dur: 0.09, vol: 0.22 });
      tone({ f: N(83), type: 'triangle', dur: 0.14, vol: 0.2, when: ctx.currentTime + 0.06 });
    },
    answer() {
      tone({ f: 300, slide: 900, type: 'sine', dur: 0.14, vol: 0.25 });
    },
    correct() {
      [72, 76, 79, 84].forEach((n, i) => tone({ f: N(n), type: 'triangle', dur: 0.22, vol: 0.25, when: ctx.currentTime + i * 0.07 }));
      tone({ f: N(96), type: 'sine', dur: 0.5, vol: 0.08, when: ctx.currentTime + 0.28 });
    },
    wrong() {
      tone({ f: 220, slide: 90, type: 'sawtooth', dur: 0.42, vol: 0.16, lp: 900 });
      tone({ f: 233, slide: 95, type: 'square', dur: 0.42, vol: 0.06, lp: 700 });
    },
    tick() {
      tone({ f: 1250, type: 'sine', dur: 0.05, vol: 0.12 });
    },
    urgent() {
      tone({ f: 880, type: 'square', dur: 0.07, vol: 0.09, lp: 2500 });
    },
    timeup() {
      tone({ f: 520, slide: 180, type: 'triangle', dur: 0.5, vol: 0.25 });
    },
    whoosh() {
      noise({ f: 400, slide: 3500, dur: 0.35, vol: 0.12, q: 0.8 });
    },
    join() {
      tone({ f: 420, slide: 980, type: 'sine', dur: 0.16, vol: 0.22 });
    },
    leave() {
      tone({ f: 700, slide: 260, type: 'sine', dur: 0.2, vol: 0.18 });
    },
    start() {
      [60, 64, 67, 72, 76].forEach((n, i) => tone({ f: N(n), type: 'sawtooth', dur: 0.18, vol: 0.12, lp: 2500, when: ctx.currentTime + i * 0.06 }));
      noise({ f: 300, slide: 6000, dur: 0.5, vol: 0.1, when: ctx.currentTime + 0.05 });
    },
    beep() {
      tone({ f: N(72), type: 'square', dur: 0.12, vol: 0.12, lp: 2200 });
    },
    go() {
      tone({ f: N(84), type: 'square', dur: 0.3, vol: 0.14, lp: 3000 });
    },
    rankUp() {
      tone({ f: N(79), type: 'triangle', dur: 0.12, vol: 0.18 });
      tone({ f: N(86), type: 'triangle', dur: 0.2, vol: 0.18, when: ctx.currentTime + 0.08 });
    },
    win() {
      const t0 = ctx.currentTime;
      const seq = [
        [67, 0, 0.14],
        [72, 0.15, 0.14],
        [76, 0.3, 0.14],
        [79, 0.45, 0.3],
        [76, 0.78, 0.14],
        [79, 0.93, 0.7],
      ];
      seq.forEach(([n, d, l]) => {
        tone({ f: N(n), type: 'square', dur: l + 0.05, vol: 0.12, lp: 3200, when: t0 + d });
        tone({ f: N(n - 12), type: 'triangle', dur: l + 0.05, vol: 0.15, when: t0 + d });
      });
      [60, 64, 67, 72].forEach((n) => tone({ f: N(n), type: 'sawtooth', dur: 1.6, vol: 0.05, lp: 1800, attack: 0.05, when: t0 + 0.93 }));
    },
    capture() {
      [55, 62, 67, 74].forEach((n, i) => tone({ f: N(n), type: 'sawtooth', dur: 0.25, vol: 0.1, lp: 2400, when: ctx.currentTime + i * 0.09 }));
      noise({ f: 200, slide: 2500, dur: 0.4, vol: 0.12 });
    },
    boom() {
      tone({ f: 120, slide: 30, type: 'sine', dur: 0.6, vol: 0.5 });
      noise({ f: 600, slide: 80, ftype: 'lowpass', dur: 0.7, vol: 0.4, q: 0.5 });
    },
    shield() {
      tone({ f: N(88), type: 'triangle', dur: 0.5, vol: 0.15 });
      tone({ f: N(95), type: 'sine', dur: 0.7, vol: 0.1, when: ctx.currentTime + 0.05 });
    },
    myturn() {
      tone({ f: N(79), type: 'square', dur: 0.1, vol: 0.1, lp: 3000 });
      tone({ f: N(84), type: 'square', dur: 0.18, vol: 0.1, lp: 3000, when: ctx.currentTime + 0.1 });
    },
    pop() {
      tone({ f: 200 + Math.random() * 600, slide: 60, type: 'sine', dur: 0.12, vol: 0.1 });
    },
  };

  function play(name) {
    if (!settings.sfx || !unlocked) return;
    if (!ensure() || !FX[name]) return;
    try {
      FX[name]();
    } catch (e) {
      /* ignore */
    }
  }

  // ---------- Процедурная музыка ----------
  const BPM = 104;
  const STEP = 60 / BPM / 4; // шестнадцатые
  const CHORDS = [
    [57, 60, 64], // Am
    [53, 57, 60], // F
    [48, 52, 55], // C
    [55, 59, 62], // G
  ];
  let musicTimer = null;
  let nextStepTime = 0;
  let stepIndex = 0;

  function scheduleStep(step, t) {
    const bar = Math.floor(step / 16) % 4;
    const s = step % 16;
    const ch = CHORDS[bar];
    const game = mood === 'game';
    // пэд на каждый такт
    if (s === 0) {
      ch.forEach((n, i) => {
        tone({ f: N(n), type: 'sawtooth', dur: STEP * 16, vol: 0.035, lp: 900, attack: 0.4, detune: i * 4 - 4, when: t, dest: musicBus });
      });
    }
    // бас
    if (s === 0 || s === 6 || s === 8 || (game && s === 14)) {
      tone({ f: N(ch[0] - 24), type: 'triangle', dur: STEP * 3, vol: 0.18, when: t, dest: musicBus });
    }
    // арпеджио
    if (s % 2 === 0) {
      const order = [0, 1, 2, 1, 2, 0, 2, 1];
      const n = ch[order[(s / 2) % 8]] + 12 + (s >= 8 && game ? 12 : 0);
      tone({ f: N(n), type: 'triangle', dur: STEP * 1.6, vol: game ? 0.07 : 0.055, when: t, dest: musicBus, send: true });
    }
    // мягкая бочка и хэт
    if (s === 0 || s === 8) tone({ f: 130, slide: 42, type: 'sine', dur: 0.22, vol: game ? 0.3 : 0.18, when: t, dest: musicBus });
    if (game && (s === 4 || s === 12)) noise({ f: 1800, dur: 0.12, vol: 0.06, q: 0.6, when: t, dest: musicBus });
    if (s % 4 === 2) noise({ f: 8000, ftype: 'highpass', dur: 0.04, vol: game ? 0.05 : 0.025, when: t, dest: musicBus });
  }

  function musicLoop() {
    if (!ctx) return;
    while (nextStepTime < ctx.currentTime + 0.25) {
      scheduleStep(stepIndex, nextStepTime);
      nextStepTime += STEP;
      stepIndex += 1;
    }
  }

  function startMusic() {
    if (!settings.music || !unlocked || musicTimer) return;
    if (!ensure()) return;
    // синхронизация с часами: музыка «продолжается» после смены страницы
    const g = Date.now() / 1000;
    stepIndex = Math.ceil(g / STEP);
    nextStepTime = ctx.currentTime + (stepIndex * STEP - g) + 0.05;
    musicTimer = setInterval(musicLoop, 50);
    musicLoop();
  }

  function stopMusic() {
    clearInterval(musicTimer);
    musicTimer = null;
  }

  // ---------- Разблокировка звука по первому касанию ----------
  function unlock() {
    if (unlocked) return;
    if (!ensure()) return;
    unlocked = true;
    // пустой буфер — нужен старым iOS
    try {
      const b = ctx.createBuffer(1, 1, 22050);
      const s = ctx.createBufferSource();
      s.buffer = b;
      s.connect(ctx.destination);
      s.start(0);
    } catch (e) {
      /* ignore */
    }
    startMusic();
    ['pointerdown', 'touchend', 'keydown', 'click'].forEach((ev) => window.removeEventListener(ev, unlock, true));
  }
  ['pointerdown', 'touchend', 'keydown', 'click'].forEach((ev) => window.addEventListener(ev, unlock, true));

  document.addEventListener('visibilitychange', () => {
    if (!ctx) return;
    if (document.visibilityState === 'hidden') {
      stopMusic();
      ctx.suspend().catch(() => {});
    } else {
      ctx.resume().catch(() => {});
      startMusic();
    }
  });

  // Звук клика на всех кнопках
  document.addEventListener(
    'click',
    (e) => {
      const b = e.target.closest('.btn, button.chip, .settings-btn, .switch');
      if (b && !b.disabled) play('click');
    },
    true
  );

  function vibrate(p) {
    if (settings.vibrate && navigator.vibrate) {
      try {
        navigator.vibrate(p);
      } catch (e) {
        /* ignore */
      }
    }
  }

  // ---------- Панель настроек ----------
  function apply3d() {
    document.body.classList.toggle('no-3d', !settings.fx3d);
  }

  function mountSettings() {
    apply3d();
    if (document.querySelector('.settings-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'settings-btn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Настройки');
    btn.textContent = '⚙️';
    btn.addEventListener('click', openSettings);
    document.body.appendChild(btn);
  }

  function openSettings() {
    if (document.querySelector('.modal')) return;
    const m = document.createElement('div');
    m.className = 'modal';
    m.innerHTML = `
      <div class="sheet glass glow" role="dialog" aria-modal="true" aria-label="Настройки">
        <div class="row" style="justify-content:space-between;margin-bottom:6px">
          <h2>Настройки</h2>
          <button class="btn ghost icon" data-close aria-label="Закрыть">✕</button>
        </div>
        <div class="setting"><span class="lbl">🎵 Музыка<small>Фоновый синтвейв</small></span><button class="switch" data-k="music" role="switch"></button></div>
        <div class="setting"><span class="lbl">Громкость музыки</span><input type="range" min="0" max="1" step="0.05" data-v="musicVol"></div>
        <div class="setting"><span class="lbl">🔊 Звуки<small>Клики, ответы, таймер</small></span><button class="switch" data-k="sfx" role="switch"></button></div>
        <div class="setting"><span class="lbl">Громкость звуков</span><input type="range" min="0" max="1" step="0.05" data-v="sfxVol"></div>
        <div class="setting"><span class="lbl">📳 Вибрация<small>На Android-телефонах</small></span><button class="switch" data-k="vibrate" role="switch"></button></div>
        <div class="setting"><span class="lbl">🧊 3D-фон<small>Выключите на слабых телефонах</small></span><button class="switch" data-k="fx3d" role="switch"></button></div>
        <p class="muted" style="font-size:13px;margin:14px 0 0">На iPhone звук может не играть, если включён беззвучный режим.</p>
      </div>`;
    const sync = () => {
      m.querySelectorAll('[data-k]').forEach((s) => s.setAttribute('aria-checked', String(!!settings[s.dataset.k])));
      m.querySelectorAll('[data-v]').forEach((r) => (r.value = settings[r.dataset.v]));
    };
    m.addEventListener('click', (e) => {
      if (e.target === m || e.target.closest('[data-close]')) {
        m.remove();
        return;
      }
      const sw = e.target.closest('[data-k]');
      if (sw) {
        const k = sw.dataset.k;
        settings[k] = !settings[k];
        save();
        sync();
        if (k === 'music') settings.music ? (unlock(), startMusic()) : stopMusic();
        if (k === 'fx3d') apply3d();
        applyVolumes();
        if (k === 'vibrate' && settings.vibrate) vibrate(30);
      }
    });
    m.addEventListener('input', (e) => {
      const r = e.target.closest('[data-v]');
      if (!r) return;
      settings[r.dataset.v] = parseFloat(r.value);
      save();
      applyVolumes();
    });
    m.addEventListener('change', (e) => {
      if (e.target.dataset.v === 'sfxVol') play('select');
    });
    sync();
    document.body.appendChild(m);
  }

  window.Sfx = {
    play,
    vibrate,
    mountSettings,
    openSettings,
    mood(m) {
      mood = m === 'game' ? 'game' : 'calm';
    },
    get settings() {
      return Object.assign({}, settings);
    },
  };
})();
