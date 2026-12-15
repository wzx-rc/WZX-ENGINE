// Miroir de la scène three.js du viewport vers le rendu natif (PlasmaView.exe : moteur vp3d de WZX ENGINE, DirectX 12).
// three.js garde la scène, la sélection à la souris et les aides (gizmo, contrôleurs, grille, pièce en main) ; le natif
// dessine les surfaces sous la page. Chaque image, on envoie seulement ce qui a changé :
// - maillages fixes : une fois par géométrie (positions, normales, UV, indices) ;
// - maillages skinnés ou morphés (l'ork) : calculés ici sur le CPU (morph puis skin, comme three.js) et renvoyés quand
//   la pose change, au plus ~15 fois par seconde ; le moteur refait ses BLAS une fois la pose immobile ;
// - matériaux (couleur, rugosité, métal, vernis, émission, texture de base) et textures (octets du fichier, ou pixels) ;
// - objets (maillage, matériau, position / rotation / échelle du monde), caméra, cadre de la figurine, sélection.
// Une surface est pour le natif si c'est un mesh à matériau éclairé (Standard, Physical, Lambert, Phong) qui n'est pas
// une aide (userData.helper) ; le reste (lignes, matériaux Basic, aides) reste dessiné par three.js.
import * as THREE from 'three';

const BAKE_MS = 66;                 // pose : au plus une mise à jour tous les 66 ms par maillage
const TEX_MAX = 4096;

export const isLit = m => !!m && (m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshToonMaterial);
// Une surface du natif (sinon three.js la dessine, avec les aides).
export function isNativeSurface(o) {
  if (!o.isMesh || o.isInstancedMesh || o.userData.helper || o.userData.rasterOnly) return false;
  const m = o.material;
  return Array.isArray(m) ? m.length > 0 && m.every(isLit) : isLit(m);
}

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const _box = new THREE.Box3(), _b2 = new THREE.Box3();

// Attribut en Float32Array simple (les attributs entrelacés ou normalisés sont recopiés une fois).
const plainCache = new WeakMap();
function plain(attr) {
  if (!attr) return null;
  if (!attr.isInterleavedBufferAttribute && attr.array instanceof Float32Array && !attr.normalized) return attr.array;
  let c = plainCache.get(attr);
  if (c && c.version === attr.version) return c.a;
  const n = attr.count, k = attr.itemSize, a = new Float32Array(n * k);
  for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) a[i * k + j] = attr.getComponent ? attr.getComponent(i, j) : [attr.getX, attr.getY, attr.getZ, attr.getW][j].call(attr, i);
  plainCache.set(attr, { version: attr.version, a });
  return a;
}
function indicesOf(geo, group) {
  const idx = geo.index;
  const start = group ? group.start : 0;
  const total = idx ? idx.count : geo.attributes.position.count;
  const count = group ? Math.min(group.count, total - start) : total;
  const out = new Uint32Array(Math.max(0, count - (count % 3)));
  if (idx) { const a = idx.array; for (let i = 0; i < out.length; i++) out[i] = a[start + i]; }
  else for (let i = 0; i < out.length; i++) out[i] = start + i;
  return out;
}
const geoVersion = g => {
  let v = g.index ? g.index.version : 0;
  for (const k of ['position', 'normal', 'uv']) if (g.attributes[k]) v = v * 31 + g.attributes[k].version + 1;
  return v;
};
const hasMorph = o => !!(o.morphTargetInfluences && o.geometry.morphAttributes.position && o.morphTargetInfluences.some(x => x));
const dynamicMesh = o => o.isSkinnedMesh || hasMorph(o);

// Positions et normales de la pose courante (espace local du mesh), comme le shader de three.js : morph puis skin.
function bake(o, out) {
  const g = o.geometry, n = g.attributes.position.count;
  const P = plain(g.attributes.position), N = plain(g.attributes.normal);
  const pos = out.pos.length === n * 3 ? out.pos : (out.pos = new Float32Array(n * 3));
  const nrm = out.nrm.length === n * 3 ? out.nrm : (out.nrm = new Float32Array(n * 3));
  pos.set(P);
  if (N) nrm.set(N); else nrm.fill(0);
  const infl = o.morphTargetInfluences, mp = g.morphAttributes.position, mn = g.morphAttributes.normal;
  if (infl && mp) {
    const rel = g.morphTargetsRelative;
    for (let t = 0; t < mp.length; t++) {
      const w = infl[t];
      if (!w) continue;
      const D = plain(mp[t]), DN = mn && N ? plain(mn[t]) : null;
      if (rel) { for (let i = 0; i < n * 3; i++) pos[i] += w * D[i]; if (DN) for (let i = 0; i < n * 3; i++) nrm[i] += w * DN[i]; }
      else { for (let i = 0; i < n * 3; i++) pos[i] += w * (D[i] - P[i]); if (DN) for (let i = 0; i < n * 3; i++) nrm[i] += w * (DN[i] - N[i]); }
    }
  }
  if (o.isSkinnedMesh) {
    const sk = o.skeleton;
    sk.update();
    const bm = sk.boneMatrices, nb = sk.bones.length;
    // matrice de chaque os ramenée dans l'espace du mesh : bindInverse * os * bind (affine, 12 valeurs)
    const C = out.C && out.C.length === nb * 12 ? out.C : (out.C = new Float32Array(nb * 12));
    const bind = o.bindMatrix, bindInv = o.bindMatrixInverse;
    for (let b = 0; b < nb; b++) {
      _m.fromArray(bm, b * 16).premultiply(bindInv).multiply(bind);
      const e = _m.elements, c = b * 12;
      C[c] = e[0]; C[c + 1] = e[4]; C[c + 2] = e[8]; C[c + 3] = e[12];
      C[c + 4] = e[1]; C[c + 5] = e[5]; C[c + 6] = e[9]; C[c + 7] = e[13];
      C[c + 8] = e[2]; C[c + 9] = e[6]; C[c + 10] = e[10]; C[c + 11] = e[14];
    }
    const SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
    const si = SI.isInterleavedBufferAttribute ? plain(SI) : SI.array, sw = plain(SW);
    for (let i = 0; i < n; i++) {
      const i3 = i * 3, i4 = i * 4;
      let m0 = 0, m1 = 0, m2 = 0, m3 = 0, m4 = 0, m5 = 0, m6 = 0, m7 = 0, m8 = 0, m9 = 0, m10 = 0, m11 = 0;
      for (let k = 0; k < 4; k++) {
        const w = sw[i4 + k];
        if (!w) continue;
        const c = si[i4 + k] * 12;
        m0 += w * C[c]; m1 += w * C[c + 1]; m2 += w * C[c + 2]; m3 += w * C[c + 3];
        m4 += w * C[c + 4]; m5 += w * C[c + 5]; m6 += w * C[c + 6]; m7 += w * C[c + 7];
        m8 += w * C[c + 8]; m9 += w * C[c + 9]; m10 += w * C[c + 10]; m11 += w * C[c + 11];
      }
      const x = pos[i3], y = pos[i3 + 1], z = pos[i3 + 2];
      pos[i3] = m0 * x + m1 * y + m2 * z + m3;
      pos[i3 + 1] = m4 * x + m5 * y + m6 * z + m7;
      pos[i3 + 2] = m8 * x + m9 * y + m10 * z + m11;
      const a = nrm[i3], b = nrm[i3 + 1], d = nrm[i3 + 2];
      const nx = m0 * a + m1 * b + m2 * d, ny = m4 * a + m5 * b + m6 * d, nz = m8 * a + m9 * b + m10 * d;
      const l = Math.hypot(nx, ny, nz) || 1;
      nrm[i3] = nx / l; nrm[i3 + 1] = ny / l; nrm[i3 + 2] = nz / l;
    }
  }
  // boîte de la pose (espace local), pour le cadre de la figurine
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < n * 3; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  out.box.min.set(x0, y0, z0); out.box.max.set(x1, y1, z1);
}

// Signature de la pose d'un mesh dynamique (os + influences des morphs) : rien à recalculer si elle ne bouge pas.
function poseSig(o) {
  let s = 0;
  if (o.isSkinnedMesh) {
    o.skeleton.update();
    const a = o.skeleton.boneMatrices;
    for (let i = 0; i < a.length; i++) s += a[i] * ((i % 17) + 1);
    s += o.bindMatrix.elements[12] * 3.1 + o.bindMatrix.elements[13] * 5.3;
  }
  if (o.morphTargetInfluences) o.morphTargetInfluences.forEach((w, i) => { s += w * (i + 7.7); });
  return s;
}

function packMesh(pos, nrm, uv, idx) {
  const v = pos.length / 3;
  const bytes = v * 12 + (nrm ? v * 12 : 0) + (uv ? v * 8 : 0) + idx.length * 4;
  const buf = new ArrayBuffer(bytes), f = new Float32Array(buf, 0, (bytes - idx.length * 4) / 4);
  let o = 0;
  f.set(pos, o); o += pos.length;
  if (nrm) { f.set(nrm, o); o += nrm.length; }
  if (uv) { f.set(uv, o); o += uv.length; }
  new Uint32Array(buf, o * 4, idx.length).set(idx);
  return new Uint8Array(buf);
}

const lin = c => [c.r, c.g, c.b];        // les couleurs three.js sont déjà linéaires
const near = (a, b, e = 1e-5) => a && b && a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= e);

export class NativeSync {
  constructor(api, vp) {
    this.api = api;
    this.vp = vp;
    this.meshes = new Map();      // id -> { refs, version, dyn }
    this.mats = new Map();        // id -> signature envoyée
    this.texs = new Map();        // id -> 'loading' | 'ok' | 'error'
    this.objs = new Map();        // id -> { mesh, material, p, q, s, visible, ghost, owner }
    this.dyn = new Map();         // id de mesh dynamique -> { sig, at, pos, nrm, box, C, sent }
    this.cam = null;
    this.sel = '';
    this.bounds = null;
    this.rect = '';
    this.shown = null;
    this.frameNo = 0;
  }

  send(head, payload) { this.api.send(head, payload); }

  // Tout renvoyer (le natif a redémarré ou la page revient).
  reset() {
    this.send({ cmd: 'reset' });
    this.meshes.clear(); this.mats.clear(); this.texs.clear(); this.objs.clear(); this.dyn.clear();
    this.cam = null; this.sel = ''; this.bounds = null; this.rect = ''; this.shown = null;
  }

  // Emplacement du viewport dans la fenêtre (pixels physiques), caché si l'élément n'est pas visible.
  syncRect(el) {
    const r = el.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    const vis = r.width > 2 && r.height > 2 && !document.hidden;
    if (vis !== this.shown) { this.shown = vis; this.send({ cmd: 'show', on: vis }); }
    const k = [Math.round(r.left * d), Math.round(r.top * d), Math.round(r.width * d), Math.round(r.height * d)];
    const key = k.join();
    if (key !== this.rect) { this.rect = key; this.send({ cmd: 'rect', x: k[0], y: k[1], w: k[2], h: k[3] }); }
  }

  syncCamera(camera, target) {
    const c = [camera.position.x, camera.position.y, camera.position.z, target.x, target.y, target.z, camera.fov];
    if (this.cam && near(this.cam, c, 1e-6)) return;
    this.cam = c;
    this.send({ cmd: 'camera', pos: c.slice(0, 3), target: c.slice(3, 6), fov: c[6] });
  }

  texture(t) {
    const id = 't:' + t.uuid + ':' + t.version;
    const st = this.texs.get(id);
    if (st) return st === 'ok' ? id : null;
    const img = t.image;
    if (!img || (img.width || img.videoWidth || 0) === 0) return null;
    this.texs.set(id, 'loading');
    const head = { cmd: 'texture', id, flipY: !!t.flipY, max: TEX_MAX };
    const done = ok => { this.texs.set(id, ok ? 'ok' : 'error'); };
    const src = img.currentSrc || img.src;
    const viaPixels = async () => {
      // pixels bruts (ImageBitmap des GLB, canvas…), réduits à 2048 de côté
      const w0 = img.width, h0 = img.height, k = Math.min(1, 2048 / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
      const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
      g.drawImage(img, 0, 0, w, h);
      const px = g.getImageData(0, 0, w, h).data;
      this.send({ ...head, raw: true, w, h }, new Uint8Array(px.buffer, px.byteOffset, px.byteLength));
    };
    (async () => {
      if (src && typeof src === 'string' && !src.startsWith('blob:')) {
        try {
          const r = await fetch(src);
          if (!r.ok) throw new Error(r.status);
          this.send(head, new Uint8Array(await r.arrayBuffer()));
          return done(true);
        } catch { /* on passe par les pixels */ }
      }
      await viaPixels();
      done(true);
    })().catch(err => { console.warn('texture native', err); done(false); });
    return null;
  }

  material(m) {
    const id = 'm:' + m.uuid;
    const map = m.map && m.map.image ? this.texture(m.map) : null;
    const pbr = m.isMeshStandardMaterial;
    const e = m.emissive ? lin(m.emissive).map(x => x * (m.emissiveIntensity ?? 1)) : [0, 0, 0];
    const head = {
      cmd: 'material', id,
      color: lin(m.color || new THREE.Color(0.5, 0.5, 0.5)),
      rough: pbr ? m.roughness : m.isMeshPhongMaterial ? Math.sqrt(2 / ((m.shininess || 30) + 2)) : 0.9,
      metal: pbr ? m.metalness : 0,
      spec: m.isMeshPhysicalMaterial ? 0.5 * (m.specularIntensity ?? 1) : 0.5,
      coat: m.isMeshPhysicalMaterial ? m.clearcoat : 0,
      coatRough: m.isMeshPhysicalMaterial ? m.clearcoatRoughness : 0.05,
      emissive: e, emissiveStrength: e.some(x => x > 0) ? 1 : 0,
      tex: map || '',
    };
    const sig = JSON.stringify(head);
    if (this.mats.get(id) !== sig) { this.mats.set(id, sig); this.send(head); }
    return id;
  }

  // Maillage fixe d'une géométrie (un par groupe si le mesh a plusieurs matériaux).
  staticMesh(geo, gi) {
    const id = 'g:' + geo.uuid + (gi >= 0 ? '#' + gi : '');
    const ver = geoVersion(geo);
    const cur = this.meshes.get(id);
    if (cur && cur.version === ver) return id;
    const pos = plain(geo.attributes.position), nrm = plain(geo.attributes.normal), uv = plain(geo.attributes.uv);
    const idx = indicesOf(geo, gi >= 0 ? geo.groups[gi] : null);
    if (!pos || !idx.length) return null;
    this.send({ cmd: 'mesh', id, v: pos.length / 3, i: idx.length, n: !!nrm, uv: !!uv }, packMesh(pos, nrm, uv, idx));
    this.meshes.set(id, { refs: cur ? cur.refs : 0, version: ver, dyn: false });
    return id;
  }

  // Maillage dynamique (skin / morph) d'un objet : envoyé entier la première fois, puis ses sommets quand la pose change.
  dynamicMesh(o, gi, now) {
    const id = 'd:' + o.uuid + (gi >= 0 ? '#' + gi : '');
    let d = this.dyn.get(id);
    const ver = geoVersion(o.geometry);
    if (!d || d.version !== ver) {
      d = { sig: NaN, at: -1e9, pos: new Float32Array(0), nrm: new Float32Array(0), box: new THREE.Box3(), C: null, version: ver, sent: false };
      this.dyn.set(id, d);
    }
    const sig = poseSig(o);
    if (sig !== d.sig && (now - d.at >= BAKE_MS || !d.sent)) {
      // les groupes d'un même mesh partagent la pose : un seul calcul
      const twin = gi > 0 ? this.dyn.get('d:' + o.uuid + '#0') : null;
      if (twin && twin.sig === sig) { d.pos = twin.pos; d.nrm = twin.nrm; d.box.copy(twin.box); }
      else bake(o, d);
      d.sig = sig; d.at = now;
      const v = d.pos.length / 3;
      if (!d.sent) {
        const uv = plain(o.geometry.attributes.uv), idx = indicesOf(o.geometry, gi >= 0 ? o.geometry.groups[gi] : null);
        this.send({ cmd: 'mesh', id, v, i: idx.length, n: true, uv: !!uv }, packMesh(d.pos, d.nrm, uv, idx));
        d.sent = true;
        const cur = this.meshes.get(id);
        this.meshes.set(id, { refs: cur ? cur.refs : 0, version: ver, dyn: true });
      } else {
        const buf = new Float32Array(v * 6);
        buf.set(d.pos, 0); buf.set(d.nrm, v * 3);
        this.send({ cmd: 'verts', id, v, n: true }, new Uint8Array(buf.buffer));
      }
    }
    return { id, box: d.box };
  }

  // Une image : la scène entière est parcourue, seuls les changements partent.
  sync(scene, opts = {}) {
    const now = performance.now();
    this.frameNo++;
    const seen = new Set();
    const selected = [];
    let wire = false, changed = false;
    const box = new THREE.Box3();
    scene.updateMatrixWorld();
    scene.traverseVisible(o => {
      if (!isNativeSurface(o)) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const groups = Array.isArray(o.material) && o.geometry.groups.length ? o.geometry.groups : null;
      const dyn = dynamicMesh(o);
      o.matrixWorld.decompose(_p, _q, _s);
      const p = [_p.x, _p.y, _p.z], q = [_q.x, _q.y, _q.z, _q.w], s = [_s.x, _s.y, _s.z];
      const parts = groups ? groups.map((g, i) => [i, mats[g.materialIndex]]).filter(x => x[1]) : [[-1, mats[0]]];
      for (const [gi, mat] of parts) {
        if (mat.wireframe) wire = true;
        let meshId, local;
        if (dyn) { const r = this.dynamicMesh(o, gi, now); meshId = r.id; local = r.box; }
        else {
          meshId = this.staticMesh(o.geometry, gi);
          if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
          local = o.geometry.boundingBox;
        }
        if (!meshId) continue;
        const id = 'o:' + o.uuid + (gi >= 0 ? '#' + gi : '');
        seen.add(id);
        const materialId = this.material(mat);
        const ghost = !!(mat.transparent && mat.opacity < 0.95);
        const cur = this.objs.get(id);
        if (!cur || cur.mesh !== meshId || cur.material !== materialId || !cur.visible || cur.ghost !== ghost || !near(cur.p, p) || !near(cur.q, q) || !near(cur.s, s)) {
          if (cur && cur.mesh !== meshId) this.unref(cur.mesh);
          if (!cur || cur.mesh !== meshId) this.meshes.get(meshId).refs++;
          this.objs.set(id, { mesh: meshId, material: materialId, p, q, s, visible: true, ghost, owner: o });
          this.send({ cmd: 'object', id, mesh: meshId, material: materialId, p, q, s, visible: true, ghost });
          changed = true;
        }
        if (o.userData.outline) selected.push(id);
        if (local && !local.isEmpty()) box.union(_b2.copy(local).applyMatrix4(o.matrixWorld));
      }
    });
    // objets disparus : cachés s'ils sont encore dans la scène (changement de LOD, masqués), sinon retirés
    for (const [id, cur] of this.objs) {
      if (seen.has(id)) continue;
      let o = cur.owner, inScene = false;
      while (o) { if (o === scene) { inScene = true; break; } o = o.parent; }
      if (inScene && isNativeSurface(cur.owner)) {
        if (cur.visible) { cur.visible = false; this.send({ cmd: 'object', id, visible: false }); changed = true; }
      } else {
        this.objs.delete(id);
        this.send({ cmd: 'remove', id });
        this.unref(cur.mesh);
        changed = true;
      }
    }
    const sel = selected.join('|');
    if (sel !== this.sel) { this.sel = sel; this.send({ cmd: 'select', ids: selected }); }
    // cadre de la figurine : sol, cyclo et LookDev balls se placent dessus
    if (!box.isEmpty()) {
      const floorY = opts.floorY ?? box.min.y;
      const b = [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z, floorY];
      const h = Math.max(box.max.y - box.min.y, 1e-3);
      if (!this.bounds || !near(this.bounds, b, h * 0.01)) {
        this.bounds = b;
        this.send({ cmd: 'bounds', min: b.slice(0, 3), max: b.slice(3, 6), floorY });
      }
    }
    this.wire = wire;
    return changed;
  }

  unref(meshId) {
    const m = this.meshes.get(meshId);
    if (!m) return;
    if (--m.refs > 0) return;
    this.meshes.delete(meshId);
    this.dyn.delete(meshId);
    this.send({ cmd: 'dropMesh', id: meshId });
  }
}
