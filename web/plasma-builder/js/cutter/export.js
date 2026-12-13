// Espace EXPORT : toutes les pièces préparées dans le Cutter, posées sur un plateau, et les options d'export STL
// (un fichier par pièce ou tout combiné, dossier, sous-dossier, décimation, orientation, binaire / ASCII).
// Dossier : API File System Access (app Windows et Chrome) ; sinon un ZIP téléchargé.
import * as THREE from 'three';
import { MeshoptSimplifier } from '../vendor/meshopt_simplifier.module.js';
import { makeZip, saveFile } from '../io.js';
import { TAG, clean } from './geom.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tr = (fr, en) => (window.tr ? window.tr(fr, en) : fr);
const nf = v => Math.round(v).toLocaleString(window.plasmaLang === 'fr' ? 'fr-FR' : 'en-US');
const OPT_KEY = 'plasmaork.export.v1';
const safe = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'piece';

// ------------------------------------------------------------------------------------------------ géométrie d'export
// Une pièce = ses chunks fusionnés ; décimation meshoptimizer en gardant les faces de coupe et les tenons intacts.
async function exportGeometry(p, ratio) {
  let nv = 0, nt = 0;
  for (const c of p.chunks) { nv += c.pos.length / 3; nt += c.idx.length / 3; }
  const pos = new Float32Array(nv * 3), idx = new Uint32Array(nt * 3), lock = new Uint8Array(nv);
  let ov = 0, ot = 0;
  for (const c of p.chunks) {
    pos.set(c.pos, ov * 3);
    for (let t = 0; t < c.idx.length / 3; t++) {
      for (let k = 0; k < 3; k++) {
        const v = c.idx[t * 3 + k] + ov;
        idx[(ot + t) * 3 + k] = v;
        if (c.tag[t] !== TAG.SURF) lock[v] = 1;
      }
    }
    ov += c.pos.length / 3; ot += c.idx.length / 3;
  }
  if (ratio >= 0.999) return { pos, idx };
  await MeshoptSimplifier.ready;
  MeshoptSimplifier.useExperimentalFeatures = true;
  const target = Math.max(12, Math.floor(idx.length / 3 * ratio)) * 3;
  const [out] = MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, new Float32Array(nv), 1, [0], lock, target, 0.05, []);
  // la décimation laisse des paires de faces opposées (membranes) : on les retire, sans boucher de trou
  const { chunk } = clean({ pos, idx: out, tag: new Uint8Array(out.length / 3) }, { fillHoles: false });
  return { pos: chunk.pos, idx: chunk.idx };
}

// STL binaire ou ASCII (positions déjà en mm, Z vers le haut).
function stl(pos, idx, name, ascii) {
  const nt = idx.length / 3;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  if (ascii) {
    const out = [`solid ${name}`];
    for (let t = 0; t < nt; t++) {
      a.fromArray(pos, idx[t * 3] * 3); b.fromArray(pos, idx[t * 3 + 1] * 3); c.fromArray(pos, idx[t * 3 + 2] * 3);
      n.subVectors(c, b).cross(a.clone().sub(b)).normalize();
      out.push(` facet normal ${n.x.toExponential(5)} ${n.y.toExponential(5)} ${n.z.toExponential(5)}`, '  outer loop',
        `   vertex ${a.x.toFixed(5)} ${a.y.toFixed(5)} ${a.z.toFixed(5)}`, `   vertex ${b.x.toFixed(5)} ${b.y.toFixed(5)} ${b.z.toFixed(5)}`, `   vertex ${c.x.toFixed(5)} ${c.y.toFixed(5)} ${c.z.toFixed(5)}`,
        '  endloop', ' endfacet');
    }
    out.push(`endsolid ${name}`);
    return new TextEncoder().encode(out.join('\n'));
  }
  const buf = new ArrayBuffer(84 + nt * 50), dv = new DataView(buf);
  const head = new TextEncoder().encode(('Plasma Orks Builder ' + name).slice(0, 79));
  new Uint8Array(buf, 0, 80).set(head);
  dv.setUint32(80, nt, true);
  let o = 84;
  for (let t = 0; t < nt; t++) {
    a.fromArray(pos, idx[t * 3] * 3); b.fromArray(pos, idx[t * 3 + 1] * 3); c.fromArray(pos, idx[t * 3 + 2] * 3);
    n.subVectors(c, b).cross(a.clone().sub(b)).normalize();
    for (const v of [n, a, b, c]) { dv.setFloat32(o, v.x, true); dv.setFloat32(o + 4, v.y, true); dv.setFloat32(o + 8, v.z, true); o += 12; }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Uint8Array(buf);
}

export function createExportMode(api) {
  const { ctx, root, objs, S, pieces, byId, tris, dims, makeGroup, thumbsOf, outlines, renderDash, toggleExclude } = api;
  const opt = { files: 'each', sub: true, prefix: '', ratio: 1, orient: 'figure', format: 'bin' };
  try { Object.assign(opt, JSON.parse(localStorage.getItem(OPT_KEY) || '{}')); } catch { /* défaut */ }
  const keep = () => { try { const { prefix, ...o } = opt; void prefix; localStorage.setItem(OPT_KEY, JSON.stringify(o)); } catch { /* ignoré */ } };
  let dir = null;                 // dossier choisi (FileSystemDirectoryHandle), pour cette session
  let active = false, busy = false;
  const place = new Map();        // piece -> { q, at (position du groupe), size (mm) }
  const user = new Map();         // piece id -> { rot (Quaternion en plus de l'orientation), x, z (centre au sol) } : posée à la main
  const plate = new THREE.Group();
  plate.userData.helper = true;
  const footCache = new WeakMap();
  const canPickDir = typeof window.showDirectoryPicker === 'function';

  // Décimation : calculée à la demande (« Calculer »), comparée avant / après dans la vue, réutilisée à l'export.
  const dec = { ratio: null, geo: new Map(), view: 'after', wire: false, busy: false, hold: false };
  const wireMat = new THREE.MeshBasicMaterial({ color: 0x15171b, wireframe: true, transparent: true, opacity: 0.6 });
  const wires = new Map();        // mesh -> sa surcouche fil de fer
  const decOf = p => { const e = dec.geo.get(p.id); return e && e.piece === p && dec.ratio != null ? e : null; };
  const decFresh = () => dec.ratio != null && Math.abs(dec.ratio - opt.ratio) < 1e-6;
  function applyView() {
    const after = active && (dec.view === 'after') !== dec.hold;
    for (const p of pieces()) {
      const g = objs.get(p.id);
      if (!g) continue;
      const e = active ? decOf(p) : null;
      if (e && !e.mesh) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(e.pos, 3));
        geo.setIndex(new THREE.BufferAttribute(e.idx, 1));
        geo.computeVertexNormals();
        e.mesh = new THREE.Mesh(geo, ctx.vp.material(p.chunks[0]?.mat || 'skin'));
        e.mesh.castShadow = e.mesh.receiveShadow = true;
        e.mesh.userData.dec = true;
      }
      if (e && e.mesh.parent !== g) g.add(e.mesh);
      const showDec = !!e && after;
      for (const m of g.children) {
        if (!m.isMesh || m.userData.wire) continue;
        const vis = m.userData.dec ? showDec : !showDec;
        m.visible = vis;
        let w = wires.get(m);
        if (dec.wire && active && vis && !w) { w = new THREE.Mesh(m.geometry, wireMat); w.userData = { wire: true, helper: true }; w.renderOrder = 5; m.add(w); wires.set(m, w); }
        if (w) w.visible = dec.wire && active && vis;
      }
    }
  }
  function dropDec() {
    for (const e of dec.geo.values()) { e.mesh?.removeFromParent(); e.mesh?.geometry.dispose(); }
    dec.geo.clear(); dec.ratio = null;
  }
  async function computeDec() {
    if (dec.busy || busy) return;
    const list = pieces();
    if (opt.ratio >= 0.999) { dropDec(); applyView(); render(); return; }
    dec.busy = true;
    const btn = $('decGo');
    try {
      dropDec();
      for (let i = 0; i < list.length; i++) {
        btn.textContent = tr(`Calcul… ${i + 1} / ${list.length}`, `Computing… ${i + 1} / ${list.length}`);
        await new Promise(r => setTimeout(r, 0));
        const p = list[i], g = await exportGeometry(p, opt.ratio);
        dec.geo.set(p.id, { piece: p, pos: g.pos, idx: g.idx, tris: g.idx.length / 3 });
      }
      dec.ratio = opt.ratio; dec.view = 'after';
      ctx.toast(tr('Décimation calculée : compare Avant / Après, active le fil de fer', 'Decimation computed: compare Before / After, turn on wireframe'));
    } catch (err) { console.error(err); ctx.toast(tr('Décimation impossible : ', 'Decimation failed: ') + (err.message || err)); }
    finally { dec.busy = false; applyView(); render(); }
  }

  const excluded = p => !!S.session.exclude?.has(p.id);
  const upm = () => S.session.upm;
  const prefix = () => opt.prefix || ctx.projectName();

  // Orientation d'impression : comme sur la figurine, ou face de coupe posée sur le plateau.
  function quatOf(p) {
    if (opt.orient === 'cut' && p.cut?.n) return new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...p.cut.n).negate(), new THREE.Vector3(0, -1, 0));
    return new THREE.Quaternion();
  }
  // Boîte exacte de la pièce une fois tournée (sommets), gardée en cache par orientation.
  function footprint(p, q) {
    const key = q.toArray().map(v => v.toFixed(4)).join();
    let m = footCache.get(p);
    if (!m) footCache.set(p, m = new Map());
    if (m.has(key)) return m.get(key);
    const b = new THREE.Box3(), v = new THREE.Vector3();
    for (const c of p.chunks) for (let i = 0; i < c.pos.length; i += 3) b.expandByPoint(v.set(c.pos[i], c.pos[i + 1], c.pos[i + 2]).applyQuaternion(q));
    m.set(key, b);
    return b;
  }
  // Rangement sur le plateau : rangées, des plus grandes aux plus petites, 4 mm d'écart.
  function layout() {
    const list = pieces();
    const gap = 4 * upm();
    const items = list.map(p => { const q = quatOf(p), b = footprint(p, q); return { p, q, b, w: b.max.x - b.min.x, d: b.max.z - b.min.z }; });
    const area = items.reduce((s, it) => s + (it.w + gap) * (it.d + gap), 0);
    const rowW = Math.max(Math.sqrt(area) * 1.35, ...items.map(it => it.w));
    items.sort((x, y) => y.d - x.d || y.w - x.w);
    let x = 0, z = 0, rowD = 0, maxX = 0;
    for (const it of items) {
      if (x > 0 && x + it.w > rowW) { x = 0; z += rowD + gap; rowD = 0; }
      it.x = x; it.z = z;
      x += it.w + gap; rowD = Math.max(rowD, it.d); maxX = Math.max(maxX, x - gap);
    }
    const W = maxX, D = z + rowD;
    for (const k of [...user.keys()]) if (!byId(k)) user.delete(k);
    for (const it of items) {
      const u = user.get(it.p.id);
      if (u) { placeUser(it.p); continue; }
      const at = new THREE.Vector3(it.x - W / 2 - it.b.min.x, -it.b.min.y, it.z - D / 2 - it.b.min.z);
      setPlace(it.p, it.q, it.b, at);
    }
    fitPlate();
  }
  function setPlace(p, q, b, at) {
    place.set(p, { q, at, size: [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z].map(v => v / upm()) });
    const g = objs.get(p.id);
    if (g) { g.quaternion.copy(q); g.position.copy(at); }
  }
  // pièce posée à la main : orientation choisie, posée au sol, centrée sur (x, z)
  function placeUser(p) {
    const u = user.get(p.id), q = u.rot.clone().multiply(quatOf(p)), b = footprint(p, q);
    setPlace(p, q, b, new THREE.Vector3(u.x - (b.min.x + b.max.x) / 2, -b.min.y, u.z - (b.min.z + b.max.z) / 2));
  }
  // centre au sol d'une pièce telle qu'elle est posée
  function centerOf(p) {
    const pl = place.get(p), b = footprint(p, pl.q);
    return new THREE.Vector2(pl.at.x + (b.min.x + b.max.x) / 2, pl.at.z + (b.min.z + b.max.z) / 2);
  }
  function userOf(p) {
    let u = user.get(p.id);
    if (!u) { const c = centerOf(p); u = { rot: new THREE.Quaternion(), x: c.x, y: 0, z: c.y }; user.set(p.id, u); }
    return u;
  }
  // le plateau couvre toutes les pièces (marge 6 mm)
  function fitPlate() {
    const bb = new THREE.Box3();
    for (const p of pieces()) { const pl = place.get(p); if (pl) bb.union(footprint(p, pl.q).clone().translate(pl.at)); }
    if (bb.isEmpty()) return;
    const m = 6 * upm();
    buildPlate(bb.max.x - bb.min.x + m, bb.max.z - bb.min.z + m);
    plate.position.set((bb.min.x + bb.max.x) / 2, 0, (bb.min.z + bb.max.z) / 2);
  }
  // tourner (axe vertical) ou basculer (axe X de la vue) une pièce posée
  function turn(p, axis, deg) {
    const u = userOf(p);
    u.rot.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, THREE.MathUtils.degToRad(deg)));
    placeUser(p); fitPlate(); render();
  }
  function tipAxis() {
    // axe horizontal le plus proche de la droite de l'écran : la pièce bascule « vers » la caméra
    const r = new THREE.Vector3(1, 0, 0).applyQuaternion(ctx.vp.camera.quaternion);
    r.y = 0;
    return Math.abs(r.x) > Math.abs(r.z) ? new THREE.Vector3(Math.sign(r.x) || 1, 0, 0) : new THREE.Vector3(0, 0, Math.sign(r.z) || 1);
  }
  function buildPlate(W, D) {
    plate.clear();
    const r = Math.min(W, D) * 0.04;
    const sh = new THREE.Shape();
    sh.moveTo(-W / 2 + r, -D / 2); sh.lineTo(W / 2 - r, -D / 2); sh.quadraticCurveTo(W / 2, -D / 2, W / 2, -D / 2 + r);
    sh.lineTo(W / 2, D / 2 - r); sh.quadraticCurveTo(W / 2, D / 2, W / 2 - r, D / 2); sh.lineTo(-W / 2 + r, D / 2);
    sh.quadraticCurveTo(-W / 2, D / 2, -W / 2, D / 2 - r); sh.lineTo(-W / 2, -D / 2 + r); sh.quadraticCurveTo(-W / 2, -D / 2, -W / 2 + r, -D / 2);
    const geo = new THREE.ShapeGeometry(sh, 6);
    geo.rotateX(-Math.PI / 2);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x2b2e35, roughness: 0.85, metalness: 0.1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    m.receiveShadow = true;
    m.position.y = -0.0005 * S.session.height;
    m.userData = { helper: true, noExport: true };
    plate.add(m);
    // quadrillage tous les 10 mm
    const step = 10 * upm(), segs = [];
    for (let x = -Math.floor(W / 2 / step) * step; x <= W / 2; x += step) segs.push(x, 0, -D / 2, x, 0, D / 2);
    for (let z = -Math.floor(D / 2 / step) * step; z <= D / 2; z += step) segs.push(-W / 2, 0, z, W / 2, 0, z);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3));
    const lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x4a4e57, transparent: true, opacity: 0.5 }));
    lines.position.y = 0.0002 * S.session.height;
    lines.userData.helper = true;
    plate.add(lines);
    plate.userData.size = [W / upm(), D / upm()];
  }

  // ------------------------------------------------------------------ panneaux
  function estTris(p) { const e = decFresh() && decOf(p); return e ? e.tris : Math.round(tris(p) * (opt.ratio >= 0.999 ? 1 : opt.ratio)); }
  function render() {
    if (!active || !S.session) return;
    const list = pieces(), on = list.filter(p => !excluded(p));
    $('expList').innerHTML = list.map(p => {
      const pl = place.get(p), sz = pl ? pl.size : dims(p), url = thumbsOf.get(p);
      return `<li class="${p.id === S.sel ? 'sel' : ''}${excluded(p) ? ' off' : ''}" data-epiece="${p.id}">
        <label class="echk" title="${tr('Exporter cette pièce', 'Export this piece')}"><input type="checkbox" data-incl="${p.id}" ${excluded(p) ? '' : 'checked'}></label>
        <span class="ethumb">${url ? `<img src="${url}" alt="">` : ''}</span>
        <span class="einfo"><b data-noi18n>${esc(p.name)}</b><small>${sz.map(v => v.toFixed(1)).join(' × ')} mm · ${opt.ratio < 0.999 ? `${nf(tris(p))} → ` : ''}${nf(estTris(p))} tris</small><small class="efile" data-noi18n>${esc(fileName(p))}</small></span>
        ${p.id === S.sel ? `<span class="etools">
          <button type="button" class="small-btn" data-eturn="yaw" data-deg="45" title="${tr('Tourner de 45° (Maj + glisser dans la vue : rotation libre)', 'Turn by 45° (Shift + drag in the view: free rotation)')}">↺ 45°</button>
          <button type="button" class="small-btn" data-eturn="yaw" data-deg="-45" title="${tr('Tourner de −45°', 'Turn by −45°')}">↻ 45°</button>
          <button type="button" class="small-btn" data-eturn="tip" data-deg="90" title="${tr('Basculer d\'un quart de tour (vers la caméra)', 'Tip over by a quarter turn (toward the camera)')}">${tr('Basculer', 'Tip over')}</button>
          ${user.has(p.id) ? `<button type="button" class="small-btn" data-eturn="reset" title="${tr('Revenir à l\'orientation et à la place automatiques', 'Back to the automatic orientation and place')}">${tr('Auto', 'Auto')}</button>` : ''}
        </span>` : ''}</li>`;
    }).join('');
    const t = on.reduce((s, p) => s + estTris(p), 0);
    const nFiles = opt.files === 'each' ? on.length : (on.length ? 1 : 0);
    const bytes = opt.format === 'bin' ? 84 * nFiles + t * 50 : t * 260;
    $('expSummary').innerHTML = `<b>${nFiles}</b> ${tr(nFiles > 1 ? 'fichiers' : 'fichier', nFiles > 1 ? 'files' : 'file')} · <b>${nf(t)}</b> triangles · ~${(bytes / 1048576).toFixed(1)} ${tr('Mo', 'MB')}`;
    $('expCount').textContent = `${on.length} / ${list.length}`;
    document.querySelectorAll('[data-eopt]').forEach(b => b.setAttribute('aria-pressed', String(opt[b.dataset.eopt] === b.dataset.v)));
    $('expSub').checked = opt.sub;
    if (document.activeElement !== $('expPrefix')) $('expPrefix').value = prefix();
    $('expRatio').value = Math.round(opt.ratio * 100);
    $('expRatioOut').textContent = opt.ratio >= 0.999 ? tr('aucune', 'none') : `${Math.round(opt.ratio * 100)} %`;
    renderDec(list);
    $('expDirName').textContent = dir ? dir.name + (opt.sub ? '\\' + safe(prefix()) : '') : (canPickDir ? tr('Aucun dossier choisi : ZIP téléchargé', 'No folder chosen: ZIP download') : tr('ZIP téléchargé (dossiers non disponibles ici)', 'ZIP download (folders not available here)'));
    $('expDirBtn').hidden = !canPickDir;
    $('expGo').disabled = !on.length || busy;
    const ps = plate.userData.size;
    $('expPlate').textContent = ps ? tr(`Plateau : ${ps[0].toFixed(0)} × ${ps[1].toFixed(0)} mm`, `Plate: ${ps[0].toFixed(0)} × ${ps[1].toFixed(0)} mm`) : '';
    $('expArrange').hidden = !user.size;
    for (const p of list) { const g = objs.get(p.id); if (g) g.visible = !excluded(p); }
    applyView();
  }
  function renderDec(list) {
    const none = opt.ratio >= 0.999, has = dec.ratio != null, fresh = decFresh();
    const st = $('decState'), btn = $('decGo');
    st.className = 'dec-state ' + (none ? '' : fresh ? 'ok' : has ? 'warn' : '');
    st.textContent = none ? tr('désactivée', 'off') : fresh ? tr('calculée', 'computed') : has ? tr('réglage changé', 'setting changed') : tr('à calculer', 'not computed');
    $('decCard').classList.toggle('on', !none);
    if (!dec.busy) { btn.textContent = has && !fresh ? tr(`Recalculer à ${Math.round(opt.ratio * 100)} %`, `Recompute at ${Math.round(opt.ratio * 100)} %`) : tr('Calculer la décimation', 'Compute the decimation'); }
    btn.disabled = none || dec.busy || fresh;
    $('decView').hidden = !has;
    document.querySelectorAll('[data-decview]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.decview === dec.view)));
    $('decWire').checked = dec.wire;
    if (has) {
      let a = 0, b = 0;
      for (const p of list) { const e = decOf(p); if (e) { a += tris(p); b += e.tris; } }
      $('decStat').innerHTML = tr(`<b>${nf(a)}</b> → <b>${nf(b)}</b> triangles (${Math.round(dec.ratio * 100)} %)${fresh ? '' : ' · ancien réglage'}`, `<b>${nf(a)}</b> → <b>${nf(b)}</b> triangles (${Math.round(dec.ratio * 100)} %)${fresh ? '' : ' · previous setting'}`);
    } else $('decStat').textContent = none ? '' : tr('Calcule pour voir le résultat dans la vue avant d\'exporter.', 'Compute to see the result in the view before exporting.');
  }
  function fileName(p) {
    if (opt.files === 'merged') return safe(prefix()) + '.stl';
    const used = new Map();
    for (const q of pieces()) {
      if (excluded(q)) continue;
      const base = `${safe(prefix())}_${safe(q.name)}`, n = (used.get(base) || 0) + 1;
      used.set(base, n);
      if (q === p) return base + (n > 1 ? '_' + n : '') + '.stl';
    }
    return `${safe(prefix())}_${safe(p.name)}.stl`;
  }
  function thumb(p, url) {
    const li = document.querySelector(`#expList [data-epiece="${p.id}"] .ethumb`);
    if (li && !li.querySelector('img')) li.innerHTML = `<img src="${url}" alt="">`;
  }

  // ------------------------------------------------------------------ export
  async function run() {
    if (busy) return;
    const list = pieces().filter(p => !excluded(p));
    if (!list.length) return;
    busy = true;
    const bar = $('expProgress');
    bar.hidden = false;
    const step = (k, n, msg) => { bar.querySelector('i').style.width = (k / n * 100).toFixed(0) + '%'; bar.querySelector('span').textContent = msg; };
    render();
    try {
      const mmK = 1 / upm(), ascii = opt.format === 'ascii';
      const parts = [];
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        step(i, list.length + 1, tr(`Prépare « ${p.name} »…`, `Preparing "${p.name}"…`));
        await new Promise(r => setTimeout(r, 0));
        const e = decFresh() && decOf(p);
        const { pos, idx } = e ? e : await exportGeometry(p, opt.ratio);
        const pl = place.get(p), q = pl?.q || new THREE.Quaternion(), at = pl?.at || new THREE.Vector3();
        // pose sur le plateau (Y haut), puis mm et Z vers le haut : (x, y, z) -> (x, -z, y)
        const out = new Float32Array(pos.length), v = new THREE.Vector3();
        for (let k = 0; k < pos.length; k += 3) {
          v.set(pos[k], pos[k + 1], pos[k + 2]).applyQuaternion(q);
          if (opt.files === 'merged') v.add(at); else v.y += at.y;
          out[k] = v.x * mmK; out[k + 1] = -v.z * mmK; out[k + 2] = v.y * mmK;
        }
        parts.push({ p, pos: out, idx });
      }
      step(list.length, list.length + 1, tr('Écriture des fichiers…', 'Writing files…'));
      const files = [];
      if (opt.files === 'merged') {
        let nv = 0, nt = 0;
        for (const x of parts) { nv += x.pos.length / 3; nt += x.idx.length / 3; }
        const P = new Float32Array(nv * 3), I = new Uint32Array(nt * 3);
        let ov = 0, ot = 0;
        for (const x of parts) { P.set(x.pos, ov * 3); for (let k = 0; k < x.idx.length; k++) I[ot * 3 + k] = x.idx[k] + ov; ov += x.pos.length / 3; ot += x.idx.length / 3; }
        files.push({ name: fileName(list[0]), data: stl(P, I, prefix(), ascii), tris: nt });
      } else {
        for (const x of parts) {
          // chaque pièce centrée sur le plateau, posée à z = 0
          let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity, mnz = Infinity;
          for (let k = 0; k < x.pos.length; k += 3) { mnx = Math.min(mnx, x.pos[k]); mxx = Math.max(mxx, x.pos[k]); mny = Math.min(mny, x.pos[k + 1]); mxy = Math.max(mxy, x.pos[k + 1]); mnz = Math.min(mnz, x.pos[k + 2]); }
          const cx = (mnx + mxx) / 2, cy = (mny + mxy) / 2;
          for (let k = 0; k < x.pos.length; k += 3) { x.pos[k] -= cx; x.pos[k + 1] -= cy; x.pos[k + 2] -= mnz; }
          files.push({ name: fileName(x.p), data: stl(x.pos, x.idx, x.p.name, ascii), tris: x.idx.length / 3 });
        }
      }
      const sub = opt.sub ? safe(prefix()) : null;
      let where;
      if (dir) {
        let target = dir;
        if ((await dir.queryPermission?.({ mode: 'readwrite' })) === 'prompt') await dir.requestPermission({ mode: 'readwrite' });
        if (sub) target = await dir.getDirectoryHandle(sub, { create: true });
        for (const f of files) {
          const fh = await target.getFileHandle(f.name, { create: true });
          const w = await fh.createWritable();
          await w.write(f.data); await w.close();
        }
        where = dir.name + (sub ? '\\' + sub : '');
      } else {
        const zipFiles = files.map(f => ({ name: (sub ? sub + '/' : '') + f.name, data: f.data }));
        if (files.length === 1 && !sub) await saveFile(files[0].name, files[0].data);
        else await saveFile(safe(prefix()) + '_STL.zip', makeZip(zipFiles));
        where = tr('téléchargements', 'downloads');
      }
      const tot = files.reduce((s, f) => s + f.tris, 0);
      step(1, 1, tr(`${files.length} STL exporté${files.length > 1 ? 's' : ''} · ${nf(tot)} triangles → ${where}`, `${files.length} STL exported · ${nf(tot)} triangles → ${where}`));
      ctx.toast(tr(`${files.length} STL exporté${files.length > 1 ? 's' : ''} dans ${where}`, `${files.length} STL exported to ${where}`));
    } catch (err) {
      console.error(err);
      if (err?.name === 'AbortError') { bar.hidden = true; }
      else { step(0, 1, tr('Export impossible : ', 'Export failed: ') + (err.message || err)); ctx.toast(tr('Export impossible : ', 'Export failed: ') + (err.message || err)); }
    } finally { busy = false; render(); }
  }

  // ------------------------------------------------------------------ événements
  document.addEventListener('click', async e => {
    if (!active) return;
    const b = e.target.closest('[data-eopt], #expDirBtn, #expGo, #expBack');
    if (!b) return;
    if (b.dataset.eopt) { opt[b.dataset.eopt] = b.dataset.v; keep(); if (b.dataset.eopt === 'orient') { user.clear(); layout(); } render(); }
    else if (b.id === 'expDirBtn') {
      try { dir = await window.showDirectoryPicker({ id: 'plasma-stl', mode: 'readwrite' }); } catch (err) { if (err?.name !== 'AbortError') ctx.toast(tr('Dossier non disponible : ', 'Folder not available: ') + err.message); }
      render();
    } else if (b.id === 'expGo') run();
    else if (b.id === 'expBack') ctx.setMode('cut');
  });
  $('expList').addEventListener('change', e => { const c = e.target.closest('[data-incl]'); if (c) toggleExclude(c.dataset.incl); });
  $('expList').addEventListener('click', e => {
    const t = e.target.closest('[data-eturn]');
    if (t) {
      const p = byId(S.sel);
      if (!p) return;
      if (t.dataset.eturn === 'reset') { user.delete(p.id); layout(); render(); return; }
      turn(p, t.dataset.eturn === 'yaw' ? new THREE.Vector3(0, 1, 0) : tipAxis(), +t.dataset.deg);
      return;
    }
    const li = e.target.closest('[data-epiece]');
    if (!li || e.target.closest('.echk')) return;
    S.sel = li.dataset.epiece === S.sel ? null : li.dataset.epiece;
    outlines(); renderDash(); render();
  });
  $('expArrange').addEventListener('click', () => { user.clear(); layout(); render(); });

  // Glisser une pièce sur le plateau (Maj : la tourner). Alt reste la navigation.
  const canvas = ctx.vp.canvas, ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  let drag = null;
  function rayAt(e) {
    const r = canvas.getBoundingClientRect();
    ndc.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
    ray.setFromCamera(ndc, ctx.vp.camera);
    return ray;
  }
  function groundAt(e) {
    const r = rayAt(e).ray.clone();
    root.updateMatrixWorld();
    r.applyMatrix4(root.matrixWorld.clone().invert());
    return r.intersectPlane(ground, new THREE.Vector3());
  }
  canvas.addEventListener('pointerdown', e => {
    if (!active || busy || dec.busy || e.button !== 0 || ctx.vp.navBlocks(e) || ctx.vp.gizmo?.dragging) return;
    const meshes = [];
    for (const p of pieces()) { const g = objs.get(p.id); if (g?.visible) g.traverse(m => { if (m.isMesh && m.visible && !m.userData.wire) meshes.push(m); }); }
    const h = rayAt(e).intersectObjects(meshes, false)[0];
    let o = h?.object, pid = null;
    while (o && !pid) { for (const [id, g] of objs) if (g === o) pid = id; o = o.parent; }
    const p = byId(pid), at = p && groundAt(e);
    if (!p || !at || !place.get(p)) return;
    ctx.vp.controls.enabled = false;
    const c = centerOf(p);
    drag = { p, rot: e.shiftKey, x0: e.clientX, y0: e.clientY, grab: new THREE.Vector2(c.x - at.x, c.y - at.z), q0: null, moved: false };
    S.sel = p.id; outlines(); renderDash(); render();
    canvas.setPointerCapture?.(e.pointerId);
    canvas.style.cursor = drag.rot ? 'ew-resize' : 'grabbing';
  }, true);
  canvas.addEventListener('pointermove', e => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
    const u = userOf(drag.p);
    if (!drag.q0) drag.q0 = u.rot.clone();
    if (drag.rot) {
      const deg = Math.round((e.clientX - drag.x0) * 0.6 / 5) * 5;
      u.rot.copy(drag.q0).premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(deg)));
    } else {
      const at = groundAt(e);
      if (!at) return;
      u.x = at.x + drag.grab.x; u.z = at.z + drag.grab.y;
    }
    drag.moved = true;
    placeUser(drag.p);
  });
  const endDrag = () => {
    if (!drag) return;
    ctx.vp.controls.enabled = true;
    canvas.style.cursor = '';
    drag = null;
    fitPlate(); render();
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  $('expSub').addEventListener('change', e => { opt.sub = e.target.checked; keep(); render(); });
  $('expPrefix').addEventListener('input', e => { opt.prefix = e.target.value.trim(); render(); });
  $('expRatio').addEventListener('input', e => { opt.ratio = Math.max(0.05, +e.target.value / 100); keep(); render(); });
  $('decGo').addEventListener('click', () => computeDec());
  $('decWire').addEventListener('change', e => { dec.wire = e.target.checked; applyView(); });
  document.addEventListener('click', e => { const b = e.target.closest('[data-decview]'); if (b && active) { dec.view = b.dataset.decview; applyView(); render(); } });
  // D maintenue : bascule avant / après le temps de l'appui
  addEventListener('keydown', e => { if (!active || e.repeat || e.key.toLowerCase() !== 'd' || e.target.closest?.('input, textarea') || dec.ratio == null) return; dec.hold = true; applyView(); });
  addEventListener('keyup', e => { if (e.key.toLowerCase() === 'd' && dec.hold) { dec.hold = false; applyView(); } });

  return {
    enter() { active = true; if (!plate.parent) root.add(plate); layout(); render(); },
    leave() { active = false; dec.hold = false; plate.removeFromParent(); applyView(); for (const g of objs.values()) g.visible = true; },
    layout() { if (active) { layout(); render(); } },
    render, thumb,
    update() { /* plateau immobile */ },
  };
}
