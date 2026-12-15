// Espace Lighting du Builder : la bibliothèque d'HDRI à gauche, les réglages du rendu à droite (qualité, aspect clay /
// texture / filaire, HDRI, fond uni / dégradé / HDRI, sol / cyclo, LookDev balls, image). Les réglages valent pour tous
// les espaces du Builder et sont gardés sur ce poste (plasmaork.lighting) ; les HDRI chargés par l'utilisateur aussi
// (plasmaork.hdris : chemin du fichier, lu directement par le moteur natif).
import * as THREE from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { LIGHT_DEFAULTS, TONEMAPPERS } from './viewport.js';

const KEY = 'plasmaork.lighting';
const USER_KEY = 'plasmaork.hdris';
const THUMB_KEY = 'plasmaork.hdriThumbs';
const SKY = { id: 'sky', name: 'Ciel procédural', kind: 'sky' };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage plein : ignoré */ } };

export function loadLighting() {
  const s = { ...LIGHT_DEFAULTS, ...read(KEY, {}) };
  // reprise des réglages de l'ancien panneau Rendu
  const old = read('plasmaork.render', null);
  if (old && !localStorage.getItem(KEY)) for (const k of ['ev', 'tonemapper', 'vignette', 'envIntensity', 'envRotation']) if (k in old) s[k] = old[k];
  if (!['rt', 'hq', 'pt'].includes(s.quality)) s.quality = 'rt';
  return s;
}

// Vignette d'un HDRI : l'image réduite, exposée et passée en sRGB (gardée sur ce poste).
async function hdriThumb(src, name) {
  const loader = /\.exr$/i.test(name) ? new EXRLoader() : /\.hdr$/i.test(name) ? new HDRLoader() : null;
  let w, h, px, float = !!loader;
  const flip = loader instanceof EXRLoader;   // EXRLoader range les lignes du bas vers le haut
  if (loader) {
    const t = await loader.loadAsync(src);
    ({ width: w, height: h } = t.image);
    px = t.image.data;
    t.dispose();
  } else {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
    const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    w = img.width; h = img.height;
    px = g.getImageData(0, 0, w, h).data;
  }
  const TW = 192, TH = 96, out = new ImageData(TW, TH);
  const half = px instanceof Uint16Array ? THREE.DataUtils.fromHalfFloat : null;
  const at = i => (half ? half(px[i]) : px[i]) / (float ? 1 : 255);
  // exposition automatique : luminance moyenne ramenée à 0.18
  let mean = 0, n = 0;
  for (let y = 0; y < h; y += Math.max(1, h >> 6)) for (let x = 0; x < w; x += Math.max(1, w >> 7)) {
    const i = (y * w + x) * 4;
    mean += 0.2126 * at(i) + 0.7152 * at(i + 1) + 0.0722 * at(i + 2); n++;
  }
  const k = float ? 0.18 / Math.max(1e-4, mean / n) : 1;
  for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
    const sx = Math.floor((x + 0.5) / TW * w), sy0 = Math.floor((y + 0.5) / TH * h), sy = flip ? h - 1 - sy0 : sy0, i = (sy * w + sx) * 4, o = (y * TW + x) * 4;
    for (let c = 0; c < 3; c++) {
      let v = at(i + c) * k;
      if (float) { v = v / (1 + v); v = v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; }
      out.data[o + c] = Math.max(0, Math.min(255, Math.round(v * 255)));
    }
    out.data[o + 3] = 255;
  }
  const c = new OffscreenCanvas(TW, TH);
  c.getContext('2d').putImageData(out, 0, 0);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  return await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
}

// ctx : { vp, toast, root (panneau de droite), lib (liste d'HDRI), shade() / setShade(s) : clay | texture | filaire,
//         active() : l'espace Lighting est ouvert, changed() : réglages modifiés (info du viewport) }
export function createLighting(ctx) {
  const { vp, toast } = ctx;
  const api = window.plasmaDesktop?.native;
  const native = !!api;
  let settings = loadLighting();
  let bundled = [];
  let user = read(USER_KEY, []).filter(e => e && e.id && e.path);
  const thumbs = read(THUMB_KEY, {});
  const fileEntries = new Map();       // rendu simple : HDRI chargés pendant cette session (File)
  let hdriStatus = '';
  let thumbBusy = false;

  const all = () => [SKY, ...bundled, ...user, ...fileEntries.values()];
  const entry = id => all().find(e => e.id === id) || null;
  const save = () => write(KEY, settings);

  function apply(patch, { quiet = false } = {}) {
    settings = { ...settings, ...patch };
    vp.setRender(patch);
    save();
    if (!quiet) render();
    ctx.changed?.();
  }

  function chooseHdri(e, autoRotate = true) {
    settings.hdri = e ? e.id : 'sky';
    save();
    hdriStatus = e && e.id !== 'sky' ? tr('Chargement…', 'Loading…') : '';
    vp.setHdri(e || SKY, { autoRotate });
    renderLib();
    render();
  }

  vp.onHdri = ev => {
    hdriStatus = ev.ok ? '' : tr(`HDRI illisible : ${ev.error || ''}`, `Unreadable HDRI: ${ev.error || ''}`);
    if (!ev.ok) toast?.(hdriStatus);
    settings.envRotation = vp.settings.envRotation;
    save();
    render();
  };

  // ---------------------------------------------------------------- bibliothèque d'HDRI
  function card(e) {
    const on = e.id === (settings.hdri || 'sky');
    const th = e.kind === 'sky' ? '' : thumbs[e.id];
    const img = th ? `<img alt="" src="${th}">` : `<span class="lh-ph${e.kind === 'sky' ? ' sky' : ''}"></span>`;
    const del = e.kind === 'user' ? `<span class="lh-del" role="button" tabindex="0" data-hdel="${esc(e.id)}" title="${tr('Retirer de la liste', 'Remove from the list')}">×</span>` : '';
    return `<button type="button" class="lh-card" data-hdri="${esc(e.id)}" aria-pressed="${on}" title="${esc(e.path || e.name)}">${img}<span class="lh-name" data-noi18n>${esc(e.kind === 'sky' ? tr('Ciel procédural', 'Procedural sky') : e.name)}</span>${del}</button>`;
  }
  function renderLib() {
    const L = ctx.lib;
    if (!L) return;
    const groups = [
      [tr('Intégrés', 'Built-in'), [SKY, ...bundled]],
      [tr('Mes HDRI', 'My HDRIs'), [...user, ...fileEntries.values()]],
    ];
    L.innerHTML = groups.filter(([, list]) => list.length).map(([t, list]) => `<h3>${t}</h3><div class="lh-grid">${list.map(card).join('')}</div>`).join('')
      + (bundled.length || native ? '' : `<p class="muted small">${tr('Les HDRI fournis avec l\'app sont dans l\'app Windows.', 'The HDRIs shipped with the app are in the Windows app.')}</p>`);
    queueThumbs();
  }
  // vignettes manquantes : une à la fois, seulement quand l'espace Lighting est ouvert
  function queueThumbs() {
    if (thumbBusy || !ctx.active?.()) return;
    const e = bundled.find(b => !thumbs[b.id] && !b.noThumb);
    if (!e) return;
    thumbBusy = true;
    setTimeout(async () => {
      try {
        if (e.size > 80e6) throw new Error('trop lourd');
        thumbs[e.id] = await hdriThumb(e.url, e.file);
        write(THUMB_KEY, thumbs);
      } catch { e.noThumb = true; }
      thumbBusy = false;
      renderLib();
    }, 120);
  }

  ctx.lib?.addEventListener('click', e => {
    const d = e.target.closest('[data-hdel]');
    if (d) {
      e.stopPropagation();
      const id = d.dataset.hdel;
      user = user.filter(u => u.id !== id);
      write(USER_KEY, user.map(({ id, name, path }) => ({ id, name, path })));
      delete thumbs[id]; write(THUMB_KEY, thumbs);
      if (settings.hdri === id) chooseHdri(bundled[0] || SKY);
      else renderLib();
      return;
    }
    const b = e.target.closest('[data-hdri]');
    if (b) chooseHdri(entry(b.dataset.hdri));
  });

  async function addFile(f) {
    if (!f) return;
    if (!/\.(hdr|exr|jpe?g|png)$/i.test(f.name)) { toast?.(tr('Choisis un fichier .hdr, .exr, .jpg ou .png', 'Pick a .hdr, .exr, .jpg or .png file')); return; }
    const name = f.name.replace(/\.[^.]+$/, '');
    let e;
    const path = native ? api.pathFor(f) : '';
    if (path) {
      e = { id: 'file:' + path, name, path, kind: 'user' };
      user = [e, ...user.filter(u => u.id !== e.id)];
      write(USER_KEY, user.map(({ id, name, path }) => ({ id, name, path })));
    } else {
      e = { id: 'file:' + f.name + ':' + f.size, name, file: f, kind: 'session' };
      fileEntries.set(e.id, e);
    }
    chooseHdri(e);
    const u = URL.createObjectURL(f);
    try { thumbs[e.id] = await hdriThumb(u, f.name); if (path) write(THUMB_KEY, thumbs); } catch { /* sans vignette */ }
    finally { URL.revokeObjectURL(u); }
    renderLib();
  }

  // ---------------------------------------------------------------- réglages
  const R = ctx.root;
  const FMT = {
    ev: v => (v > 0 ? '+' : '') + (+v).toFixed(1) + ' EV', vignette: v => (+v).toFixed(2), envIntensity: v => (+v).toFixed(2),
    envRotation: v => Math.round(v * 180 / Math.PI) + '°', bounces: v => v, groundRoughness: v => (+v).toFixed(2),
    ballsScale: v => Math.round(v * 100) + ' %', aoRadius: v => (+v).toFixed(2),
  };
  function render() {
    if (!R) return;
    const s = settings;
    R.querySelectorAll('[data-l]').forEach(el => {
      const k = el.dataset.l;
      if (el.type === 'checkbox') el.checked = !!s[k];
      else if (document.activeElement !== el || el.type !== 'range') el.value = String(s[k]);
    });
    R.querySelectorAll('[data-lo]').forEach(o => { o.textContent = (FMT[o.dataset.lo] || (v => v))(s[o.dataset.lo]); });
    R.querySelectorAll('[data-lseg]').forEach(b => {
      const k = b.dataset.lseg, v = b.dataset.v;
      const cur = k === 'shade' ? ctx.shade?.() : String(s[k]);
      b.setAttribute('aria-pressed', String(cur === v));
    });
    const pt = R.querySelector('[data-lseg="quality"][data-v="pt"]');
    if (pt) { pt.disabled = !vp.canPathTrace; pt.title = vp.canPathTrace ? '' : tr('Path tracing : rendu natif de l\'app Windows', 'Path tracing: Windows app native rendering'); }
    R.querySelectorAll('[data-lshow]').forEach(el => {
      const [k, v] = el.dataset.lshow.split('=');
      const cur = k === 'shade' ? ctx.shade?.() : String(s[k]);
      el.hidden = !v.split('|').includes(cur);
    });
    const st = R.querySelector('#lightHdriName');
    if (st) {
      const e = entry(s.hdri || 'sky');
      st.textContent = (e ? (e.kind === 'sky' ? tr('Ciel procédural', 'Procedural sky') : e.name) : '—') + (hdriStatus ? ' · ' + hdriStatus : '');
    }
    const nat = R.querySelector('#lightEngine');
    if (nat) nat.textContent = engineText();
  }
  function engineText() {
    if (vp.backend === 'native') return tr(`Rendu natif DirectX 12${vp.nativeMsg ? ' · ' + vp.nativeMsg : ''}`, `Native DirectX 12 rendering${vp.nativeMsg ? ' · ' + vp.nativeMsg : ''}`);
    if (vp.nativeState === 'starting') return tr('Démarrage du rendu natif…', 'Starting native rendering…');
    if (vp.nativeState === 'error') return tr(`Rendu simple (three.js) · ${vp.nativeMsg || 'rendu natif indisponible'}`, `Simple rendering (three.js) · ${vp.nativeMsg || 'native rendering unavailable'}`);
    return tr('Rendu simple (three.js)', 'Simple rendering (three.js)');
  }

  R?.addEventListener('input', e => {
    const el = e.target, k = el.dataset.l;
    if (!k) return;
    const v = el.type === 'checkbox' ? el.checked : el.type === 'range' || el.type === 'number' || /^(tonemapper|samples|bounces)$/.test(k) ? +el.value : el.value;
    apply({ [k]: v }, { quiet: el.type === 'range' });
    if (el.type === 'range') R.querySelectorAll(`[data-lo="${k}"]`).forEach(o => { o.textContent = (FMT[k] || (x => x))(v); });
  });
  R?.addEventListener('click', e => {
    const b = e.target.closest('[data-lseg]');
    if (b && !b.disabled) {
      const k = b.dataset.lseg, v = b.dataset.v;
      if (k === 'shade') { ctx.setShade?.(v); render(); return; }
      apply({ [k]: v });
      return;
    }
    if (e.target.closest('#lightReset')) {
      const keep = { hdri: settings.hdri, quality: settings.quality };
      apply({ ...LIGHT_DEFAULTS, ...keep });
      toast?.(tr('Réglages de lumière remis par défaut', 'Lighting settings reset'));
    }
  });
  const fileIn = document.getElementById('lightHdriInput');
  document.getElementById('lightHdriBtn')?.addEventListener('click', () => fileIn?.click());
  fileIn?.addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; addFile(f); });
  // glisser un HDRI sur la liste
  ctx.lib?.addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  ctx.lib?.addEventListener('drop', e => { e.preventDefault(); addFile(e.dataTransfer.files[0]); });

  // ---------------------------------------------------------------- démarrage
  vp.setRender(settings);
  const first = () => entry(settings.hdri) || bundled[0] || SKY;
  (async () => {
    if (native && api.hdris) {
      try { bundled = (await api.hdris()).map(h => ({ ...h, id: 'app:' + h.file, kind: 'app' })); } catch { bundled = []; }
    }
    const e = first();
    settings.hdri = e.id;
    vp.setHdri(e, { autoRotate: false });
    renderLib();
    render();
  })();

  return {
    get settings() { return settings; },
    render, renderLib,
    refresh: () => { render(); queueThumbs(); },
    engineText,
    tonemapperName: () => TONEMAPPERS[+settings.tonemapper]?.name || '',
    apply,
  };
}
