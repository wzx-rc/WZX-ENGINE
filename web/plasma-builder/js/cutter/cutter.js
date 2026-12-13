// Espaces CUTTER et EXPORT du Builder (même page, modes « cut » et « export », comme Pose).
// - Conversion : la figurine du Builder (pose, morphologie, briques) est figée en meshes solides ; le lien dynamique
//   est coupé pour cette préparation (le projet du Builder ne change pas). Vérification puis nettoyage des meshes.
// - Coupe : un plan limité à un disque, posé sur une articulation (schéma) ou librement (clic sur la figurine, le
//   plan se met perpendiculaire au membre), réglé au gizmo (W / E). Option tenon d'assemblage (rond ou clé).
//   La partie coupée devient une pièce qui s'écarte et flotte à côté de la figurine.
// - Pièces (Dash en bas) : survol = d'où vient la pièce et comment elle se branche (fantôme à sa place, contour de
//   coupe, aller-retour animé). Clic droit sur un élément : en faire une pièce seule (copie), le retirer, etc.
// - La préparation est rejouée au rechargement (liste d'opérations gardée sur ce poste) tant que la figurine du
//   Builder n'a pas changé.
import * as THREE from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { weld, analyze, clean, cutPiece, sliceContours, autoRadius, shells, PointGrid, chunkDist, volume, mergeChunks, chunkBox, TAG, planeBasis, capPole, pinRadius } from './geom.js';
import { createExportMode } from './export.js';
import { ORK_MAP } from './orkmap.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tr = (fr, en) => (window.tr ? window.tr(fr, en) : fr);
const nf = v => Math.round(v).toLocaleString(window.plasmaLang === 'fr' ? 'fr-FR' : 'en-US');
const ICON = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const STORE = 'plasmaork.cutter.v1', PIN_KEY = 'plasmaork.cutter.pin';
const cssAccent = () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#f0435a';
const tick = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
const V = (a) => new THREE.Vector3().fromArray(a);

// Coupes rapides : articulation (os de rigdef), position entre deux os, sens = vers la pièce extraite.
// Place du point sur le schéma : ORK_MAP.joints (l'ork vu de face : sa gauche est à droite de l'écran).
const JOINTS = [
  { id: 'head', label: 'Tête', en: 'Head', a: 'neck_01', b: 'head', t: 0.45 },
  { id: 'waist', label: 'Taille', en: 'Waist', a: 'spine_01', b: 'spine_03', t: 0.35, dir: ['spine_01', 'spine_03'] },
  ...['l', 'r'].flatMap(s => {
    const S = s === 'l' ? 'gauche' : 'droite', E = s === 'l' ? 'Left ' : 'Right ';
    return [
      { id: 'shoulder_' + s, label: 'Épaule ' + S, en: E + 'shoulder', a: 'upperarm_' + s, b: 'lowerarm_' + s, t: 0.14 },
      { id: 'elbow_' + s, label: 'Coude ' + S, en: E + 'elbow', a: 'lowerarm_' + s, b: 'hand_' + s, t: 0 },
      { id: 'wrist_' + s, label: 'Poignet ' + S, en: E + 'wrist', a: 'lowerarm_' + s, b: 'hand_' + s, t: 0.9 },
      { id: 'hip_' + s, label: 'Hanche ' + S, en: E + 'hip', a: 'thigh_' + s, b: 'calf_' + s, t: 0.1 },
      { id: 'knee_' + s, label: 'Genou ' + S, en: E + 'knee', a: 'calf_' + s, b: 'foot_' + s, t: 0 },
      { id: 'ankle_' + s, label: 'Cheville ' + S, en: E + 'ankle', a: 'calf_' + s, b: 'foot_' + s, t: 0.88 },
    ];
  }),
];
// Os pour le plan libre (segments parent → enfant).
const SEGS = [['pelvis', 'spine_01'], ['spine_01', 'spine_02'], ['spine_02', 'spine_03'], ['spine_03', 'neck_01'], ['neck_01', 'head'],
  ...['l', 'r'].flatMap(s => [['clavicle_' + s, 'upperarm_' + s], ['upperarm_' + s, 'lowerarm_' + s], ['lowerarm_' + s, 'hand_' + s],
    ['thigh_' + s, 'calf_' + s], ['calf_' + s, 'foot_' + s], ['foot_' + s, 'ball_' + s], ['pelvis', 'thigh_' + s]])];

// ctx : { vp, thumbs, toast, mmPerUnit(), sources(), joints(), signature(), projectName(), setMode(m),
//         figure (Object3D du Builder, caché dans ces modes) }
export function createPrintModes(ctx) {
  const { vp } = ctx;
  const S = {
    mode: null, session: null, busy: false, sel: null, hover: null, tool: 'select',
    plane: null, pin: { on: true, shape: 'round', d: 1.6, len: 2, clear: 0.15, male: 'cut' },
  };
  try { Object.assign(S.pin, JSON.parse(localStorage.getItem(PIN_KEY) || '{}')); } catch { /* défaut */ }
  const keepPin = () => { try { localStorage.setItem(PIN_KEY, JSON.stringify(S.pin)); } catch { /* ignoré */ } };

  // ------------------------------------------------------------------ scène
  const root = new THREE.Group();
  root.name = 'cutter';
  const objs = new Map();        // piece id -> Group
  const geoCache = new WeakMap(); // chunk -> { surf, cap }
  const accent = new THREE.Color(cssAccent());
  const capMat = new THREE.MeshStandardMaterial({ color: 0xb53a48, roughness: 0.5, metalness: 0.05 });
  const ghostMat = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.16, depthWrite: false });
  const plugMat = new THREE.MeshStandardMaterial({ color: accent, transparent: true, opacity: 0.55, roughness: 0.4, emissive: accent, emissiveIntensity: 0.25, depthWrite: false });
  const lineMat = new THREE.LineBasicMaterial({ color: accent, depthTest: false, transparent: true });
  const dashMat = new THREE.LineDashedMaterial({ color: accent, dashSize: 0.25, gapSize: 0.18, depthTest: false, transparent: true, opacity: 0.85 });
  addEventListener('plasma-faction', () => {
    accent.set(cssAccent());
    for (const m of [ghostMat, plugMat, lineMat, dashMat]) m.color.copy(accent);
    plugMat.emissive.copy(accent);
    if (S.plane) S.plane.disc.material.color.copy(accent);
  });
  const tagOf = c => c.mat || 'skin';

  function displayGeoms(c) {
    let g = geoCache.get(c);
    if (g) return g;
    const surf = [], cap = [];
    for (let t = 0; t < c.tag.length; t++) (c.tag[t] === TAG.SURF ? surf : cap).push(c.idx[t * 3], c.idx[t * 3 + 1], c.idx[t * 3 + 2]);
    g = {};
    if (surf.length) {
      const s = new THREE.BufferGeometry();
      s.setAttribute('position', new THREE.BufferAttribute(c.pos, 3));
      s.setIndex(new THREE.BufferAttribute(Uint32Array.from(surf), 1));
      s.computeVertexNormals();
      s.boundsTree = new MeshBVH(s);
      g.surf = s;
    }
    if (cap.length) {
      const p = new Float32Array(cap.length * 3);
      for (let i = 0; i < cap.length; i++) { p[i * 3] = c.pos[cap[i] * 3]; p[i * 3 + 1] = c.pos[cap[i] * 3 + 1]; p[i * 3 + 2] = c.pos[cap[i] * 3 + 2]; }
      const s = new THREE.BufferGeometry();
      s.setAttribute('position', new THREE.BufferAttribute(p, 3));
      s.computeVertexNormals();
      s.boundsTree = new MeshBVH(s);
      g.cap = s;
    }
    geoCache.set(c, g);
    return g;
  }
  function makeGroup(piece, matOverride = null) {
    const g = new THREE.Group();
    g.userData.piece = piece.id;
    piece.chunks.forEach((c, i) => {
      const d = displayGeoms(c);
      for (const [k, geo] of [['surf', d.surf], ['cap', d.cap]]) {
        if (!geo) continue;
        const m = new THREE.Mesh(geo, matOverride || (k === 'cap' ? capMat : vp.material(tagOf(c))));
        m.raycast = acceleratedRaycast;
        m.castShadow = m.receiveShadow = !matOverride;
        m.userData = { piece: piece.id, chunk: i, kind: k, ...(matOverride ? { helper: true, noExport: true } : {}) };
        g.add(m);
      }
    });
    return g;
  }
  const pieces = () => S.session?.pieces || [];
  const byId = id => pieces().find(p => p.id === id);
  const floatOf = p => (p.float ? V(p.float) : new THREE.Vector3());

  function syncScene() {
    const ids = new Set(pieces().map(p => p.id));
    for (const [id, g] of objs) {
      if (!ids.has(id) || g.userData.ref !== byId(id)) { g.removeFromParent(); objs.delete(id); }
    }
    for (const p of pieces()) {
      if (objs.has(p.id)) continue;
      const g = makeGroup(p);
      g.userData.ref = p;
      g.userData.phase = Math.random() * Math.PI * 2;
      objs.set(p.id, g);
      root.add(g);
    }
    if (S.mode === 'export') exp.layout();
    else for (const p of pieces()) placeGroup(p, 1);
    outlines();
  }
  // position d'une pièce : home (0) + son décalage de flottaison ; anim = 0..1 pendant l'extraction
  function placeGroup(p, k) {
    const g = objs.get(p.id);
    if (!g) return;
    g.quaternion.identity();
    g.position.copy(floatOf(p)).multiplyScalar(k);
  }

  // ------------------------------------------------------------------ session
  const save = () => {
    const s = S.session;
    if (!s) return;
    try { localStorage.setItem(STORE, JSON.stringify({ sig: s.sig, clean: s.cleaned, ops: s.ops, at: s.at })); } catch { /* quota : la préparation reste en mémoire */ }
  };
  const saved = () => { try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { return null; } };

  // Fenêtre de conversion / progression.
  function modal(html, buttons = []) {
    const m = $('cutModal');
    m.hidden = false;
    m.querySelector('.cm-body').innerHTML = html;
    const foot = m.querySelector('.cm-foot');
    foot.innerHTML = buttons.map((b, i) => `<button type="button" class="${b.primary ? 'primary' : ''}" data-cm="${i}">${esc(b.label)}</button>`).join('');
    foot.hidden = !buttons.length;
    return new Promise(res => { foot.onclick = e => { const b = e.target.closest('[data-cm]'); if (b) res(buttons[+b.dataset.cm].value); }; });
  }
  const closeModal = () => { $('cutModal').hidden = true; };
  const STEPS = ['Figer la pose et les briques', 'Souder les meshes', 'Vérifier', 'Nettoyer', 'Préparer les pièces'];
  function progress(step, extra = '') {
    const m = $('cutModal');
    m.hidden = false;
    m.querySelector('.cm-foot').hidden = true;
    m.querySelector('.cm-body').innerHTML = `<h2>${tr('Conversion pour l\'impression', 'Converting for print')}</h2>
      <ol class="cm-steps">${STEPS.map((s, i) => `<li class="${i < step ? 'done' : i === step ? 'run' : ''}">${esc(tr(s, ['Freeze pose and bricks', 'Weld meshes', 'Check', 'Clean', 'Prepare the pieces'][i]))}</li>`).join('')}</ol>
      <p class="muted">${esc(extra)}</p>`;
  }

  async function convert({ cleanIt = true, replay = null } = {}) {
    S.busy = true;
    try {
      progress(0); await tick();
      const srcs = ctx.sources();
      progress(1); await tick();
      const raw = srcs.map(s => {
        const pos = [], idx = [];
        for (const m of s.meshes) {
          m.updateMatrixWorld?.();
          const g = m.geometry, P = g.attributes.position, mw = m.matrixWorld, flip = mw.determinant() < 0, base = pos.length / 3, v = new THREE.Vector3();
          for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i).applyMatrix4(mw); pos.push(v.x, v.y, v.z); }
          const I = g.index ? g.index.array : Array.from({ length: P.count }, (_, i) => i);
          for (let t = 0; t < I.length; t += 3) { if (flip) idx.push(base + I[t], base + I[t + 2], base + I[t + 1]); else idx.push(base + I[t], base + I[t + 1], base + I[t + 2]); }
        }
        return { s, c: weld(new Float32Array(pos), Uint32Array.from(idx)) };
      }).filter(x => x.c.idx.length);
      progress(2); await tick();
      const report = raw.map(({ s, c }) => ({ src: s.src, label: s.label, before: analyze(c) }));
      progress(3); await tick();
      const chunks = raw.map(({ s, c }, i) => {
        let out = c;
        if (cleanIt) { const r = clean(c); out = r.chunk; report[i].stats = r.stats; report[i].after = analyze(out); }
        return { ...out, src: s.src, label: s.label, mat: s.mat };
      });
      progress(4, tr('Calcul des volumes de sélection…', 'Building selection volumes…')); await tick();
      const box = new THREE.Box3();
      for (const c of chunks) box.union(chunkBox(c));
      const size = box.getSize(new THREE.Vector3());
      S.session = {
        sig: ctx.signature(), at: Date.now(), cleaned: cleanIt, report, ops: [], hist: [], fut: [], next: 2,
        upm: 1 / ctx.mmPerUnit(), joints: ctx.joints(), bones: ctx.bones?.() || {}, box, height: size.y,
        base: [{ id: 'p1', name: tr('Figurine', 'Figure'), origin: 'figure', chunks }],
      };
      S.session.pieces = S.session.base.map(p => ({ ...p, chunks: p.chunks.slice() }));
      S.sel = null; S.hover = null;
      for (const c of chunks) displayGeoms(c);
      let failed = 0;
      if (replay?.length) {
        let k = 0;
        for (const op of replay) {
          progress(4, tr(`Rejoue la préparation : ${++k} / ${replay.length}`, `Replaying the preparation: ${k} / ${replay.length}`)); await tick();
          let r;
          try { r = apply(op, true, true); } catch (err) { console.error(err); r = { ok: false, msg: err.message }; }
          if (!r.ok) { failed++; console.warn('cutter: op non rejouée', op, r.msg); }
        }
        S.session.hist = []; S.session.fut = [];
      }
      save();
      closeModal();
      syncScene();
      renderAll();
      if (replay?.length) ctx.toast(failed
        ? tr(`${replay.length - failed} / ${replay.length} opérations rejouées : ${failed} n'ont rien trouvé à couper avec la nouvelle figurine`, `${replay.length - failed} / ${replay.length} operations replayed: ${failed} found nothing to cut on the new figure`)
        : tr(`${replay.length} opération${replay.length > 1 ? 's' : ''} rejouée${replay.length > 1 ? 's' : ''} sur la nouvelle figurine`, `${replay.length} operation${replay.length > 1 ? 's' : ''} replayed on the new figure`));
      return true;
    } catch (err) {
      console.error(err);
      await modal(`<h2>${tr('Conversion impossible', 'Conversion failed')}</h2><p>${esc(err.message || String(err))}</p>`, [{ label: 'OK', value: 0 }]);
      closeModal();
      return false;
    } finally { S.busy = false; }
  }

  // Entrée dans Cutter / Export : préparation en mémoire à jour, ou à rejouer, ou nouvelle conversion.
  async function ensureSession() {
    const sig = ctx.signature();
    if (S.session && S.session.sig === sig) return true;
    const old = saved();
    if (S.session || (old && old.ops?.length)) {
      const n = S.session ? S.session.ops.length : old.ops.length;
      const same = !S.session && old.sig === sig;
      if (same) return convert({ cleanIt: old.clean !== false, replay: old.ops });
      const ops = S.session ? S.session.ops : old.ops;
      const choice = await modal(`<h2>${tr('La figurine a changé', 'The figure has changed')}</h2>
        <p>${tr(`Le Builder a été modifié depuis la préparation (${n} opération${n > 1 ? 's' : ''}). La nouvelle version doit être reconvertie.`, `The Builder changed since the preparation (${n} operation${n > 1 ? 's' : ''}). The new version must be converted again.`)}</p>`,
      [{ label: tr('Reconvertir et rejouer les coupes', 'Convert and replay the cuts'), value: 'replay', primary: true }, { label: tr('Repartir de zéro', 'Start over'), value: 'fresh' },
        ...(S.session ? [{ label: tr('Garder l\'ancienne préparation', 'Keep the old preparation'), value: 'keep' }] : []), { label: tr('Retour au Builder', 'Back to the Builder'), value: 'back' }]);
      if (choice === 'keep') { closeModal(); return true; }
      if (choice === 'back') { closeModal(); return false; }
      return convert({ cleanIt: true, replay: choice === 'replay' ? ops : null });
    }
    const ok = await modal(`<div class="cm-hero">${ICON('M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12')}</div>
      <h2>${tr('Préparer l\'impression', 'Prepare for print')}</h2>
      <p>${tr('La figurine va être <b>convertie</b> : pose, morphologie et briques deviennent de simples meshes figés. Le lien dynamique avec le Builder est coupé pour cette préparation (ton projet du Builder ne change pas).', 'The figure will be <b>converted</b>: pose, body type and bricks become plain frozen meshes. The live link with the Builder is cut for this preparation (your Builder project is not changed).')}</p>
      <ul class="cm-list"><li>${tr('Vérification des meshes (bords ouverts, faces en double, arêtes non-manifold)', 'Mesh check (open edges, double faces, non-manifold edges)')}</li><li>${tr('Nettoyage automatique', 'Automatic clean-up')}</li><li>${tr('Puis découpe en pièces et export STL', 'Then cut into pieces and export STL')}</li></ul>`,
    [{ label: tr('Convertir', 'Convert'), value: true, primary: true }, { label: tr('Retour au Builder', 'Back to the Builder'), value: false }]);
    if (!ok) { closeModal(); return false; }
    return convert({ cleanIt: true });
  }

  // ------------------------------------------------------------------ opérations (rejouables)
  function snapshot() {
    const s = S.session;
    s.hist.push({ pieces: s.pieces.slice(), ops: s.ops.slice(), next: s.next });
    if (s.hist.length > 40) s.hist.shift();
    s.fut = [];
  }
  function undo() {
    const s = S.session;
    if (!s?.hist.length) return;
    s.fut.push({ pieces: s.pieces, ops: s.ops, next: s.next });
    Object.assign(s, s.hist.pop());
    if (!byId(S.sel)) S.sel = null;
    save(); syncScene(); renderAll();
  }
  function redo() {
    const s = S.session;
    if (!s?.fut.length) return;
    s.hist.push({ pieces: s.pieces, ops: s.ops, next: s.next });
    Object.assign(s, s.fut.pop());
    save(); syncScene(); renderAll();
  }
  const newId = () => 'p' + (S.session.next++);
  const replace = (id, list) => { const s = S.session, i = s.pieces.findIndex(p => p.id === id); s.pieces.splice(i, 1, ...list); };
  const groupBySrc = list => {
    const m = new Map();
    for (const c of list) { if (!m.has(c.src)) m.set(c.src, []); m.get(c.src).push(c); }
    return [...m.values()].map(mergeChunks);
  };
  function pieceBox(p) { const b = new THREE.Box3(); for (const c of p.chunks) b.union(chunkBox(c)); return b; }

  // Place libre à côté de la figurine (loin de son centre, sans chevaucher les autres pièces).
  function floatFor(p, parent) {
    const s = S.session, fig = s.box, C = fig.getCenter(new THREE.Vector3()), figSize = fig.getSize(new THREE.Vector3());
    const box = pieceBox(p), c = box.getCenter(new THREE.Vector3()), pr = box.getSize(new THREE.Vector3()).length() / 2;
    const base = parent ? floatOf(parent) : new THREE.Vector3();
    const dir = c.clone().sub(C);
    if (dir.y < 0) dir.y *= 0.15;
    if (dir.lengthSq() < 1e-8) dir.set(1, 0, 0);
    dir.normalize();
    const figR = Math.max(figSize.x, figSize.z) / 2;
    const taken = pieces().filter(q => q.id !== p.id && q.float).map(q => { const b = pieceBox(q); return { c: b.getCenter(new THREE.Vector3()).add(floatOf(q)), r: b.getSize(new THREE.Vector3()).length() / 2 }; });
    let dist = figR * 0.35 + pr + s.height * 0.06, d = dir.clone(), off = null;
    for (let k = 0; k < 16; k++) {
      off = base.clone().addScaledVector(d, dist);
      off.y += s.height * 0.03;
      const at = c.clone().add(off);
      const hitFig = Math.abs(at.x - C.x) < figSize.x / 2 + pr * 0.6 && Math.abs(at.z - C.z) < figSize.z / 2 + pr * 0.6 && at.y < fig.max.y + pr && at.y > fig.min.y - pr;
      const hit = hitFig || taken.some(t => t.c.distanceTo(at) < t.r + pr + s.height * 0.02);
      if (!hit) break;
      dist += pr * 0.5 + s.height * 0.03;
      d.applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.42);
    }
    return off.toArray();
  }

  // Pièce coupée : elle s'écarte un peu, dans l'axe de la coupe (le sens de la flèche du plan).
  function floatAlong(p, parent, n) {
    const s = S.session, base = parent ? floatOf(parent) : new THREE.Vector3();
    const b = pieceBox(p), size = b.getSize(new THREE.Vector3()).length();
    const others = pieces().filter(q => q.id !== p.id && q.id !== parent?.id).map(q => pieceBox(q).translate(floatOf(q)));
    // juste assez pour voir le tenon et le bouchon : ~1,6 × la longueur du tenon, au moins un quart de la pièce
    const pinLen = (p.cut?.pin?.len || 0);
    let dist = Math.max(pinLen * 1.6, size * 0.22, s.height * 0.035);
    for (let k = 0; k < 8; k++) {
      const at = b.clone().translate(base.clone().addScaledVector(n, dist));
      if (!others.some(o => o.intersectsBox(at))) break;
      dist += size * 0.12;
    }
    return base.clone().addScaledVector(n, dist).toArray();
  }
  // Rejoue toute la préparation depuis la figurine convertie (modifier le tenon d'une coupe, annuler une coupe).
  function rebuild(ops, focusId = null) {
    const s = S.session;
    snapshot();
    s.pieces = s.base.map(p => ({ ...p, chunks: p.chunks.slice() }));
    s.next = 2; s.ops = [];
    for (const op of ops) { const r = apply(op, true); if (!r.ok) console.warn('cutter: op non rejouée', op, r.msg); }
    for (const p of s.pieces) p.born = p.id === focusId ? performance.now() : 0;
    if (!byId(S.sel)) S.sel = null;
    save(); syncScene(); renderAll();
  }
  function busyRun(msg, fn) {
    if (S.busy) return;
    S.busy = true;
    ctx.toast(msg);
    setTimeout(() => { try { fn(); } finally { S.busy = false; renderAll(); } }, 40);
  }
  function editCut(id, pin) {
    const ops = S.session.ops.map(op => op.t === 'cut' && op.id === id ? { ...op, pin: pin.on ? { ...pin } : { on: false } } : op);
    busyRun(tr('Recalcul du tenon…', 'Rebuilding the pin…'), () => { rebuild(ops, id); S.sel = id; S.edit = null; ctx.toast(tr('Tenon modifié', 'Pin updated')); });
  }
  function resetCut(id) {
    const s = S.session, cut = s.ops.find(op => op.t === 'cut' && op.id === id);
    if (!cut) return;
    const drop = new Set([id]), ops = [];
    for (const op of s.ops) {
      if (op === cut) continue;
      if (drop.has(op.piece)) { if (op.id) drop.add(op.id); continue; }
      ops.push(op);
    }
    const n = drop.size - 1;
    busyRun(tr('Annulation de la coupe…', 'Undoing the cut…'), () => {
      rebuild(ops); S.sel = cut.piece; S.edit = null;
      ctx.toast(tr(`Coupe annulée${n ? ` (et ${n} pièce${n > 1 ? 's' : ''} qui en dépendai${n > 1 ? 'ent' : 't'})` : ''} · Ctrl+Z pour revenir`, `Cut undone${n ? ` (and ${n} dependent piece${n > 1 ? 's' : ''})` : ''} · Ctrl+Z to go back`));
    });
  }

  // Noms uniques (un fichier STL par pièce) : « Tête », « Tête 2 »…
  function uniqueName(name) {
    const taken = new Set(pieces().map(p => p.name));
    if (!taken.has(name)) return name;
    let k = 2;
    while (taken.has(`${name} ${k}`)) k++;
    return `${name} ${k}`;
  }
  // Les coupes sont gardées dans le repère de l'os le plus proche : si la pose, la morphologie ou l'échelle
  // changent dans le Builder, la coupe suit le membre quand on reconvertit (« Reconvertir et rejouer les coupes »).
  function boneFor(o) {
    const J = S.session.joints;
    let best = null;
    for (const [a, b] of SEGS) {
      if (!J[a] || !J[b]) continue;
      const ab = J[b].clone().sub(J[a]), t = THREE.MathUtils.clamp(o.clone().sub(J[a]).dot(ab) / Math.max(1e-12, ab.lengthSq()), 0, 1);
      const d = J[a].clone().addScaledVector(ab, t).distanceTo(o);
      if (!best || d < best.d) best = { d, a };
    }
    return best?.a || null;
  }
  function toBone(o, n, name) {
    const M = name && S.session.bones?.[name];
    if (!M) return {};
    const inv = M.clone().invert(), f = v => v.toArray().map(x => +x.toFixed(6));
    return { bone: name, lo: f(o.clone().applyMatrix4(inv)), ln: f(n.clone().transformDirection(inv)), ls: +M.getMaxScaleOnAxis().toFixed(6) };
  }
  function resolveCut(op, reposed) {
    const s = S.session, M = op.bone && op.lo && s.bones?.[op.bone];
    if (M) return { o: V(op.lo).applyMatrix4(M), n: V(op.ln).transformDirection(M), r: op.r * (op.ls ? M.getMaxScaleOnAxis() / op.ls : 1) };
    // coupe enregistrée avant le repère d'os : sur une figurine changée, on repart de l'articulation
    const j = reposed && op.joint && JOINTS.find(x => x.id === op.joint), J = s.joints;
    if (j && J[j.a] && J[j.b]) {
      const o = J[j.a].clone().lerp(J[j.b], j.t), n = (j.dir ? J[j.dir[1]].clone().sub(J[j.dir[0]]) : J[j.b].clone().sub(J[j.a])).normalize();
      return { o, n, r: op.r };
    }
    return { o: V(op.o), n: V(op.n).normalize(), r: op.r };
  }
  // élément d'une pièce : par sa source (corps, tête, brick…) d'abord, l'index ne tient pas si les briques changent
  const chunkOf = (piece, op) => { if (!piece) return -1; if (op.src) { const i = piece.chunks.findIndex(c => c.src === op.src); if (i >= 0) return i; } return op.src ? -1 : op.chunk; };
  function apply(op, silent = false, reposed = false) {
    const s = S.session;
    if (op.t === 'cut') {
      const piece = byId(op.piece);
      if (!piece) return { ok: false, msg: 'piece' };
      const { o, n, r: R } = resolveCut(op, reposed);
      const res = cutPiece(piece.chunks, o, n, { R, pin: op.pin, upm: s.upm });
      if (!res.ok) return { ok: false, msg: 'nothing' };
      let plus = res.plus.slice(), minus = res.minus.slice();
      if (res.loose.length) {
        const cell = s.height / 120, clip = new THREE.Box3();
        for (const c of res.loose) clip.union(chunkBox(c));
        clip.expandByScalar(cell * 4);
        // Coques non coupées (dents, yeux, tête séparée, bricks…) : on les rattache de proche en proche,
        // la plus proche d'abord, et chaque coque rattachée compte ensuite pour les suivantes (dents → tête).
        const gp = new PointGrid(plus, cell, clip), gm = new PointGrid(minus, cell, clip);
        const todo = res.loose.flatMap(c => shells(c)).map(sh => ({ sh, dp: chunkDist(sh, gp), dm: chunkDist(sh, gm) }));
        while (todo.length) {
          let bi = 0;
          for (let i = 1; i < todo.length; i++) if (Math.min(todo[i].dp, todo[i].dm) < Math.min(todo[bi].dp, todo[bi].dm)) bi = i;
          const { sh, dp, dm } = todo.splice(bi, 1)[0];
          const toPlus = dp < dm;
          (toPlus ? plus : minus).push(sh);
          if (!todo.length) break;
          const g = new PointGrid([sh], cell, clip);
          for (const t of todo) { const d = chunkDist(t.sh, g); if (toPlus) t.dp = Math.min(t.dp, d); else t.dm = Math.min(t.dm, d); }
        }
      }
      plus = groupBySrc(plus); minus = groupBySrc(minus);
      if (!plus.length || !minus.length) return { ok: false, msg: 'nothing' };
      if (!silent) snapshot();
      const id = op.id || newId();
      if (op.id) s.next = Math.max(s.next, +op.id.slice(1) + 1);
      const cutInfo = { o: o.toArray(), n: n.toArray(), loops: res.loops3, pin: res.pin && { c: res.pin.c.toArray(), r: res.pin.r, len: res.pin.len, sides: res.pin.sides, maleOnPlus: res.pin.maleOnPlus }, pole: res.pole && { c: res.pole.c.toArray(), d: res.pole.d }, wantedPin: res.wantedPin, open: res.open };
      const rest = { ...piece, chunks: minus };
      const ext = { id, name: uniqueName(op.name || tr(`Pièce ${id.slice(1)}`, `Piece ${id.slice(1)}`)), origin: 'cut', parent: piece.id, chunks: plus, cut: cutInfo };
      replace(piece.id, [rest, ext]);
      ext.float = floatAlong(ext, piece, n);
      ext.born = performance.now();
      const f = v => v.toArray().map(x => +x.toFixed(6));
      s.ops.push({ ...op, o: f(o), n: f(n), r: +R.toFixed(6), ...toBone(o, n, op.bone || boneFor(o)), id });
      return { ok: true, id, res };
    }
    if (op.t === 'solo') {
      const piece = byId(op.piece), ci = chunkOf(piece, op), c = piece?.chunks[ci];
      if (!c) return { ok: false, msg: 'chunk' };
      if (!silent) snapshot();
      const id = op.id || newId();
      if (op.id) s.next = Math.max(s.next, +op.id.slice(1) + 1);
      const solo = { id, name: op.name || uniqueName(c.label), origin: 'solo', parent: piece.id, chunks: [c] };
      s.pieces.push(solo);
      solo.float = floatFor(solo, piece);
      solo.born = performance.now();
      s.ops.push({ ...op, chunk: ci, src: c.src, id });
      return { ok: true, id };
    }
    if (op.t === 'delchunk') {
      const piece = byId(op.piece), ci = chunkOf(piece, op);
      if (!piece || !piece.chunks[ci] || piece.chunks.length < 2) return { ok: false, msg: 'chunk' };
      if (!silent) snapshot();
      const src = piece.chunks[ci].src;
      replace(piece.id, [{ ...piece, chunks: piece.chunks.filter((_, i) => i !== ci) }]);
      s.ops.push({ ...op, chunk: ci, src });
      return { ok: true };
    }
    if (op.t === 'del') {
      if (!byId(op.piece) || pieces().length < 2) return { ok: false, msg: 'piece' };
      if (!silent) snapshot();
      s.pieces = s.pieces.filter(p => p.id !== op.piece);
      s.ops.push(op);
      return { ok: true };
    }
    if (op.t === 'rename') {
      const piece = byId(op.piece);
      if (!piece) return { ok: false };
      if (!silent) snapshot();
      replace(piece.id, [{ ...piece, name: op.name }]);
      s.ops.push(op);
      return { ok: true };
    }
    return { ok: false, msg: 'op' };
  }
  function run(op) {
    if (S.busy) return null;
    const r = apply(op);
    if (r.ok) { save(); syncScene(); renderAll(); }
    return r;
  }

  // ------------------------------------------------------------------ plan de coupe
  function makePlane() {
    const g = new THREE.Group();
    g.userData.helper = true;
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false }));
    disc.userData = { helper: true, noExport: true };
    const ringG = new THREE.BufferGeometry().setFromPoints(Array.from({ length: 97 }, (_, i) => new THREE.Vector3(Math.cos(i / 96 * Math.PI * 2), Math.sin(i / 96 * Math.PI * 2), 0)));
    const ring = new THREE.Line(ringG, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthTest: false }));
    ring.renderOrder = 20;
    const arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 1, 0xffffff, 0.25, 0.14);
    arrow.line.material.depthTest = false; arrow.cone.material.depthTest = false; arrow.renderOrder = 21;
    g.add(disc, ring, arrow);
    const contour = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
    contour.renderOrder = 22;
    contour.userData.helper = true;
    root.add(g, contour);
    return { g, disc, ring, arrow, contour };
  }
  function setPlane({ piece, o, n, r, label, joint = null }) {
    if (!S.plane) S.plane = { ...makePlane() };
    Object.assign(S.plane, { piece, o: o.clone(), o0: o.clone(), n: n.clone().normalize(), r, label, joint, off: 0 });
    planeVisual(true);
    vp.gizmo.setMode(vp.gizmo.mode === 'rotate' ? 'rotate' : 'translate');
    vp.gizmo.attach(S.plane.g);
    renderLeft();
    // le bouton Couper reste à portée (le panneau défile tout seul si besoin)
    const go = $('cutGo'), body = go?.closest('.cutbody');
    if (go && body) {
      const gb = go.getBoundingClientRect(), bb = body.getBoundingClientRect();
      if (gb.bottom > bb.bottom - 8) body.scrollBy({ top: gb.bottom - bb.bottom + 16, behavior: 'smooth' });
    }
  }
  function clearPlane() {
    if (!S.plane) return;
    hidePinViz();
    if (vp.gizmo.object === S.plane.g) vp.gizmo.detach();
    S.plane.g.removeFromParent(); S.plane.contour.removeFromParent();
    S.plane = null;
    renderLeft();
  }
  let contourT = 0;
  function planeVisual(now = false) {
    const P = S.plane, piece = byId(P?.piece);
    if (!P || !piece) return;
    const F = S.mode === 'cut' ? floatOf(piece) : new THREE.Vector3();
    P.g.position.copy(P.o).add(F);
    P.g.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), P.n);
    P.disc.scale.setScalar(P.r); P.ring.scale.setScalar(P.r);
    P.arrow.setLength(Math.max(P.r * 0.9, S.session.height * 0.04), P.r * 0.22, P.r * 0.13);
    P.contour.position.copy(F);
    clearTimeout(contourT);
    const upd = () => {
      const segs = sliceContours(piece.chunks, P.o, P.n, P.r);
      let n = 0;
      for (const s of segs) n += s.length;
      const all = new Float32Array(n);
      let k = 0;
      for (const s of segs) { all.set(s, k); k += s.length; }
      P.contour.geometry.dispose();
      P.contour.geometry = new THREE.BufferGeometry();
      P.contour.geometry.setAttribute('position', new THREE.BufferAttribute(all, 3));
      P.segCount = n / 6;
      P.pole = S.pin.on ? capPole(piece.chunks, P.o, P.n, P.r) : null;
      planePinViz();
      renderPlaneInfo();
    };
    if (now) upd(); else contourT = setTimeout(upd, 40);
  }
  vp.gizmo.addEventListener('objectChange', () => {
    const P = S.plane;
    if (S.mode !== 'cut' || !P || vp.gizmo.object !== P.g) return;
    const piece = byId(P.piece), F = floatOf(piece);
    P.o.copy(P.g.position).sub(F);
    P.n.set(0, 0, 1).applyQuaternion(P.g.quaternion).normalize();
    P.o0.copy(P.o); P.off = 0;
    const off = $('cutOff'); if (off) { off.value = 0; $('cutOffOut').textContent = '0 mm'; }
    planeVisual();
  });

  // Plan posé sur une articulation : la pièce qui entoure ce point (la figurine en premier).
  function jointPlane(j) {
    const J = S.session.joints, a = J[j.a], b = J[j.b];
    if (!a || !b) { ctx.toast(tr('Articulation introuvable sur ce rig', 'Joint not found on this rig')); return; }
    const o = a.clone().lerp(b, j.t);
    const n = (j.dir ? J[j.dir[1]].clone().sub(J[j.dir[0]]) : b.clone().sub(a)).normalize();
    let best = null;
    for (const p of pieces()) {
      const ar = autoRadius(p.chunks, o, n, S.session.height * 0.08);
      const score = ar.enclosed ? 0 : ar.gap;
      if (!best || score < best.score) best = { p, r: ar.r, score };
    }
    if (!best || best.score > S.session.height * 0.05) { ctx.toast(tr('Cette articulation a déjà été coupée', 'This joint has already been cut')); return; }
    setPlane({ piece: best.p.id, o, n, r: best.r, label: tr(j.label, j.en), joint: j.id });
  }
  // Plan libre : au point cliqué, perpendiculaire à l'os le plus proche (sinon à l'écran).
  function freePlane(piece, p) {
    const J = S.session.joints;
    let best = null;
    for (const [a, b] of SEGS) {
      if (!J[a] || !J[b]) continue;
      const ab = J[b].clone().sub(J[a]), t = THREE.MathUtils.clamp(p.clone().sub(J[a]).dot(ab) / ab.lengthSq(), 0, 1);
      const q = J[a].clone().addScaledVector(ab, t), d = q.distanceTo(p);
      if (!best || d < best.d) best = { d, q, n: ab.normalize() };
    }
    let o = p.clone(), n;
    if (best && best.d < S.session.height * 0.09 && piece.origin !== 'solo') { o = best.q; n = best.n; }
    else n = new THREE.Vector3(1, 0, 0).applyQuaternion(vp.camera.quaternion).normalize();
    const ar = autoRadius(piece.chunks, o, n, S.session.height * 0.06);
    setPlane({ piece: piece.id, o, n, r: ar.r, label: tr('Coupe libre', 'Free cut') });
  }
  function doCut() {
    const P = S.plane;
    if (!P || S.busy) return;
    const piece = byId(P.piece);
    const name = P.joint ? defaultName(P.joint) : null;
    const jb = P.joint && JOINTS.find(j => j.id === P.joint)?.a;
    const op = { t: 'cut', piece: P.piece, joint: P.joint || undefined, o: P.o.toArray().map(v => +v.toFixed(6)), n: P.n.toArray().map(v => +v.toFixed(6)), r: +P.r.toFixed(6), pin: S.pin.on ? { ...S.pin } : { on: false }, name, ...toBone(P.o, P.n, jb || boneFor(P.o)) };
    $('cutGo')?.classList.add('busy');
    setTimeout(() => {
      const r = run(op);
      $('cutGo')?.classList.remove('busy');
      if (!r) return;
      if (!r.ok) { ctx.toast(tr('Rien n\'est séparé : agrandis le rayon ou déplace le plan', 'Nothing gets separated: enlarge the radius or move the plane')); return; }
      clearPlane();
      const np = byId(r.id);
      S.sel = r.id;
      const pin = np.cut.pin, wanted = np.cut.wantedPin;
      ctx.toast(wanted && !pin ? tr(`« ${np.name} » coupée (trop fine pour un tenon)`, `"${np.name}" cut (too thin for a pin)`) : tr(`« ${np.name} » coupée${pin ? ' avec tenon' : ''}`, `"${np.name}" cut${pin ? ' with a pin' : ''}`));
      void piece;
      renderAll();
      keepInView(np);
    }, 30);
  }
  // Si la pièce extraite part hors champ, on recadre doucement sur l'ensemble.
  function keepInView(p) {
    if (!p) return;
    const b = pieceBox(p).translate(floatOf(p));
    vp.camera.updateMatrixWorld();
    // marge : les barres d'outils recouvrent les bords de la vue
    const inside = [0, 1, 2, 3, 4, 5, 6, 7].every(i => {
      const c = new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).project(vp.camera);
      return c.z < 1 && Math.abs(c.x) < 0.82 && Math.abs(c.y) < 0.85;
    });
    if (inside) return;
    // cadrage local : la pièce à sa place d'origine et là où elle flotte (pas toute la scène)
    const par = byId(p.parent), home = pieceBox(p).translate(par ? floatOf(par) : new THREE.Vector3());
    const sph = home.union(b).getBoundingSphere(new THREE.Sphere());
    sph.radius *= 1.15;
    vp.frameSphere(sph);
  }
  // ------------------------------------------------------------------ aperçu du tenon (avant la coupe et en édition)
  const pinMat = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.92, depthTest: false, depthWrite: false });
  const holeMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8, depthTest: false });
  addEventListener('plasma-faction', () => pinMat.color.copy(accent));
  let pinViz = null;
  function hidePinViz() {
    if (!pinViz) return;
    pinViz.removeFromParent();
    pinViz.traverse(o => o.geometry?.dispose());
    pinViz = null;
  }
  // at : { c (Vector3, repère pièce), n, r, len, clear, sides, maleOnPlus } ;
  // offset : flottaison de la pièce qui porte le tenon, holeOffset : celle de la pièce qui a le logement
  function showPinViz(at, offset, holeOffset = offset) {
    hidePinViz();
    if (!at || !S.session) return;
    const upm = S.session.upm, { u, v } = planeBasis(at.n);
    const g = new THREE.Group(), gm = new THREE.Group(), gh = new THREE.Group();
    g.userData.helper = gm.userData.helper = gh.userData.helper = true;
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(u, v, at.n));
    gm.quaternion.copy(q); gh.quaternion.copy(q);
    gm.position.copy(at.c).add(offset);
    gh.position.copy(at.c).add(holeOffset);
    g.add(gm, gh);
    const ringPts = r => Array.from({ length: at.sides }, (_, i) => { const a = 0.3 + i / at.sides * Math.PI * 2; return new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r); });
    const dir = at.maleOnPlus ? -1 : 1;                 // le tenon sort de la pièce extraite vers le reste (−n), ou l'inverse
    const male = new THREE.Mesh(new THREE.ExtrudeGeometry(new THREE.Shape(ringPts(at.r)), { depth: at.len, bevelEnabled: false, curveSegments: 1 }), pinMat);
    if (dir < 0) male.position.z = -at.len;
    male.renderOrder = 41; male.userData.helper = true;
    // logement : jeu autour du tenon, un peu plus profond
    const hr = at.r + at.clear * upm, hd = dir * (at.len + 0.2 * upm), hp = ringPts(hr), segs = [];
    for (let i = 0; i < hp.length; i++) {
      const a = hp[i], b = hp[(i + 1) % hp.length];
      segs.push(a.x, a.y, 0, b.x, b.y, 0, a.x, a.y, hd, b.x, b.y, hd);
      if (i % Math.max(1, Math.round(hp.length / 6)) === 0) segs.push(a.x, a.y, 0, a.x, a.y, hd);
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
    const hole = new THREE.LineSegments(lg, holeMat);
    hole.renderOrder = 42; hole.userData.helper = true;
    gm.add(male); gh.add(hole);
    root.add(g);
    pinViz = g;
  }
  // tenon tel qu'il sortira pour un pôle de bouchon donné et des réglages donnés (null : pas de tenon ou trop fin)
  function pinAt(pole, n, pin) {
    if (!pole || !pin.on) return null;
    const upm = S.session.upm, r = pinRadius(pole.d, pin, upm);
    if (!r) return null;
    return { c: pole.c.clone(), n: n.clone().normalize(), r, len: Math.max(0.3, pin.len) * upm, clear: pin.clear, sides: pin.shape === 'key' ? 6 : 24, maleOnPlus: pin.male !== 'rest' };
  }
  function pinStatus(pole, pin) {
    if (!pin.on) return '';
    if (!pole) return tr('Tenon : pas de bouchon dans le disque', 'Pin: no cap inside the disc');
    const upm = S.session.upm, r = pinRadius(pole.d, pin, upm), max = Math.max(0, (pole.d - 0.45 * upm - pin.clear * upm) * 2 / upm);
    if (!r) return tr('Tenon : bouchon trop fin, pas de tenon', 'Pin: cap too thin, no pin');
    if (r < pin.d / 2 * upm - 1e-6) return tr(`Tenon réduit à ⌀ ${(r * 2 / upm).toFixed(1)} mm (max pour ce bouchon)`, `Pin reduced to ⌀ ${(r * 2 / upm).toFixed(1)} mm (max for this cap)`);
    return tr(`Tenon ⌀ ${pin.d} mm · max ici ⌀ ${max.toFixed(1)} mm`, `Pin ⌀ ${pin.d} mm · max here ⌀ ${max.toFixed(1)} mm`);
  }
  // aperçu du plan en cours
  function planePinViz() {
    const P = S.plane, piece = byId(P?.piece);
    if (!P || !piece) return;
    showPinViz(pinAt(P.pole, P.n, S.pin), S.mode === 'cut' ? floatOf(piece) : new THREE.Vector3());
    const el = $('cutPinInfo');
    if (el) { el.textContent = pinStatus(P.pole, S.pin); el.hidden = !S.pin.on; }
  }
  // aperçu en édition d'une pièce déjà coupée : le tenon sur la pièce qui le porte, le logement sur l'autre,
  // chacune à sa place (un seul réglage pour les deux : ils restent toujours assortis)
  function editPinViz() {
    const p = byId(S.sel), E = S.edit;
    if (S.plane) return;
    if (!E || !p || E.id !== p.id || !p.cut?.pole || S.mode !== 'cut') { hidePinViz(); return; }
    // visible seulement pendant l'édition (réglage changé ou souris sur le bloc Tenon)
    const op = cutOp(p);
    if (!E.look && op && samePin(E.pin, pinOfOp(op))) { hidePinViz(); const el = $('editPinInfo'); if (el) el.textContent = pinStatus({ d: p.cut.pole.d }, E.pin); return; }
    const par = byId(p.parent), fp = floatOf(p), fr = par ? floatOf(par) : new THREE.Vector3();
    const pole = { c: V(p.cut.pole.c), d: p.cut.pole.d }, at = pinAt(pole, V(p.cut.n), E.pin);
    if (at) showPinViz(at, at.maleOnPlus ? fp : fr, at.maleOnPlus ? fr : fp); else hidePinViz();
    const el = $('editPinInfo');
    if (el) el.textContent = pinStatus(pole, E.pin);
  }

  function defaultName(jid) {
    const fr = { head: 'Tête', waist: 'Buste', shoulder: 'Bras', elbow: 'Avant-bras', wrist: 'Main', hip: 'Jambe', knee: 'Bas de jambe', ankle: 'Pied' };
    const en = { head: 'Head', waist: 'Torso', shoulder: 'Arm', elbow: 'Forearm', wrist: 'Hand', hip: 'Leg', knee: 'Lower leg', ankle: 'Foot' };
    const [k, s] = jid.split('_');
    const b = fr[k] || 'Pièce', e = en[k] || 'Piece';
    return s ? tr(`${b} ${s === 'l' ? 'gauche' : 'droite'}`, `${s === 'l' ? 'Left' : 'Right'} ${e.toLowerCase()}`) : tr(b, e);
  }

  // ------------------------------------------------------------------ survol, aperçu « d'où elle vient »
  const preview = { g: null, piece: null, t0: 0 };
  function setHover(id) {
    if (S.hover === id) return;
    S.hover = id;
    outlines();
    document.querySelectorAll('#pieceRow [data-piece]').forEach(b => b.classList.toggle('hover', b.dataset.piece === id));
    showPreview(S.mode === 'cut' ? id : null);
  }
  function outlines() {
    for (const [id, g] of objs) g.traverse(m => { if (m.isMesh) m.userData.outline = id === S.sel || id === S.hover; });
  }
  function showPreview(id) {
    if (preview.g) { preview.g.removeFromParent(); preview.g.traverse(o => { if (o.isLine) o.geometry.dispose(); }); preview.g = null; }
    const p = byId(id);
    if (!p || p.origin === 'figure') { preview.piece = null; return; }
    const g = new THREE.Group();
    g.userData.helper = true;
    const ghost = makeGroup(p, ghostMat);
    const plug = makeGroup(p, plugMat);
    g.add(ghost, plug);
    // contour de coupe à sa place (là où elle se branche) et tenon
    if (p.cut?.loops?.length) {
      const segs = [];
      for (const l of p.cut.loops) for (let i = 0; i < l.length; i += 3) { const j = (i + 3) % l.length; segs.push(l[i], l[i + 1], l[i + 2], l[j], l[j + 1], l[j + 2]); }
      if (p.cut.pin) {
        const c = V(p.cut.pin.c), n = V(p.cut.n), r = p.cut.pin.r;
        const u = new THREE.Vector3(1, 0, 0).cross(n); if (u.lengthSq() < 1e-6) u.set(0, 1, 0).cross(n); u.normalize();
        const w = n.clone().cross(u);
        for (let i = 0; i < 32; i++) {
          const a0 = i / 32 * Math.PI * 2, a1 = (i + 1) / 32 * Math.PI * 2;
          const p0 = c.clone().addScaledVector(u, Math.cos(a0) * r).addScaledVector(w, Math.sin(a0) * r), p1 = c.clone().addScaledVector(u, Math.cos(a1) * r).addScaledVector(w, Math.sin(a1) * r);
          segs.push(...p0.toArray(), ...p1.toArray());
        }
      }
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
      const lines = new THREE.LineSegments(lg, lineMat);
      lines.renderOrder = 30;
      // au bord du parent (à la place d'origine du parent, qui peut flotter)
      const par = byId(p.parent);
      lines.position.copy(par ? floatOf(par) : new THREE.Vector3());
      g.add(lines);
    }
    const homeC = pieceBox(p).getCenter(new THREE.Vector3());
    const par = byId(p.parent), home = par ? floatOf(par) : new THREE.Vector3();
    ghost.position.copy(home);
    const lg = new THREE.BufferGeometry().setFromPoints([homeC.clone().add(floatOf(p)), homeC.clone().add(home)]);
    const line = new THREE.Line(lg, dashMat);
    line.computeLineDistances();
    line.renderOrder = 29;
    g.add(line);
    root.add(g);
    preview.g = g; preview.piece = p; preview.plug = plug; preview.home = home; preview.t0 = performance.now();
  }

  // ------------------------------------------------------------------ pointeur
  const ray = new THREE.Raycaster();
  ray.firstHitOnly = true;
  const ndc = new THREE.Vector2();
  function pick(e) {
    const r = vp.canvas.getBoundingClientRect();
    ndc.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
    ray.setFromCamera(ndc, vp.camera);
    const meshes = [];
    for (const g of objs.values()) g.traverse(m => { if (m.isMesh) meshes.push(m); });
    return ray.intersectObjects(meshes, false)[0] || null;
  }
  let moveQ = null, down = null;
  const canvas = vp.canvas;
  canvas.addEventListener('pointermove', e => {
    if (!S.mode || S.busy) return;
    moveQ = e;
    requestAnimationFrame(() => {
      if (!moveQ || vp.gizmo.dragging || (e.buttons && down)) { moveQ = null; return; }
      const h = pick(moveQ);
      moveQ = null;
      setHover(h ? h.object.userData.piece : null);
      canvas.style.cursor = S.tool === 'cut' && S.mode === 'cut' ? (h ? 'crosshair' : '') : (h ? 'pointer' : '');
    });
  });
  canvas.addEventListener('pointerleave', () => { if (S.mode) setHover(null); });
  canvas.addEventListener('pointerdown', e => { down = S.mode && e.button === 0 && !vp.navBlocks(e) ? [e.clientX, e.clientY] : null; });
  canvas.addEventListener('pointerup', e => {
    if (!S.mode || !down || S.busy || vp.gizmo.dragging || vp.gizmo.axis) { down = null; return; }
    const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4;
    down = null;
    if (moved) return;
    const h = pick(e);
    if (S.mode === 'cut' && S.tool === 'cut' && h) {
      const piece = byId(h.object.userData.piece);
      freePlane(piece, h.point.clone().sub(floatOf(piece)));
      S.sel = piece.id; outlines(); renderDash(); renderSide();
      return;
    }
    S.sel = h ? h.object.userData.piece : null;
    outlines(); renderDash(); renderSide();
    if (S.mode === 'export') exp.render();
  });
  canvas.addEventListener('contextmenu', e => {
    if (!S.mode) return;
    const h = pick(e);
    if (!h) return;
    e.preventDefault();
    const pid = h.object.userData.piece;
    S.sel = pid; outlines(); renderDash(); renderSide();
    menu(e.clientX, e.clientY, pid, h.object.userData.chunk, h.point);
  });

  // Menu contextuel (viewport et Dash).
  function menu(x, y, pid, chunk = null, point = null) {
    const p = byId(pid);
    if (!p) return;
    const m = $('cutMenu');
    const c = chunk != null ? p.chunks[chunk] : null;
    const items = [];
    if (c && S.mode === 'cut') {
      items.push({ k: 'solo', label: tr(`Pièce seule : ${c.label}`, `Single piece: ${c.label}`), hint: tr('copie l\'élément tel quel, il flotte à côté', 'copies the element as is, it floats beside') });
      if (p.chunks.length > 1) items.push({ k: 'delchunk', label: tr(`Retirer ${c.label} de cette pièce`, `Remove ${c.label} from this piece`) });
      if (point) items.push({ k: 'cuthere', label: tr('Couper ici', 'Cut here'), hint: tr('plan perpendiculaire au membre', 'plane across the limb') });
      items.push({ sep: true });
    }
    if (S.mode === 'cut' && cutOp(p)) items.push({ k: 'reset', label: tr('Annuler cette coupe', 'Undo this cut'), hint: tr('recolle la pièce à sa place', 'glues the piece back in place') });
    items.push({ k: 'rename', label: tr('Renommer la pièce', 'Rename the piece') });
    items.push({ k: 'focus', label: tr('Cadrer (F)', 'Frame (F)') });
    if (pieces().length > 1) items.push({ k: 'del', label: tr('Supprimer la pièce', 'Delete the piece'), danger: true });
    m.innerHTML = items.map(it => it.sep ? '<hr>' : `<button type="button" data-mk="${it.k}" class="${it.danger ? 'danger' : ''}"><span>${esc(it.label)}</span>${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</button>`).join('');
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
    m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
    m.onclick = ev => {
      const b = ev.target.closest('[data-mk]');
      if (!b) return;
      m.hidden = true;
      const k = b.dataset.mk;
      if (k === 'solo') { const r2 = run({ t: 'solo', piece: pid, chunk }); if (r2?.ok) { S.sel = r2.id; renderAll(); keepInView(byId(r2.id)); ctx.toast(tr(`« ${c.label} » ajouté comme pièce seule`, `"${c.label}" added as a single piece`)); } }
      else if (k === 'delchunk') run({ t: 'delchunk', piece: pid, chunk });
      else if (k === 'cuthere') freePlane(p, point.clone().sub(floatOf(p)));
      else if (k === 'reset') resetCut(pid);
      else if (k === 'rename') rename(pid);
      else if (k === 'focus') focusPiece(pid);
      else if (k === 'del') { run({ t: 'del', piece: pid }); S.sel = null; renderAll(); }
    };
  }
  document.addEventListener('pointerdown', e => { if (!e.target.closest('#cutMenu')) $('cutMenu').hidden = true; });
  function rename(pid) {
    const p = byId(pid);
    const card = document.querySelector(`#pieceRow [data-piece="${pid}"] .pc-name`);
    if (!card) return;
    const inp = document.createElement('input');
    inp.value = p.name; inp.className = 'pc-rename'; inp.setAttribute('data-noi18n', '');
    card.replaceWith(inp);
    inp.focus(); inp.select();
    const done = ok => { inp.onblur = null; if (ok && inp.value.trim() && inp.value.trim() !== p.name) run({ t: 'rename', piece: pid, name: inp.value.trim() }); else renderDash(); };
    inp.onkeydown = e => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); e.stopPropagation(); };
    inp.onblur = () => done(true);
  }
  function focusPiece(pid) {
    const g = objs.get(pid);
    if (!g) return;
    const b = new THREE.Box3().setFromObject(g);
    vp.focusAt(b.getCenter(new THREE.Vector3()), g);
  }

  // ------------------------------------------------------------------ panneaux
  const mm = u => u / S.session.upm;
  function dims(p) { const s = pieceBox(p).getSize(new THREE.Vector3()); return [s.x, s.y, s.z].map(v => mm(v)); }
  const tris = p => p.chunks.reduce((n, c) => n + c.idx.length / 3, 0);
  const vol = p => Math.abs(p.chunks.reduce((v, c) => v + volume(c), 0)) / S.session.upm ** 3 / 1000;   // ml
  const statusOf = p => {
    let open = 0;
    for (const c of p.chunks) open += analyze(c).open;
    return open;
  };

  function renderLeft() {
    if (S.mode !== 'cut' || !S.session) return;
    const s = S.session;
    // vérification
    const rows = s.report.map(r => {
      const a = r.after || r.before, b = r.before;
      const issues = [];
      if (b.open) issues.push(tr(`${b.holes} trou${b.holes > 1 ? 's' : ''}`, `${b.holes} hole${b.holes > 1 ? 's' : ''}`));
      if (r.stats?.dupes) issues.push(tr(`${r.stats.dupes} faces doublées`, `${r.stats.dupes} double faces`));
      if (b.nonManifold) issues.push(tr(`${b.nonManifold} arêtes non-manifold`, `${b.nonManifold} non-manifold edges`));
      const ok = !a.open && a.nonManifold <= 12;
      const fixed = r.stats && (r.stats.dupes || r.stats.filled || r.stats.degenerate);
      return `<li class="${ok ? 'ok' : 'warn'}"><i aria-hidden="true"></i><span><b data-noi18n>${esc(r.label)}</b> <small>${nf(a.tris)} tris${a.shells > 1 ? ` · ${a.shells} ${tr('coques', 'shells')}` : ''}</small><br><small class="muted">${issues.length ? esc(issues.join(' · ')) + (fixed ? ' → ' + tr('corrigé', 'fixed') : '') : tr('fermé, propre', 'closed, clean')}${a.nonManifold ? ' · ' + tr(`${a.nonManifold} arêtes pincées restantes`, `${a.nonManifold} pinched edges left`) : ''}</small></span></li>`;
    }).join('');
    $('cutCheckList').innerHTML = rows;
    const allOk = s.report.every(r => !(r.after || r.before).open);
    $('cutCheckBadge').textContent = allOk ? tr('Prêt', 'Ready') : tr('À vérifier', 'Check');
    $('cutCheckBadge').className = 'cbadge ' + (allOk ? 'ok' : 'warn');
    const unfold = S.checkOpen ?? !allOk;
    $('cutCheck').classList.toggle('folded', !unfold);
    $('cutCheckHead').setAttribute('aria-expanded', String(unfold));
    $('cutCheckSum').textContent = unfold ? '' : `${s.report.length} meshes · ${nf(s.report.reduce((n, r) => n + (r.after || r.before).tris, 0))} tris`;
    $('cutCheckInfo').textContent = tr(`Figée le ${new Date(s.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}${s.cleaned ? ' · nettoyée' : ''}`, `Frozen at ${new Date(s.at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}${s.cleaned ? ' · cleaned' : ''}`);
    // schéma des articulations : déjà coupées = barrées
    const cutJoints = new Set(s.ops.filter(o => o.t === 'cut' && o.joint).map(o => o.joint));
    $('cutJoints').querySelectorAll('[data-joint]').forEach(el => {
      el.classList.toggle('on', S.plane?.joint === el.dataset.joint);
      el.classList.toggle('done', cutJoints.has(el.dataset.joint));
    });
    $('cutJointName').textContent = S.plane ? S.plane.label : tr('Choisis une articulation', 'Pick a joint');
    // réglages du plan
    const P = S.plane;
    $('cutPlaneSet').hidden = !P;
    $('cutPlaneHint').hidden = !!P;
    if (P) {
      const h = s.height;
      const R = $('cutR');
      R.min = (h * 0.01).toFixed(4); R.max = (h * 0.6).toFixed(4); R.step = (h * 0.001).toFixed(5); R.value = P.r;
      $('cutROut').textContent = `${mm(P.r).toFixed(1)} mm`;
      const O = $('cutOff');
      O.min = (-h * 0.08).toFixed(4); O.max = (h * 0.08).toFixed(4); O.step = (h * 0.0005).toFixed(5); O.value = P.off;
      $('cutOffOut').textContent = `${mm(P.off).toFixed(1)} mm`;
    }
    // tenon
    $('pinOn').checked = S.pin.on;
    $('pinSet').hidden = !S.pin.on;
    document.querySelectorAll('[data-pinshape]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pinshape === S.pin.shape)));
    document.querySelectorAll('[data-pinmale]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pinmale === S.pin.male)));
    for (const k of ['d', 'len', 'clear']) { $('pin_' + k).value = S.pin[k]; $('pin_' + k + 'Out').textContent = `${S.pin[k]} mm`; }
    renderPlaneInfo();
    document.querySelectorAll('.tools [data-ctool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.ctool === S.tool)));
  }
  function renderPlaneInfo() {
    const el = $('cutPlaneInfo');
    if (!el) return;
    const P = S.plane, p = byId(P?.piece);
    el.textContent = P && p ? tr(`Dans « ${p.name} » · ${P.segCount ? 'contour trouvé' : 'aucun contour dans le disque'}`, `In "${p.name}" · ${P.segCount ? 'outline found' : 'no outline in the disc'}`) : '';
    el.classList.toggle('warn', !!P && !P.segCount);
  }

  function renderSide() {
    if (!S.mode || !S.session) return;
    const p = byId(S.sel);
    const box = $(S.mode === 'cut' ? 'cutSideBody' : null);
    if (!box) return;
    if (!p) {
      const all = pieces(), t = all.reduce((n, q) => n + tris(q), 0);
      box.innerHTML = `<p class="muted">${tr('Clique une pièce dans la vue ou dans le Dash. Clic droit : pièce seule, couper ici, renommer…', 'Click a piece in the view or in the Dash. Right click: single piece, cut here, rename…')}</p>
        <dl class="kv"><dt>${tr('Pièces', 'Pieces')}</dt><dd>${all.length}</dd><dt>Triangles</dt><dd>${nf(t)}</dd><dt>${tr('Échelle', 'Scale')}</dt><dd>${Math.round(S.session.height / S.session.upm)} mm</dd></dl>`;
      return;
    }
    const d = dims(p), open = statusOf(p);
    box.innerHTML = `<label class="pname">${tr('Nom', 'Name')}<input id="cutName" type="text" value="${esc(p.name)}" data-noi18n spellcheck="false"></label>
      <dl class="kv"><dt>${tr('Origine', 'Origin')}</dt><dd>${p.origin === 'figure' ? tr('Figurine', 'Figure') : p.origin === 'cut' ? tr('Coupe', 'Cut') + (p.cut?.pin ? tr(' + tenon', ' + pin') : '') : tr('Pièce seule (copie)', 'Single piece (copy)')}</dd>
      <dt>Triangles</dt><dd>${nf(tris(p))}</dd>
      <dt>${tr('Taille', 'Size')}</dt><dd>${d.map(v => v.toFixed(1)).join(' × ')} mm</dd>
      <dt>Volume</dt><dd>${vol(p).toFixed(2)} ml</dd>
      <dt>${tr('Maillage', 'Mesh')}</dt><dd class="${open ? 'warn' : 'ok'}">${open ? tr(`${open} bords ouverts`, `${open} open edges`) : tr('fermé (imprimable)', 'closed (printable)')}</dd></dl>
      <h3>${tr('Éléments', 'Elements')}</h3>
      <ul class="elist">${p.chunks.map((c, i) => `<li><span data-noi18n>${esc(c.label)}</span><small>${nf(c.idx.length / 3)}</small><button type="button" class="small-btn" data-solo="${i}" title="${tr('Copie l\'élément tel quel en pièce seule', 'Copies the element as is as a single piece')}">${tr('Pièce seule', 'Single piece')}</button></li>`).join('')}</ul>
      ${cutEditHtml(p)}
      <div class="pm-row"><button type="button" id="cutFocus">${tr('Cadrer', 'Frame')}</button>${pieces().length > 1 ? `<button type="button" id="cutDel" class="danger">${tr('Supprimer', 'Delete')}</button>` : ''}</div>`;
    editPinViz();
  }
  // Édition d'une coupe faite : tenon modifiable (aperçu en direct, « Appliquer » rejoue la préparation) et annulation.
  const cutOp = p => p?.origin === 'cut' ? S.session.ops.find(op => op.t === 'cut' && op.id === p.id) : null;
  const pinOfOp = op => op.pin?.on ? { ...S.pin, ...op.pin, on: true } : { ...S.pin, on: false };
  const samePin = (a, b) => a.on === b.on && (!a.on || (a.shape === b.shape && a.male === b.male && +a.d === +b.d && +a.len === +b.len && +a.clear === +b.clear));
  function cutEditHtml(p) {
    const op = cutOp(p);
    // pièce dont on a coupé d'autres pièces : le logement est ici, le réglage se fait sur la pièce coupée
    const kids = pieces().filter(q => q.origin === 'cut' && q.parent === p.id && q.cut?.pin);
    const kidsHtml = kids.length ? `<h3>${tr('Tenons des coupes faites ici', 'Pins of the cuts made here')}</h3>
      <ul class="elist">${kids.map(q => `<li><span data-noi18n>${esc(q.name)}</span><small>⌀ ${(q.cut.pin.r * 2 / S.session.upm).toFixed(1)} mm</small><button type="button" class="small-btn" data-editkid="${q.id}">${tr('Régler', 'Adjust')}</button></li>`).join('')}</ul>` : '';
    if (!op) { if (S.edit?.id !== p.id) S.edit = null; return kidsHtml; }
    if (S.edit?.id !== p.id) S.edit = { id: p.id, pin: pinOfOp(op) };
    const E = S.edit.pin, pr = (v, a, b) => (v === a ? ' aria-pressed="true"' : ' aria-pressed="false"') + ` data-v="${a}"${b ? ` title="${b}"` : ''}`;
    const rng = (k, label, min, max, step) => `<label>${label} <output data-epo="${k}">${E[k]} mm</output><input type="range" data-ep="${k}" min="${min}" max="${max}" step="${step}" value="${E[k]}"></label>`;
    return `<h3>${tr('Tenon de cette coupe', 'Pin of this cut')}</h3>
      <div class="pinedit">
        <label class="check pinchk"><input type="checkbox" data-ep="on" ${E.on ? 'checked' : ''}>${tr('Tenon d\'assemblage', 'Assembly pin')}</label>
        <div class="pinset" ${E.on ? '' : 'hidden'}>
          <div class="seg" role="group"><button type="button" data-eps="shape"${pr(E.shape, 'round')}>${tr('Rond', 'Round')}</button><button type="button" data-eps="shape"${pr(E.shape, 'key')}>${tr('Clé', 'Key')}</button></div>
          ${rng('d', tr('Diamètre', 'Diameter'), 0.6, 4, 0.1)}${rng('len', tr('Longueur', 'Length'), 0.6, 5, 0.1)}${rng('clear', tr('Jeu', 'Clearance'), 0, 0.4, 0.05)}
          <div class="seg" role="group"><button type="button" data-eps="male"${pr(E.male, 'cut')}>${tr('Sur la pièce', 'On the piece')}</button><button type="button" data-eps="male"${pr(E.male, 'rest')}>${tr('Sur le reste', 'On the rest')}</button></div>
        </div>
        <p class="cutinfo" id="editPinInfo"></p>
        <p class="muted small">${tr('Un seul réglage pour le tenon et son logement : les deux pièces sont refaites ensemble.', 'One setting for the pin and its socket: both pieces are rebuilt together.')}</p>
        <button type="button" class="wide primary-soft" id="editPinGo" ${samePin(E, pinOfOp(op)) ? 'disabled' : ''}>${tr('Appliquer (tenon + logement)', 'Apply (pin + socket)')}</button>
      </div>
      ${kidsHtml}
      <button type="button" class="wide" id="cutReset" title="${tr('Recolle la pièce sur ce dont elle a été coupée (les pièces coupées dedans repartent aussi)', 'Glues the piece back onto what it was cut from (pieces cut from it go too)')}">${tr('Annuler cette coupe', 'Undo this cut')}</button>`;
  }
  {
    const side = $('cutSideBody');
    const sync = () => {
      const op = cutOp(byId(S.edit?.id));
      if (!op) return;
      const go = $('editPinGo');
      if (go) go.disabled = samePin(S.edit.pin, pinOfOp(op));
      editPinViz();
    };
    side.addEventListener('input', e => {
      const k = e.target.dataset?.ep;
      if (!k || !S.edit) return;
      if (k === 'on') { S.edit.pin.on = e.target.checked; side.querySelector('.pinedit .pinset').hidden = !S.edit.pin.on; }
      else { S.edit.pin[k] = +e.target.value; const o = side.querySelector(`[data-epo="${k}"]`); if (o) o.textContent = `${S.edit.pin[k]} mm`; }
      sync();
    });
    side.addEventListener('pointerover', e => { if (S.edit && !S.edit.look && e.target.closest('.pinedit')) { S.edit.look = true; editPinViz(); } });
    side.addEventListener('pointerout', e => { if (S.edit?.look && e.target.closest('.pinedit') && !e.relatedTarget?.closest?.('.pinedit')) { S.edit.look = false; editPinViz(); } });
    side.addEventListener('click', e => {
      const b = e.target.closest('[data-eps], #editPinGo, #cutReset, [data-editkid]');
      if (!b || !S.session) return;
      if (b.dataset.editkid) {
        S.sel = b.dataset.editkid; outlines(); renderDash(); renderSide();
        if (S.edit) { S.edit.look = true; editPinViz(); }
        keepInView(byId(S.sel));
        return;
      }
      if (b.dataset.eps && S.edit) {
        S.edit.pin[b.dataset.eps] = b.dataset.v;
        b.parentElement.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
        sync();
      } else if (b.id === 'editPinGo' && S.edit) editCut(S.edit.id, S.edit.pin);
      else if (b.id === 'cutReset' && S.sel) resetCut(S.sel);
    });
  }

  // Dash des pièces (en bas).
  const thumbsOf = new WeakMap();
  let thumbQ = [];
  function renderDash() {
    if (!S.mode || !S.session) return;
    const row = $('pieceRow');
    row.innerHTML = pieces().map(p => {
      const d = dims(p), url = thumbsOf.get(p);
      const badge = p.origin === 'cut' ? (p.cut?.pin ? tr('coupe + tenon', 'cut + pin') : tr('coupe', 'cut')) : p.origin === 'solo' ? tr('seule', 'single') : tr('base', 'base');
      const excluded = S.session.exclude?.has(p.id);
      return `<button type="button" class="pcard${p.id === S.sel ? ' sel' : ''}${p.id === S.hover ? ' hover' : ''}${excluded ? ' off' : ''}" data-piece="${p.id}">
        <span class="pc-img">${url ? `<img src="${url}" alt="">` : '<i class="pc-wait"></i>'}<em class="pc-badge ${p.origin}">${esc(badge)}</em></span>
        <span class="pc-name" data-noi18n>${esc(p.name)}</span><span class="pc-sub">${nf(tris(p))} tris · ${d[1].toFixed(0)} mm</span></button>`;
    }).join('');
    $('pieceInfo').textContent = tr(`${pieces().length} pièce${pieces().length > 1 ? 's' : ''}`, `${pieces().length} piece${pieces().length > 1 ? 's' : ''}`);
    thumbQ = pieces().filter(p => !thumbsOf.has(p));
    if (thumbQ.length) requestAnimationFrame(nextThumb);
  }
  function nextThumb() {
    const p = thumbQ.shift();
    if (!p || !S.mode) return;
    if (!thumbsOf.has(p) && byId(p.id) === p) {
      const g = makeGroup(p);
      ctx.thumbs.setSize(120, 120);
      thumbsOf.set(p, ctx.thumbs.render(g, new THREE.Vector3(0.45, 0.25, 1), 1.05));
      const img = document.querySelector(`#pieceRow [data-piece="${p.id}"] .pc-img`);
      if (img) { const w = img.querySelector('.pc-wait'); if (w) w.outerHTML = `<img src="${thumbsOf.get(p)}" alt="">`; }
      if (S.mode === 'export') exp.thumb(p, thumbsOf.get(p));
    }
    if (thumbQ.length) setTimeout(() => requestAnimationFrame(nextThumb), 30);
  }
  const row = $('pieceRow');
  row.addEventListener('pointerover', e => { const b = e.target.closest('[data-piece]'); if (b) setHover(b.dataset.piece); });
  row.addEventListener('pointerleave', () => setHover(null));
  row.addEventListener('click', e => {
    const b = e.target.closest('[data-piece]');
    if (!b || e.target.closest('input')) return;
    S.sel = b.dataset.piece === S.sel ? null : b.dataset.piece;
    outlines(); renderDash(); renderSide();
    if (S.mode === 'export') exp.render();
  });
  row.addEventListener('dblclick', e => { const b = e.target.closest('[data-piece]'); if (b) focusPiece(b.dataset.piece); });
  row.addEventListener('contextmenu', e => {
    const b = e.target.closest('[data-piece]');
    if (!b) return;
    e.preventDefault();
    S.sel = b.dataset.piece; outlines(); renderDash(); renderSide();
    menu(e.clientX, e.clientY, b.dataset.piece);
  });

  function renderAll() {
    renderLeft(); renderSide(); renderDash();
    if (S.mode === 'export') exp.render();
    ctx.syncUndo?.();
  }

  // ------------------------------------------------------------------ événements des panneaux
  const foldCheck = () => { S.checkOpen = $('cutCheck').classList.contains('folded'); renderLeft(); };
  $('cutCheckHead').addEventListener('click', foldCheck);
  $('cutCheckHead').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); foldCheck(); } });
  $('cutJoints').addEventListener('click', e => { const j = e.target.closest('[data-joint]'); if (j && S.session) jointPlane(JOINTS.find(x => x.id === j.dataset.joint)); });
  $('cutJoints').addEventListener('pointerover', e => { const j = e.target.closest('[data-joint]'); $('cutJointName').textContent = j ? (J => tr(J.label, J.en))(JOINTS.find(x => x.id === j.dataset.joint)) : (S.plane ? S.plane.label : tr('Choisis une articulation', 'Pick a joint')); });
  $('cutR').addEventListener('input', e => { if (!S.plane) return; S.plane.r = +e.target.value; $('cutROut').textContent = `${mm(S.plane.r).toFixed(1)} mm`; planeVisual(); });
  $('cutOff').addEventListener('input', e => {
    const P = S.plane;
    if (!P) return;
    P.off = +e.target.value;
    P.o.copy(P.o0).addScaledVector(P.n, P.off);
    $('cutOffOut').textContent = `${mm(P.off).toFixed(1)} mm`;
    planeVisual();
  });
  $('cutFlip').addEventListener('click', () => { if (!S.plane) return; S.plane.n.negate(); planeVisual(true); });
  $('cutGo').addEventListener('click', doCut);
  $('cutCancel').addEventListener('click', clearPlane);
  const pinChanged = () => { keepPin(); if (S.plane && S.pin.on && !S.plane.pole) planeVisual(true); else planePinViz(); };
  $('pinOn').addEventListener('change', e => { S.pin.on = e.target.checked; renderLeft(); pinChanged(); });
  for (const k of ['d', 'len', 'clear']) $('pin_' + k).addEventListener('input', e => { S.pin[k] = +e.target.value; $('pin_' + k + 'Out').textContent = `${S.pin[k]} mm`; pinChanged(); });
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-pinshape], [data-pinmale], [data-ctool], #cutReconvert, #cutFocus, #cutDel, [data-solo], #cutToExport');
    if (!b || !S.mode) return;
    if (b.dataset.pinshape) { S.pin.shape = b.dataset.pinshape; renderLeft(); pinChanged(); }
    else if (b.dataset.pinmale) { S.pin.male = b.dataset.pinmale; renderLeft(); pinChanged(); }
    else if (b.dataset.ctool) setTool(b.dataset.ctool);
    else if (b.id === 'cutReconvert') reconvert();
    else if (b.id === 'cutToExport') ctx.setMode('export');
    else if (b.id === 'cutFocus') focusPiece(S.sel);
    else if (b.id === 'cutDel') { run({ t: 'del', piece: S.sel }); S.sel = null; renderAll(); }
    else if (b.dataset.solo != null) { const r = run({ t: 'solo', piece: S.sel, chunk: +b.dataset.solo }); if (r?.ok) { S.sel = r.id; renderAll(); keepInView(byId(r.id)); } }
  });
  document.addEventListener('change', e => { if (e.target.id === 'cutName' && S.sel && e.target.value.trim()) run({ t: 'rename', piece: S.sel, name: e.target.value.trim() }); });
  async function reconvert() {
    const s = S.session;
    const choice = await modal(`<h2>${tr('Reconvertir depuis le Builder', 'Convert again from the Builder')}</h2><p>${tr('La figurine du Builder est figée à nouveau (pose, briques et morphologie actuelles).', 'The Builder figure is frozen again (current pose, bricks and body type).')}</p>`,
      [{ label: tr('Reconvertir et rejouer les coupes', 'Convert and replay the cuts'), value: 'replay', primary: true }, { label: tr('Repartir de zéro', 'Start over'), value: 'fresh' }, { label: tr('Annuler', 'Cancel'), value: null }]);
    if (!choice) { closeModal(); return; }
    clearPlane();
    await convert({ cleanIt: true, replay: choice === 'replay' ? s.ops : null });
  }
  function setTool(t) {
    S.tool = t;
    if (t === 'move' || t === 'rotate') { vp.gizmo.setMode(t === 'move' ? 'translate' : 'rotate'); if (S.plane) vp.gizmo.attach(S.plane.g); }
    renderLeft();
  }

  // ------------------------------------------------------------------ modes
  const exp = createExportMode({
    ctx, root, objs, S, pieces, byId, pieceBox, tris, dims, makeGroup, thumbsOf, outlines, renderDash,
    toggleExclude: id => { const s = S.session; s.exclude ||= new Set(); if (s.exclude.has(id)) s.exclude.delete(id); else s.exclude.add(id); renderDash(); exp.render(); },
  });

  async function enter(mode) {
    const was = S.mode;
    S.mode = mode;
    document.body.dataset.print = mode;
    ctx.figure.visible = false;
    if (!root.parent) vp.scene.add(root);
    if (!was) { vp.gizmo.detach(); }
    if (!S.session || S.session.sig !== ctx.signature()) {
      root.visible = false;
      const ok = await ensureSession();
      if (!ok) { leave(); ctx.setMode('build'); return; }
    }
    root.visible = true;
    if (mode === 'export') { clearPlane(); hidePinViz(); S.hover = null; showPreview(null); outlines(); exp.enter(); } else { exp.leave(); for (const p of pieces()) placeGroup(p, 1); }
    syncScene();
    renderAll();
    // Export : vue plongeante sur le plateau ; retour au Cutter : vue de face de trois quarts
    if (mode !== was) vp.frameObject(root, mode === 'export' ? new THREE.Vector3(0.35, 1.05, 1) : was === 'export' ? new THREE.Vector3(0.55, 0.25, 1) : null);
  }
  function leave() {
    if (!S.mode) return;
    clearPlane();
    hidePinViz();
    exp.leave();
    setHover(null);
    S.mode = null;
    delete document.body.dataset.print;
    root.removeFromParent();
    ctx.figure.visible = true;
    $('cutMenu').hidden = true;
  }
  function update() {
    if (!S.mode || !S.session) return;
    const now = performance.now(), t = now / 1000;
    if (S.mode === 'cut') {
      // Une pièce coupée reste sur l'axe de sa coupe (la normale du plan, l'axe du tenon) : elle s'écarte de sa
      // pièce mère le long de cette droite et « respire » doucement sur la même droite, sans tourner.
      const at = new Map();
      const posOf = p => {
        if (at.has(p.id)) return at.get(p.id);
        const par = byId(p.parent), F = floatOf(p), base = par ? floatOf(par) : new THREE.Vector3();
        let k = 1;
        if (p.born) { const a = Math.min(1, (now - p.born) / 750); k = a >= 1 ? 1 : 1 + 2.2 * (a - 1) ** 3 + 1.2 * (a - 1) ** 2; if (a >= 1) p.born = 0; }
        const g = objs.get(p.id), ph = g?.userData.phase || 0;
        const off = F.clone().sub(base).multiplyScalar(k * (1 + (p.cut ? 0.06 * Math.sin(t * 1.3 + ph) : 0)));
        const v = (par && par.float ? posOf(par) : base.clone()).add(off);
        if (!p.cut && p.float) v.y += Math.sin(t * 1.3 + ph) * S.session.height * 0.004;
        at.set(p.id, v);
        return v;
      };
      for (const p of pieces()) {
        const g = objs.get(p.id);
        if (!g || !p.float) continue;
        g.position.copy(posOf(p));
        g.rotation.set(0, 0, 0);
      }
      // aperçu : la pièce fantôme fait l'aller-retour entre sa place de flottaison et son emplacement
      if (preview.g && preview.piece) {
        const p = preview.piece, F = floatOf(p);
        const cyc = ((now - preview.t0) / 1600) % 1;
        const a = cyc < 0.6 ? cyc / 0.6 : 1;
        const e = a < 0.5 ? 4 * a ** 3 : 1 - (-2 * a + 2) ** 3 / 2;
        preview.plug.position.copy(F).lerp(preview.home, e);
        plugMat.opacity = cyc < 0.6 ? 0.5 : 0.5 * (1 - (cyc - 0.6) / 0.4);
      }
    } else exp.update(t);
  }
  function onKey(e) {
    if (!S.mode) return false;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return true; }
    if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); return true; }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (S.mode === 'export') { if (k === 'f') { if (S.sel) focusPiece(S.sel); else vp.frameObject(root); return true; } return false; }
    if (k === 'c') { setTool('cut'); return true; }
    if (k === 'q') { setTool('select'); return true; }
    if (k === 'w' || k === 'e') { setTool(k === 'w' ? 'move' : 'rotate'); return true; }
    if (k === 'enter' && S.plane) { doCut(); return true; }
    if (k === 'escape') { if (S.plane) clearPlane(); else { S.sel = null; outlines(); renderDash(); renderSide(); } return true; }
    if (k === 'f') { if (S.plane) vp.focusAt(S.plane.g.position.clone(), root); else if (S.sel) focusPiece(S.sel); else vp.frameObject(root); return true; }
    if ((k === 'delete' || k === 'backspace') && S.sel && pieces().length > 1) { run({ t: 'del', piece: S.sel }); S.sel = null; renderAll(); return true; }
    return false;
  }
  function refresh() {
    for (const g of objs.values()) g.traverse(m => { if (m.isMesh && m.userData.kind === 'surf') { const p = byId(m.userData.piece); const c = p?.chunks[m.userData.chunk]; if (c) m.material = vp.material(tagOf(c)); } });
  }

  // Schéma des articulations : l'ork en T-pose vu de face (js/cutter/orkmap.js).
  {
    const M = ORK_MAP;
    $('cutJoints').style.aspectRatio = `${M.w} / ${M.h}`;
    $('cutJoints').innerHTML = `<svg viewBox="0 0 ${M.w} ${M.h}" aria-hidden="true"><path class="sil" d="${M.sil}"/><path class="shd" d="${M.shd}"/><path class="hil" d="${M.hil}"/></svg>` +
      JOINTS.map(j => { const [x, y] = M.joints[j.id]; return `<button type="button" data-joint="${j.id}" style="left:${(x / M.w * 100).toFixed(1)}%;top:${(y / M.h * 100).toFixed(1)}%" aria-label="${esc(tr(j.label, j.en))}" title="${esc(tr(j.label, j.en))}"></button>`; }).join('');
  }

  return {
    enter, leave, update, onKey, refresh, undo, redo, state: S,
    focus() { if (S.plane && S.mode === 'cut') vp.focusAt(S.plane.g.position.clone(), root); else if (S.sel) focusPiece(S.sel); else vp.frameObject(root); },
    get active() { return !!S.mode; },
    get canUndo() { return !!S.session?.hist.length; },
    get canRedo() { return !!S.session?.fut.length; },
  };
}
