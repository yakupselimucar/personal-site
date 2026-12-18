/**
 * Giriş sahnesi: ASCII karakterlerle çizilmiş 3B yol ve yürüyen figür.
 *
 * Akış:  sahne geçişi (küçük FBO) -> ASCII geçişi (ekran)
 *
 * URL parametreleri (test için):  ?t=8  zamanı sabitler,  ?still  animasyonu durdurur.
 */
(function () {
  'use strict';

  const { VERTEX, SCENE_FS, ASCII_FS } = window.SHADERS;
  const { computePose, stateAt, TIMELINE, JOINT_COUNT } = window.Runner;
  const World = window.World;
  const Runner = window.Runner;

  const root = document.documentElement;
  const canvas = document.getElementById('stage');
  const params = new URLSearchParams(location.search);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fixedTime = params.has('t') ? Number(params.get('t')) : null;
  const frozen = reducedMotion || params.has('still') || fixedTime !== null;

  const FONT = '"SF Mono", ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace';
  const ATLAS_LEVELS = 9;     // yoğunluk basamağı (0 = boşluk)
  const ATLAS_VARIANTS = 6;   // her basamak için alternatif karakter sayısı

  /** @type {WebGL2RenderingContext | null} */
  const gl = canvas.getContext('webgl2', {
    antialias: false,
    alpha: false,
    powerPreference: 'high-performance',
  });

  if (!gl) {
    root.classList.add('no-webgl', 'is-ready');
    return;
  }

  // ---------------------------------------------------------------- GL kurulum
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error('Shader derlenemedi:\n' + gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function program(fragmentSource) {
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Program bağlanamadı:\n' + gl.getProgramInfoLog(prog));
    }
    const uniforms = {};
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(prog, i);
      const name = info.name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(prog, info.name);
    }
    return { prog, u: uniforms };
  }

  let sceneProg;
  let asciiProg;
  try {
    sceneProg = program(SCENE_FS);
    asciiProg = program(ASCII_FS);
  } catch (err) {
    console.error(err);
    root.classList.add('no-webgl', 'is-ready');
    return;
  }

  // --------------------------------------------------------------- Durum
  const state = {
    dpr: 1,
    cellPx: [12, 23],
    grid: [100, 50],
    sceneTex: null,
    sceneFbo: null,
    atlasTex: null,
    mouse: [0, 0],
    mouseTarget: [0, 0],
    clockStart: 0,
    offset: 0,
  };
  const joints = new Float32Array(JOINT_COUNT * 3);

  function makeTexture(filter, wrap) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  // ------------------------------------------------------------ Karakter atlası
  /**
   * Yazı tipinin gerçek mürekkep yoğunluğuna göre karakterleri sıralar.
   * Neden ölçüyoruz? Hazır bir "ramp" (" .:-=+*#%@") yazı tipine göre yanlış
   * parlaklık verir; ölçmek her sistemde dengeli bir ton geçişi sağlar.
   */
  function buildAtlas() {
    const [cw, ch] = state.cellPx;
    const fontSize = Math.round(cw / 0.6);

    const probe = document.createElement('canvas');
    probe.width = cw;
    probe.height = ch;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.font = `700 ${fontSize}px ${FONT}`;
    pctx.textAlign = 'center';
    pctx.textBaseline = 'middle';

    const candidates = [];
    for (let code = 33; code <= 126; code++) {
      const glyph = String.fromCharCode(code);
      pctx.clearRect(0, 0, cw, ch);
      pctx.fillStyle = '#fff';
      pctx.fillText(glyph, cw / 2, ch / 2 + 1);
      const data = pctx.getImageData(0, 0, cw, ch).data;
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) ink += data[i];
      candidates.push({ glyph, ink });
    }
    candidates.sort((a, b) => a.ink - b.ink);

    // Seviye 0 = boşluk; kalan 8 seviye aday listesine eşit bölünür.
    const usable = ATLAS_LEVELS - 1;
    const perLevel = candidates.length / usable;
    const levels = [[' ']];
    for (let level = 0; level < usable; level++) {
      const slice = candidates.slice(Math.floor(level * perLevel), Math.floor((level + 1) * perLevel));
      const picks = [];
      for (let v = 0; v < ATLAS_VARIANTS; v++) {
        picks.push(slice[Math.floor((v / ATLAS_VARIANTS) * slice.length)].glyph);
      }
      levels.push(picks);
    }

    const atlas = document.createElement('canvas');
    atlas.width = cw * ATLAS_LEVELS;
    atlas.height = ch * ATLAS_VARIANTS;
    const actx = atlas.getContext('2d');
    actx.font = pctx.font;
    actx.textAlign = 'center';
    actx.textBaseline = 'middle';
    actx.fillStyle = '#fff';
    levels.forEach((picks, level) => {
      for (let v = 0; v < ATLAS_VARIANTS; v++) {
        const glyph = picks[v % picks.length];
        if (glyph === ' ') continue;
        actx.fillText(glyph, level * cw + cw / 2, v * ch + ch / 2 + 1);
      }
    });

    if (state.atlasTex) gl.deleteTexture(state.atlasTex);
    state.atlasTex = makeTexture(gl.NEAREST, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
  }

  // ------------------------------------------------------------ Boyutlandırma
  function resize() {
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = window.innerWidth;
    const cssH = window.innerHeight;
    canvas.width = Math.round(cssW * state.dpr);
    canvas.height = Math.round(cssH * state.dpr);

    // Hücre boyutu ekran yüksekliğine göre ölçeklenir (yaklaşık 110 satır).
    const fontCss = Math.min(16, Math.max(8, cssH / 100));
    const cw = Math.max(4, Math.round(fontCss * 0.6 * state.dpr));
    const ch = Math.max(8, Math.round(fontCss * 1.04 * state.dpr));
    state.cellPx = [cw, ch];
    state.grid = [Math.ceil(canvas.width / cw), Math.ceil(canvas.height / ch)];

    if (state.sceneTex) gl.deleteTexture(state.sceneTex);
    if (state.sceneFbo) gl.deleteFramebuffer(state.sceneFbo);
    state.sceneTex = makeTexture(gl.LINEAR, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, state.grid[0], state.grid[1], 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    state.sceneFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, state.sceneTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    buildAtlas();
    if (frozen) draw(currentTime());
  }

  // ------------------------------------------------------------------- Çizim
  function draw(time) {
    const s = stateAt(time);
    computePose(joints, s.z, s.phase, s.walk, time);

    // Kamera: yoldan ~4 m yüksekte, hafif sallanır; fare gerçek 3B paralaks verir
    // (ağaç duvarları ve yol farklı hızlarda kayar). Yavaşça figürü takip eder.
    const cam = [
      0.12 * Math.sin(time * 0.35) + state.mouse[0] * 1.1,
      4.2 + 0.06 * Math.sin(time * 0.27) - state.mouse[1] * 0.7,
      s.camZ,
    ];

    gl.bindVertexArray(null);

    // 1) Sahne -> küçük doku
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.sceneFbo);
    gl.viewport(0, 0, state.grid[0], state.grid[1]);
    gl.useProgram(sceneProg.prog);
    const u = sceneProg.u;
    gl.uniform2f(u.u_grid, state.grid[0], state.grid[1]);
    gl.uniform1f(u.u_cellAspect, state.cellPx[0] / state.cellPx[1]);
    gl.uniform1f(u.u_time, time);
    gl.uniform3f(u.u_cam, cam[0], cam[1], cam[2]);
    gl.uniform1f(u.u_fade, s.fade);
    gl.uniform3fv(u.u_j, joints);
    gl.uniform1f(u.u_runnerAlpha, s.alpha);
    gl.uniform1f(u.u_runnerZ, s.z);

    // Dünya durumu: mevsimler, günün saati, kar, kardan adam (js/world.js).
    const w = World.at(time, Runner.cameraZ);
    gl.uniform3fv(u.u_amber, w.amber);
    gl.uniform3fv(u.u_haze, w.haze);
    gl.uniform4fv(u.u_season, w.season);
    gl.uniform1f(u.u_night, w.night);
    gl.uniform1f(u.u_day, w.day);
    gl.uniform1f(u.u_twilight, w.twilight);
    gl.uniform1f(u.u_cover, w.cover);
    gl.uniform1f(u.u_snowFall, w.snowFall);
    gl.uniform1f(u.u_sunRel, w.sunRel);
    gl.uniform1f(u.u_moonRel, w.moonRel);
    gl.uniform1f(u.u_cycleT, w.cycleT);
    gl.uniform2f(u.u_snowman, w.snowmanZ, w.snowmanScale);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2) ASCII -> ekran
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(asciiProg.prog);
    const a = asciiProg.u;
    gl.uniform2f(a.u_grid, state.grid[0], state.grid[1]);
    gl.uniform2f(a.u_cellPx, state.cellPx[0], state.cellPx[1]);
    gl.uniform2f(a.u_atlasGrid, ATLAS_LEVELS, ATLAS_VARIANTS);
    gl.uniform1f(a.u_time, time);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, state.sceneTex);
    gl.uniform1i(a.u_scene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, state.atlasTex);
    gl.uniform1i(a.u_atlas, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    updateUi(time);
  }

  // ------------------------------------------------------------------ Arayüz
  let uiShown = false;
  function updateUi(time) {
    const show = time >= TIMELINE.uiAt;
    if (show !== uiShown) {
      uiShown = show;
      root.classList.toggle('is-revealed', show);
    }
    const done = time >= TIMELINE.endAt;
    root.classList.toggle('is-finished', done);
  }

  // ------------------------------------------------------------- Zaman / döngü
  function currentTime() {
    if (fixedTime !== null) return fixedTime;
    if (reducedMotion) return World.STORY_FRAME;
    return (performance.now() - state.clockStart) / 1000 + state.offset;
  }

  function frame() {
    // Fareyi yumuşat: ani sıçramalar kamerayı sarsmasın.
    state.mouse[0] += (state.mouseTarget[0] - state.mouse[0]) * 0.05;
    state.mouse[1] += (state.mouseTarget[1] - state.mouse[1]) * 0.05;
    draw(currentTime());
    requestAnimationFrame(frame);
  }

  function replay() {
    state.clockStart = performance.now();
    state.offset = 0;
    uiShown = false;
    root.classList.remove('is-revealed', 'is-finished');
  }

  function skip() {
    // Bitiş durumuna atla (animasyon bitmiş gibi göster).
    state.offset = TIMELINE.endAt - (performance.now() - state.clockStart) / 1000;
  }

  // Sekme gizliyken saat durur: geri dönünce sahne kaldığı yerden devam eder.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = performance.now();
    } else if (hiddenAt) {
      state.clockStart += performance.now() - hiddenAt;
      hiddenAt = 0;
    }
  });

  window.addEventListener('pointermove', (e) => {
    state.mouseTarget[0] = (e.clientX / window.innerWidth) * 2 - 1;
    state.mouseTarget[1] = (e.clientY / window.innerHeight) * 2 - 1;
  }, { passive: true });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resize, 120);
  });

  document.getElementById('replay')?.addEventListener('click', replay);
  document.getElementById('skip')?.addEventListener('click', skip);
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // Panel açıksa Esc önce onu kapatır.
    if (location.hash.length > 1) location.hash = '';
    else skip();
  });

  // ----------------------------------------------------------------- Başlat
  resize();
  state.clockStart = performance.now();
  root.classList.add('is-ready');
  if (frozen) {
    draw(currentTime());
  } else {
    requestAnimationFrame(frame);
  }
})();
