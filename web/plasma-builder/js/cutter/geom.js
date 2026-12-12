// Géométrie du Cutter : meshes solides figés (soudés, indexés), vérification, nettoyage, coupe par un plan limité
// à un disque, bouchons de coupe fermés et tenons d'assemblage. Aucune dépendance au reste de l'app.
//
// Un « chunk » = un mesh solide d'une source (corps, tête, une brique…) :
//   { pos: Float32Array (x, y, z), idx: Uint32Array (a, b, c), tag: Uint8Array (par triangle : 0 surface, 1 face de
//     coupe, 2 tenon / logement) }
// Tout est en unités de la scène ; les tailles en mm passent par upm (unités par mm).
import * as THREE from 'three';

export const TAG = { SURF: 0, CAP: 1, PIN: 2 };

// ------------------------------------------------------------------------------------------------ outils
function bbox(pos) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) { const v = pos[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  }
  return { mn, mx, size: Math.max(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) || 1 };
}
export function chunkBox(c) { const b = bbox(c.pos); return new THREE.Box3(new THREE.Vector3(...b.mn), new THREE.Vector3(...b.mx)); }

// Union-find sur des sommets.
function uf(n) {
  const p = new Int32Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  const find = x => { while (p[x] !== x) { p[x] = p[p[x]]; x = p[x]; } return x; };
  const join = (a, b) => { a = find(a); b = find(b); if (a !== b) p[a < b ? b : a] = a < b ? a : b; };
  return { find, join };
}

// Garde seulement les sommets utilisés (et les renumérote).
function compact(pos, tris, tags) {
  const nv = pos.length / 3, map = new Int32Array(nv).fill(-1);
  let n = 0;
  for (let i = 0; i < tris.length; i++) if (map[tris[i]] < 0) map[tris[i]] = n++;
  const P = new Float32Array(n * 3), I = new Uint32Array(tris.length);
  for (let v = 0; v < nv; v++) { const m = map[v]; if (m >= 0) { P[m * 3] = pos[v * 3]; P[m * 3 + 1] = pos[v * 3 + 1]; P[m * 3 + 2] = pos[v * 3 + 2]; } }
  for (let i = 0; i < tris.length; i++) I[i] = map[tris[i]];
  return { pos: P, idx: I, tag: Uint8Array.from(tags) };
}

// ------------------------------------------------------------------------------------------------ soudure
// Fusionne les sommets confondus (coutures d'UV et de normales des GLB) et retire les triangles écrasés.
export function weld(pos, idx) {
  const b = bbox(pos), q = 100000 / b.size, K = 131072, nv = pos.length / 3;
  const map = new Map(), remap = new Uint32Array(nv), out = [];
  for (let i = 0; i < nv; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const key = Math.round((x - b.mn[0]) * q) + Math.round((y - b.mn[1]) * q) * K + Math.round((z - b.mn[2]) * q) * K * K;
    let j = map.get(key);
    if (j === undefined) { j = out.length / 3; map.set(key, j); out.push(x, y, z); }
    remap[i] = j;
  }
  const tris = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = remap[idx[t]], c = remap[idx[t + 1]], d = remap[idx[t + 2]];
    if (a !== c && c !== d && a !== d) tris.push(a, c, d);
  }
  return compact(new Float32Array(out), tris, new Uint8Array(tris.length / 3));
}

// ------------------------------------------------------------------------------------------------ vérification
// Arêtes non orientées triées : comptage en un seul tri.
function edgeKeys(idx, nv) {
  const nt = idx.length / 3, k = new Float64Array(nt * 3);
  for (let t = 0; t < nt; t++) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t * 3 + e], b = idx[t * 3 + (e + 1) % 3];
      k[t * 3 + e] = a < b ? a * nv + b : b * nv + a;
    }
  }
  return k;
}

// Rapport : triangles, coques, bords ouverts, arêtes non-manifold, trous (boucles de bord).
export function analyze(c) {
  const nv = c.pos.length / 3, nt = c.idx.length / 3;
  const k = edgeKeys(c.idx, nv).sort();
  let open = 0, nonManifold = 0;
  for (let i = 0; i < k.length;) {
    let j = i + 1;
    while (j < k.length && k[j] === k[i]) j++;
    const n = j - i;
    if (n === 1) open++; else if (n > 2) nonManifold++;
    i = j;
  }
  const u = uf(nv);
  for (let t = 0; t < c.idx.length; t += 3) { u.join(c.idx[t], c.idx[t + 1]); u.join(c.idx[t], c.idx[t + 2]); }
  const roots = new Set();
  for (let t = 0; t < c.idx.length; t += 3) roots.add(u.find(c.idx[t]));
  return { tris: nt, verts: nv, shells: roots.size, open, nonManifold, holes: open ? boundaryLoops(c).length : 0 };
}

// Boucles de bord orientées comme les triangles voisins (a → b).
function boundaryLoops(c) {
  const nv = c.pos.length / 3, idx = c.idx, cnt = new Map();
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + (e + 1) % 3], key = a < b ? a * nv + b : b * nv + a;
      cnt.set(key, (cnt.get(key) || 0) + 1);
    }
  }
  const next = new Map(), bad = new Set();
  for (let t = 0; t < idx.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + (e + 1) % 3], key = a < b ? a * nv + b : b * nv + a;
      if (cnt.get(key) !== 1) continue;
      if (next.has(a)) bad.add(a); else next.set(a, b);
    }
  }
  const loops = [], seen = new Set();
  for (const s of next.keys()) {
    if (seen.has(s)) continue;
    const loop = [];
    let v = s, ok = true;
    while (!seen.has(v)) {
      seen.add(v); loop.push(v);
      if (bad.has(v)) ok = false;
      const n = next.get(v);
      if (n === undefined) { ok = false; break; }
      v = n;
    }
    if (ok && v === s && loop.length >= 3) loops.push(loop);
  }
  return loops;
}

// ------------------------------------------------------------------------------------------------ nettoyage
// - triangles d'aire nulle ;
// - faces en double : une paire de sens opposés est une membrane sans volume (les deux partent), une paire de même
//   sens n'en garde qu'une ;
// - trous (bords ouverts fermés en boucle, ex. orbites, cou) bouchés en éventail si fillHoles.
export function clean(c, { fillHoles = true, maxHole = 4000 } = {}) {
  const nv = c.pos.length / 3, P = c.pos, I = c.idx, nt = I.length / 3, size = bbox(P).size;
  const minA2 = (size * 1e-7) ** 4;
  const keep = new Uint8Array(nt).fill(1);
  let degenerate = 0, dupes = 0, filled = 0;
  for (let t = 0; t < nt; t++) {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, d = I[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[d] - P[a], vy = P[d + 1] - P[a + 1], vz = P[d + 2] - P[a + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz <= minA2) { keep[t] = 0; degenerate++; }
  }
  // tri par triplet trié (min·nv + mid, puis max) ; parité = sens par rapport à l'ordre trié
  const kAB = new Float64Array(nt), kC = new Uint32Array(nt), par = new Uint8Array(nt);
  for (let t = 0; t < nt; t++) {
    let a = I[t * 3], b = I[t * 3 + 1], d = I[t * 3 + 2], p = 0;
    if (a > b) { [a, b] = [b, a]; p ^= 1; }
    if (b > d) { [b, d] = [d, b]; p ^= 1; }
    if (a > b) { [a, b] = [b, a]; p ^= 1; }
    kAB[t] = a * nv + b; kC[t] = d; par[t] = p;
  }
  const order = new Uint32Array(nt);
  for (let t = 0; t < nt; t++) order[t] = t;
  order.sort((x, y) => (kAB[x] - kAB[y]) || (kC[x] - kC[y]));
  for (let i = 0; i < nt;) {
    let j = i + 1;
    while (j < nt && kAB[order[j]] === kAB[order[i]] && kC[order[j]] === kC[order[i]]) j++;
    if (j - i > 1) {
      const even = [], odd = [];
      for (let m = i; m < j; m++) { const t = order[m]; if (keep[t]) (par[t] ? odd : even).push(t); }
      // les paires opposées s'annulent, puis il reste au plus une face
      while (even.length && odd.length) { keep[even.pop()] = 0; keep[odd.pop()] = 0; dupes += 2; }
      const rest = even.length ? even : odd;
      while (rest.length > 1) { keep[rest.pop()] = 0; dupes++; }
    }
    i = j;
  }
  const tris = [], tags = [];
  for (let t = 0; t < nt; t++) if (keep[t]) { tris.push(I[t * 3], I[t * 3 + 1], I[t * 3 + 2]); tags.push(c.tag[t]); }
  let out = { pos: P, idx: Uint32Array.from(tris), tag: Uint8Array.from(tags) };
  if (fillHoles) {
    const loops = boundaryLoops(out).filter(l => l.length <= maxHole);
    if (loops.length) {
      const pos = Array.from(P), T = Array.from(out.idx), G = Array.from(out.tag);
      for (const l of loops) {
        let x = 0, y = 0, z = 0;
        for (const v of l) { x += P[v * 3]; y += P[v * 3 + 1]; z += P[v * 3 + 2]; }
        const ci = pos.length / 3;
        pos.push(x / l.length, y / l.length, z / l.length);
        for (let i = 0; i < l.length; i++) { T.push(l[(i + 1) % l.length], l[i], ci); G.push(TAG.SURF); }
        filled++;
      }
      out = { pos: new Float32Array(pos), idx: Uint32Array.from(T), tag: Uint8Array.from(G) };
    }
  }
  out = compact(out.pos, out.idx, out.tag);
  return { chunk: out, stats: { degenerate, dupes, filled } };
}

// ------------------------------------------------------------------------------------------------ plan
// Repère 2D du plan : u, v avec u × v = n.
export function planeBasis(n) {
  const a = Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(a, n).normalize();
  const v = new THREE.Vector3().crossVectors(n, u);
  return { u, v };
}
const EPS = 1e-9;
function distances(pos, o, n) {
  const nv = pos.length / 3, d = new Float64Array(nv);
  for (let i = 0; i < nv; i++) {
    let s = (pos[i * 3] - o.x) * n.x + (pos[i * 3 + 1] - o.y) * n.y + (pos[i * 3 + 2] - o.z) * n.z;
    if (Math.abs(s) < EPS) s = EPS;   // un sommet sur le plan compte du côté +
    d[i] = s;
  }
  return d;
}

// Contours du plan dans le disque (aperçu de la coupe) : liste de polylignes 3D [x, y, z, …].
export function sliceContours(chunks, o, n, R) {
  const out = [], R2 = R * R;
  for (const c of chunks) {
    const P = c.pos, I = c.idx, nv = P.length / 3, d = distances(P, o, n), seg = [];
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t], b = I[t + 1], e = I[t + 2];
      const sa = d[a] > 0, sb = d[b] > 0, se = d[e] > 0;
      if (sa === sb && sb === se) continue;
      const pts = [];
      for (const [u, v] of [[a, b], [b, e], [e, a]]) {
        if ((d[u] > 0) === (d[v] > 0)) continue;
        const k = d[u] / (d[u] - d[v]);
        pts.push(P[u * 3] + (P[v * 3] - P[u * 3]) * k, P[u * 3 + 1] + (P[v * 3 + 1] - P[u * 3 + 1]) * k, P[u * 3 + 2] + (P[v * 3 + 2] - P[u * 3 + 2]) * k);
      }
      const dx0 = pts[0] - o.x, dy0 = pts[1] - o.y, dz0 = pts[2] - o.z, dx1 = pts[3] - o.x, dy1 = pts[4] - o.y, dz1 = pts[5] - o.z;
      if (Math.min(dx0 * dx0 + dy0 * dy0 + dz0 * dz0, dx1 * dx1 + dy1 * dy1 + dz1 * dz1) > R2) continue;
      seg.push(...pts);
    }
    if (seg.length) out.push(new Float32Array(seg));
    void nv;
  }
  return out;
}

// Rayon du disque pour une coupe automatique à une articulation : le contour fermé qui entoure le point o
// (ou le plus proche), agrandi de 25 %. Sans contour : rayon par défaut. Retourne { r, enclosed, gap }.
export function autoRadius(chunks, o, n, fallback) {
  let best = null;
  const { u, v } = planeBasis(n);
  for (const c of chunks) {
    for (const loop of planeLoops(c, distances(c.pos, o, n), o, n, Infinity).loops) {
      const pts = loop.pts;
      let inside = false, dmin = Infinity, dmax = 0;
      const P2 = [];
      for (let i = 0; i < pts.length; i += 3) {
        const x = pts[i] - o.x, y = pts[i + 1] - o.y, z = pts[i + 2] - o.z;
        P2.push(x * u.x + y * u.y + z * u.z, x * v.x + y * v.y + z * v.z);
        const r = Math.hypot(x, y, z);
        dmin = Math.min(dmin, r); dmax = Math.max(dmax, r);
      }
      for (let i = 0, j = P2.length / 2 - 1; i < P2.length / 2; j = i++) {
        const xi = P2[i * 2], yi = P2[i * 2 + 1], xj = P2[j * 2], yj = P2[j * 2 + 1];
        if ((yi > 0) !== (yj > 0) && 0 < (xj - xi) * (0 - yi) / (yj - yi) + xi) inside = !inside;
      }
      const score = inside ? -1 / (dmax + 1e-9) : dmin;   // un contour qui entoure o passe devant
      if (!best || score < best.score) best = { score, r: dmax, enclosed: inside, gap: inside ? 0 : dmin };
    }
  }
  return best ? { r: best.r * 1.25, enclosed: best.enclosed, gap: best.gap } : { r: fallback, enclosed: false, gap: Infinity };
}

// Boucles de coupe d'un chunk (non découpé) : utile pour l'aperçu et le rayon automatique.
function planeLoops(c, d, o, n, R) {
  const P = c.pos, I = c.idx, nv = P.length / 3, R2 = R * R;
  const next = new Map(), pt = new Map();
  const ept = (u, w) => {
    const key = u < w ? u * nv + w : w * nv + u;
    if (!pt.has(key)) {
      const k = d[u] / (d[u] - d[w]);
      pt.set(key, [P[u * 3] + (P[w * 3] - P[u * 3]) * k, P[u * 3 + 1] + (P[w * 3 + 1] - P[u * 3 + 1]) * k, P[u * 3 + 2] + (P[w * 3 + 2] - P[u * 3 + 2]) * k]);
    }
    return key;
  };
  for (let t = 0; t < I.length; t += 3) {
    let a = I[t], b = I[t + 1], e = I[t + 2];
    const sa = d[a] > 0, sb = d[b] > 0, se = d[e] > 0;
    if (sa === sb && sb === se) continue;
    if (sb !== sa && sb !== se) [a, b, e] = [b, e, a]; else if (se !== sa && se !== sb) [a, b, e] = [e, a, b];
    const kab = ept(a, b), kac = ept(a, e);
    if (R < Infinity) {
      const p = pt.get(kab), q = pt.get(kac);
      const r1 = (p[0] - o.x) ** 2 + (p[1] - o.y) ** 2 + (p[2] - o.z) ** 2, r2 = (q[0] - o.x) ** 2 + (q[1] - o.y) ** 2 + (q[2] - o.z) ** 2;
      if (Math.min(r1, r2) > R2) continue;
    }
    if (d[a] > 0) next.set(kac, kab); else next.set(kab, kac);
  }
  const loops = [], seen = new Set();
  for (const s of next.keys()) {
    if (seen.has(s)) continue;
    const keys = [];
    let k = s;
    while (k !== undefined && !seen.has(k)) { seen.add(k); keys.push(k); k = next.get(k); }
    if (k !== s) continue;
    loops.push({ keys, pts: Float32Array.from(keys.flatMap(x => pt.get(x))) });
  }
  return { loops, pt };
}

// ------------------------------------------------------------------------------------------------ triangulation
function area2(p) { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j].x * p[i].y - p[i].x * p[j].y; return a / 2; }
function inPoly(x, y, p) {
  let ins = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i].y > y) !== (p[j].y > y) && x < (p[j].x - p[i].x) * (y - p[i].y) / (p[j].y - p[i].y) + p[i].x) ins = !ins;
  }
  return ins;
}
function segDist(x, y, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l)) : 0;
  return Math.hypot(x - a.x - dx * t, y - a.y - dy * t);
}
// Distance au bord d'un polygone avec trous (négative dehors).
function edgeDist(x, y, poly) {
  let d = Infinity;
  for (const ring of [poly.outer, ...poly.holes]) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) d = Math.min(d, segDist(x, y, ring[j], ring[i]));
  const inside = inPoly(x, y, poly.outer) && !poly.holes.some(h => inPoly(x, y, h));
  return inside ? d : -d;
}
// Point le plus éloigné des bords (pôle d'inaccessibilité, recherche sur grille affinée).
function poleOf(poly) {
  let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
  for (const p of poly.outer) { mnx = Math.min(mnx, p.x); mny = Math.min(mny, p.y); mxx = Math.max(mxx, p.x); mxy = Math.max(mxy, p.y); }
  let best = { x: (mnx + mxx) / 2, y: (mny + mxy) / 2, d: -Infinity }, step = Math.max(mxx - mnx, mxy - mny) / 16;
  let cx = best.x, cy = best.y, span = 8;
  for (let it = 0; it < 5; it++) {
    for (let i = -span; i <= span; i++) {
      for (let j = -span; j <= span; j++) {
        const x = cx + i * step, y = cy + j * step, d = edgeDist(x, y, poly);
        if (d > best.d) best = { x, y, d };
      }
    }
    cx = best.x; cy = best.y; step /= 4; span = 4;
  }
  return best;
}

// Regroupe des boucles 2D en polygones (extérieur + trous) selon l'imbrication.
function nest(loops2) {
  const items = loops2.map((p, i) => ({ i, p, a: Math.abs(area2(p)), parent: -1, depth: 0 })).sort((x, y) => y.a - x.a);
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    for (let m = k - 1; m >= 0; m--) {
      if (inPoly(it.p[0].x, it.p[0].y, items[m].p)) { it.parent = m; it.depth = items[m].depth + 1; break; }
    }
  }
  const polys = [];
  const idxOf = new Map();
  items.forEach((it, k) => { if (it.depth % 2 === 0) { idxOf.set(k, polys.length); polys.push({ outer: it.p, outerId: it.i, holes: [], holeIds: [], area: it.a }); } });
  items.forEach(it => { if (it.depth % 2 === 1 && idxOf.has(it.parent)) { const P = polys[idxOf.get(it.parent)]; P.holes.push(it.p); P.holeIds.push(it.i); P.area -= it.a; } });
  return polys;
}

// ------------------------------------------------------------------------------------------------ coupe
// Découpe un chunk par le plan (o, n), seulement les triangles dont le segment de coupe touche le disque de rayon R.
// Retourne null si rien n'est séparé ; sinon { plus, minus, loops (boucles de bouchon) }.
// plus / minus : { pos, idx, tag, capKeys } (sommets de coupe = clés d'arête), avec les sommets de coupe dupliqués.
function splitChunk(c, o, n, R) {
  const P = c.pos, I = c.idx, T = c.tag, nv = P.length / 3, nt = I.length / 3, R2 = R * R;
  const d = distances(P, o, n);
  const eKey = new Map();          // clé d'arête -> numéro de sommet de coupe (k) ; + = nv + 2k, − = nv + 2k + 1
  const ext = [];
  const ev = (u, w) => {
    const key = u < w ? u * nv + w : w * nv + u;
    let k = eKey.get(key);
    if (k === undefined) {
      k = eKey.size; eKey.set(key, k);
      const s = d[u] / (d[u] - d[w]);
      ext.push(P[u * 3] + (P[w * 3] - P[u * 3]) * s, P[u * 3 + 1] + (P[w * 3 + 1] - P[u * 3 + 1]) * s, P[u * 3 + 2] + (P[w * 3 + 2] - P[u * 3 + 2]) * s);
    }
    return k;
  };
  const near = (u, w) => {
    const s = d[u] / (d[u] - d[w]);
    const x = P[u * 3] + (P[w * 3] - P[u * 3]) * s - o.x, y = P[u * 3 + 1] + (P[w * 3 + 1] - P[u * 3 + 1]) * s - o.y, z = P[u * 3 + 2] + (P[w * 3 + 2] - P[u * 3 + 2]) * s - o.z;
    return x * x + y * y + z * z <= R2;
  };
  // triangles coupés : sommet seul en premier, puis les deux sommets de coupe
  const cut = [];   // [t, a, b, e, kab, kac, lonePlus]
  for (let t = 0; t < nt; t++) {
    let a = I[t * 3], b = I[t * 3 + 1], e = I[t * 3 + 2];
    const sa = d[a] > 0, sb = d[b] > 0, se = d[e] > 0;
    if (sa === sb && sb === se) continue;
    if (sb !== sa && sb !== se) [a, b, e] = [b, e, a]; else if (se !== sa && se !== sb) [a, b, e] = [e, a, b];
    if (R < Infinity && !near(a, b) && !near(a, e)) continue;
    cut.push([t, a, b, e, ev(a, b), ev(a, e), d[a] > 0]);
  }
  if (!cut.length) return null;
  const NV = nv + eKey.size * 2, VP = k => nv + 2 * k, VM = k => nv + 2 * k + 1;
  const isCut = new Int32Array(nt).fill(-1);
  cut.forEach((x, i) => { isCut[x[0]] = i; });
  const u = uf(NV);
  for (let t = 0; t < nt; t++) if (isCut[t] < 0) { u.join(I[t * 3], I[t * 3 + 1]); u.join(I[t * 3], I[t * 3 + 2]); }
  const kids = cut.map(([, a, b, e, kab, kac, lp]) => {
    const p = lp ? [[a, VP(kab), VP(kac)]] : [[VP(kab), b, e], [VP(kab), e, VP(kac)]];
    const m = lp ? [[VM(kab), b, e], [VM(kab), e, VM(kac)]] : [[a, VM(kab), VM(kac)]];
    for (const tri of [...p, ...m]) { u.join(tri[0], tri[1]); u.join(tri[0], tri[2]); }
    return { p, m };
  });
  // composantes extraites : touchées par la coupe côté +, jamais côté −
  const plusC = new Set(), minusC = new Set();
  for (const k of eKey.values()) { plusC.add(u.find(VP(k))); minusC.add(u.find(VM(k))); }
  const extracted = new Set([...plusC].filter(r => !minusC.has(r)));
  if (!extracted.size) return null;
  const pos = new Float32Array(NV * 3);
  pos.set(P);
  for (let k = 0; k < eKey.size; k++) { pos.set(ext.slice(k * 3, k * 3 + 3), VP(k) * 3); pos.set(ext.slice(k * 3, k * 3 + 3), VM(k) * 3); }
  const A = { tris: [], tags: [] }, B = { tris: [], tags: [] };
  const committed = [];
  for (let t = 0; t < nt; t++) {
    const ci = isCut[t];
    if (ci < 0) {
      const dst = extracted.has(u.find(I[t * 3])) ? A : B;
      dst.tris.push(I[t * 3], I[t * 3 + 1], I[t * 3 + 2]); dst.tags.push(T[t]);
      continue;
    }
    const x = cut[ci], k = kids[ci];
    if (extracted.has(u.find(VP(x[4])))) {
      committed.push(x);
      for (const tri of k.p) { A.tris.push(...tri); A.tags.push(T[t]); }
      for (const tri of k.m) { B.tris.push(...tri); B.tags.push(T[t]); }
    } else { B.tris.push(I[t * 3], I[t * 3 + 1], I[t * 3 + 2]); B.tags.push(T[t]); }
  }
  // boucles du bouchon côté + (le bouchon − est le même, retourné), par clés d'arête
  const next = new Map();
  for (const [, , , , kab, kac, lp] of committed) { if (lp) next.set(kac, kab); else next.set(kab, kac); }
  const loops = [], seen = new Set();
  let open = 0;
  for (const s of next.keys()) {
    if (seen.has(s)) continue;
    const ks = [];
    let k = s;
    while (k !== undefined && !seen.has(k)) { seen.add(k); ks.push(k); k = next.get(k); }
    if (k === s && ks.length >= 3) loops.push(ks); else open++;
  }
  // composantes « libres » du côté − : sans sommet de coupe (coques à part, ex. dents dans la tête)
  return { pos, A, B, loops, open, extracted, u, VP, VM, nv, cutVerts: eKey.size };
}

// Boucles de bouchon en 2D (repère u, v du plan), regroupées en polygones avec trous.
function caps(pos, loops, VP, o, basis) {
  const { u, v } = basis;
  const to2 = k => { const i = VP(k) * 3, x = pos[i] - o.x, y = pos[i + 1] - o.y, z = pos[i + 2] - o.z; return new THREE.Vector2(x * u.x + y * u.y + z * u.z, x * v.x + y * v.y + z * v.z); };
  return { polys: nest(loops.map(l => l.map(to2))) };
}

// Ajoute à la liste de triangles un polygone triangulé (sommets donnés par index), orienté selon want (+1 : normale = n).
function emitPoly(dst, tag, ring2, ringIdx, holes2, holesIdx, want, pos, n) {
  const faces = THREE.ShapeUtils.triangulateShape(ring2.map(p => p.clone()), holes2.map(h => h.map(p => p.clone())));
  // L'earcut saute parfois des points (doublons, petites auto-intersections du contour) : on les réinsère
  // en éventail dans le triangle qui porte la corde, sinon le bouchon laisse un petit trou.
  const loops = [ring2.map((_, i) => i)];
  let off = ring2.length;
  for (const h of holes2) { loops.push(h.map((_, i) => off + i)); off += h.length; }
  patchSkipped(faces, loops, off);
  const ids = [...ringIdx, ...holesIdx.flat()];
  for (const f of faces) {
    let a = ids[f[0]], b = ids[f[1]], c = ids[f[2]];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b * 3] - ax, uy = pos[b * 3 + 1] - ay, uz = pos[b * 3 + 2] - az, vx = pos[c * 3] - ax, vy = pos[c * 3 + 1] - ay, vz = pos[c * 3 + 2] - az;
    const s = (uy * vz - uz * vy) * n.x + (uz * vx - ux * vz) * n.y + (ux * vy - uy * vx) * n.z;
    if (s * want < 0) [b, c] = [c, b];
    dst.tris.push(a, b, c); dst.tags.push(tag);
  }
}

function patchSkipped(faces, loops, total) {
  const used = new Uint8Array(total);
  for (const f of faces) { used[f[0]] = 1; used[f[1]] = 1; used[f[2]] = 1; }
  if (loops.every(L => L.every(i => used[i]))) return;
  const key = (a, b) => a < b ? a * total + b : b * total + a;
  const byEdge = new Map();
  const link = (fi, on) => { const f = faces[fi]; for (let e = 0; e < 3; e++) { const k = key(f[e], f[(e + 1) % 3]); let s = byEdge.get(k); if (on) { if (!s) byEdge.set(k, s = new Set()); s.add(fi); } else s?.delete(fi); } };
  for (let fi = 0; fi < faces.length; fi++) link(fi, true);
  for (const L of loops) {
    const n = L.length, first = L.findIndex(i => used[i]);
    if (first < 0) continue;
    for (let s = 0; s < n;) {
      const i = (first + s) % n;
      let k = 1;
      while (k < n && !used[L[(i + k) % n]]) k++;
      if (k > 1 && k < n) {
        const A = L[i], B = L[(i + k) % n], run = [A];
        for (let m = 1; m < k; m++) run.push(L[(i + m) % n]);
        run.push(B);
        const hit = byEdge.get(key(A, B));
        const fi = hit && hit.size ? hit.values().next().value : -1;
        if (fi >= 0) {
          const f = faces[fi], C = f.find(x => x !== A && x !== B);
          link(fi, false);
          faces[fi] = [run[0], run[1], C]; link(fi, true);
          for (let m = 1; m < run.length - 1; m++) { faces.push([run[m], run[m + 1], C]); link(faces.length - 1, true); }
          for (let m = 1; m < k; m++) used[L[(i + m) % n]] = 1;
        }
      }
      s += k;
    }
  }
}

// Cherche la distance du point p (dans le solide) au fond, le long de dir, dans les triangles donnés.
function rayDepth(pos, tris, p, dir) {
  let best = Infinity;
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), h = new THREE.Vector3(), s = new THREE.Vector3(), q = new THREE.Vector3(), a = new THREE.Vector3();
  for (let t = 0; t < tris.length; t += 3) {
    a.fromArray(pos, tris[t] * 3);
    e1.fromArray(pos, tris[t + 1] * 3).sub(a); e2.fromArray(pos, tris[t + 2] * 3).sub(a);
    h.crossVectors(dir, e2);
    const det = e1.dot(h);
    if (Math.abs(det) < 1e-14) continue;
    const f = 1 / det;
    s.subVectors(p, a);
    const uu = f * s.dot(h);
    if (uu < 0 || uu > 1) continue;
    q.crossVectors(s, e1);
    const vv = f * dir.dot(q);
    if (vv < 0 || uu + vv > 1) continue;
    const tt = f * e2.dot(q);
    if (tt > 1e-7 && tt < best) best = tt;
  }
  return best;
}

// Anneau du tenon (rond : 24 côtés, clé : hexagone).
function ring(c2, r, sides, rot = 0) {
  const out = [];
  for (let i = 0; i < sides; i++) { const a = rot + i / sides * Math.PI * 2; out.push(new THREE.Vector2(c2.x + Math.cos(a) * r, c2.y + Math.sin(a) * r)); }
  return out;
}

// Coupe une pièce (liste de chunks) : retourne { ok, msg, plus: [chunks], minus: [chunks], cap: { loops3, pin } }.
// opts : { R, pin: { on, d (mm), len (mm), clear (mm), shape: 'round' | 'key', male: 'cut' | 'rest' }, upm }
export function cutPiece(chunks, o, n, opts) {
  const R = opts.R ?? Infinity, upm = opts.upm || 1, basis = planeBasis(n);
  const P3 = (p2, dist = 0) => [o.x + basis.u.x * p2.x + basis.v.x * p2.y + n.x * dist, o.y + basis.u.y * p2.x + basis.v.y * p2.y + n.y * dist, o.z + basis.u.z * p2.x + basis.v.z * p2.y + n.z * dist];
  const parts = chunks.map(c => ({ c, s: splitChunk(c, o, n, R) }));
  if (!parts.some(p => p.s)) return { ok: false, msg: 'nothing' };
  // bouchons de chaque chunk coupé
  const work = parts.map(({ c, s }) => {
    if (!s) return { c, s };
    const cp = caps(s.pos, s.loops, s.VP, o, basis);
    return { c, s, cp };
  });
  // tenon : dans le plus grand polygone de bouchon (son pôle est gardé même sans tenon, pour l'éditer après)
  let pinAt = null, pole = null;
  {
    let best = null;
    for (const w of work) if (w.cp) for (const poly of w.cp.polys) if (!best || poly.area > best.poly.area) best = { w, poly };
    if (best) {
      pole = poleOf(best.poly);
      const r = opts.pin?.on ? pinRadius(pole.d, opts.pin, upm) : 0;
      if (r > 0) pinAt = { w: best.w, poly: best.poly, c2: new THREE.Vector2(pole.x, pole.y), r, clear: Math.max(0, opts.pin.clear) * upm, len: Math.max(0.3, opts.pin.len) * upm, sides: opts.pin.shape === 'key' ? 6 : 24, maleOnPlus: opts.pin.male !== 'rest' };
    }
  }
  const plus = [], minus = [], loops3 = [];
  let open = 0;
  for (const w of work) {
    const { c, s, cp } = w;
    if (!s) continue;
    open += s.open;
    const pos = Array.from(s.pos);
    const A = { tris: s.A.tris.slice(), tags: s.A.tags.slice() }, B = { tris: s.B.tris.slice(), tags: s.B.tags.slice() };
    const add = p => { pos.push(...p); return pos.length / 3 - 1; };
    for (const poly of cp.polys) {
      const outerKeys = s.loops[poly.outerId], holeKeys = poly.holeIds.map(i => s.loops[i]);
      loops3.push(Float32Array.from(outerKeys.flatMap(k => Array.from(s.pos.subarray(s.VP(k) * 3, s.VP(k) * 3 + 3)))));
      for (const hk of holeKeys) loops3.push(Float32Array.from(hk.flatMap(k => Array.from(s.pos.subarray(s.VP(k) * 3, s.VP(k) * 3 + 3)))));
      const withPin = pinAt && pinAt.w === w && pinAt.poly === poly;
      for (const side of [1, -1]) {
        // side +1 : pièce extraite (bouchon de normale −n) ; −1 : le reste (bouchon de normale +n)
        const dst = side > 0 ? A : B, vid = side > 0 ? s.VP : s.VM, want = side > 0 ? -1 : 1;
        const outerIdx = outerKeys.map(vid), hIdx = holeKeys.map(h => h.map(vid));
        if (!withPin) { emitPoly(dst, TAG.CAP, poly.outer, outerIdx, poly.holes, hIdx, want, pos, n); continue; }
        const male = (side > 0) === pinAt.maleOnPlus;
        const r = male ? pinAt.r : pinAt.r + pinAt.clear;
        const rot = 0.3;
        const r0 = ring(pinAt.c2, r, pinAt.sides, rot), r0i = r0.map(p => add(P3(p)));
        emitPoly(dst, TAG.CAP, poly.outer, outerIdx, [...poly.holes, r0], [...hIdx, r0i], want, pos, n);
        // le tenon sort du bouchon (côté de sa normale) ; le logement rentre dans la matière
        const out = want;                                   // +1 = vers +n
        const dir = male ? out : -out;
        let len = male ? pinAt.len : pinAt.len + 0.2 * upm;
        if (!male) {
          const center = new THREE.Vector3(...P3(pinAt.c2, -out * 1e-6));
          const depth = rayDepth(pos, dst.tris, center, n.clone().multiplyScalar(-out));
          if (depth < Infinity) len = Math.min(len, Math.max(depth - 0.45 * upm, 0.2 * upm));
          pinAt.depth = len;
        }
        const ch = Math.min(r * 0.3, len * 0.3);
        const rings = male
          ? [[r, 0], [r, len - ch], [r - ch, len]]
          : [[r, 0], [r, len]];
        let prev = r0i;
        for (let k = 1; k < rings.length; k++) {
          const [rr, h] = rings[k];
          const cur = ring(pinAt.c2, rr, pinAt.sides, rot).map(p => add(P3(p, dir * h)));
          for (let i = 0; i < pinAt.sides; i++) {
            const j = (i + 1) % pinAt.sides;
            const q = [prev[i], prev[j], cur[j], cur[i]];
            // normale du mur vers l'extérieur du solide : dehors pour le tenon, vers l'axe pour le logement
            const ca = new THREE.Vector3(...P3(pinAt.c2, dir * h));
            const pa = new THREE.Vector3().fromArray(pos, q[0] * 3), pb = new THREE.Vector3().fromArray(pos, q[1] * 3), pc = new THREE.Vector3().fromArray(pos, q[2] * 3);
            const nn = new THREE.Vector3().crossVectors(pb.clone().sub(pa), pc.clone().sub(pa));
            const radial = pa.clone().add(pb).multiplyScalar(0.5).sub(ca);
            const flip = (nn.dot(radial) > 0) !== male;
            if (flip) { dst.tris.push(q[0], q[2], q[1], q[0], q[3], q[2]); } else { dst.tris.push(q[0], q[1], q[2], q[0], q[2], q[3]); }
            dst.tags.push(TAG.PIN, TAG.PIN);
          }
          prev = cur;
        }
        // fond / dessus : éventail, normale vers dir pour le tenon, vers −dir (l'ouverture) pour le logement
        const top = rings[rings.length - 1][1];
        const ci = add(P3(pinAt.c2, dir * top));
        for (let i = 0; i < pinAt.sides; i++) {
          const a = prev[i], b = prev[(i + 1) % pinAt.sides];
          const pa = new THREE.Vector3().fromArray(pos, a * 3), pb = new THREE.Vector3().fromArray(pos, b * 3), pc = new THREE.Vector3().fromArray(pos, ci * 3);
          const s1 = new THREE.Vector3().crossVectors(pb.sub(pa), pc.sub(pa)).dot(n) * dir;
          const wantUp = male ? 1 : -1;
          if (s1 * wantUp > 0) dst.tris.push(a, b, ci); else dst.tris.push(a, ci, b);
          dst.tags.push(TAG.PIN);
        }
      }
    }
    const P = new Float32Array(pos);
    if (A.tris.length) plus.push({ ...compact(P, A.tris, A.tags), src: c.src, label: c.label, mat: c.mat });
    if (B.tris.length) minus.push({ ...compact(P, B.tris, B.tags), src: c.src, label: c.label, mat: c.mat });
  }
  // chunks non coupés : entiers d'un côté ou de l'autre (décidé plus bas avec les coques libres)
  const loose = parts.filter(p => !p.s).map(p => p.c);
  const pin = pinAt ? { c: new THREE.Vector3(...P3(pinAt.c2)), r: pinAt.r, len: pinAt.len, depth: pinAt.depth, sides: pinAt.sides, maleOnPlus: pinAt.maleOnPlus } : null;
  const poleOut = pole ? { c: new THREE.Vector3(...P3(pole)), d: pole.d } : null;
  return { ok: true, plus, minus, loose, loops3, open, pin, pole: poleOut, wantedPin: !!opts.pin?.on };
}

// Rayon réel du tenon dans un bouchon dont le pôle est à d du bord (0 : trop fin).
export function pinRadius(d, pin, upm = 1) {
  const wall = 0.45 * upm, clear = Math.max(0, pin.clear) * upm;
  const r = Math.min(pin.d / 2 * upm, d - wall - clear);
  return r >= 0.25 * upm ? r : 0;
}

// Aperçu du tenon avant la coupe : pôle du plus grand bouchon (contours du plan dans le disque), par chunk.
export function capPole(chunks, o, n, R) {
  const { u, v } = planeBasis(n);
  let best = null;
  for (const c of chunks) {
    const loops2 = [];
    for (const l of planeLoops(c, distances(c.pos, o, n), o, n, R).loops) {
      const pts = l.pts, p2 = [];
      for (let i = 0; i < pts.length; i += 3) { const x = pts[i] - o.x, y = pts[i + 1] - o.y, z = pts[i + 2] - o.z; p2.push(new THREE.Vector2(x * u.x + y * u.y + z * u.z, x * v.x + y * v.y + z * v.z)); }
      if (p2.length >= 3) loops2.push(p2);
    }
    for (const poly of nest(loops2)) if (!best || poly.area > best.area) best = poly;
  }
  if (!best) return null;
  const p = poleOf(best);
  return { c: new THREE.Vector3().copy(o).addScaledVector(u, p.x).addScaledVector(v, p.y), d: p.d };
}

// Coques (composantes connexes) d'un chunk : liste de chunks.
export function shells(c) {
  const nv = c.pos.length / 3, u = uf(nv);
  for (let t = 0; t < c.idx.length; t += 3) { u.join(c.idx[t], c.idx[t + 1]); u.join(c.idx[t], c.idx[t + 2]); }
  const groups = new Map();
  for (let t = 0; t < c.idx.length / 3; t++) {
    const r = u.find(c.idx[t * 3]);
    if (!groups.has(r)) groups.set(r, { tris: [], tags: [] });
    const g = groups.get(r);
    g.tris.push(c.idx[t * 3], c.idx[t * 3 + 1], c.idx[t * 3 + 2]); g.tags.push(c.tag[t]);
  }
  if (groups.size === 1) return [c];
  return [...groups.values()].map(g => ({ ...compact(c.pos, g.tris, g.tags), src: c.src, label: c.label, mat: c.mat }));
}

// Grille de points pour la distance approchée d'un point à un nuage (sommets d'une surface dense).
export class PointGrid {
  constructor(chunks, cell, clip = null) {
    this.cell = cell; this.map = new Map(); this.clip = clip;
    for (const c of chunks) this.add(c);
  }
  add(c) {
    const clip = this.clip, P = c.pos;
    for (let i = 0; i < P.length; i += 3) {
      if (clip && (P[i] < clip.min.x || P[i] > clip.max.x || P[i + 1] < clip.min.y || P[i + 1] > clip.max.y || P[i + 2] < clip.min.z || P[i + 2] > clip.max.z)) continue;
      const k = this.key(P[i], P[i + 1], P[i + 2]);
      let a = this.map.get(k);
      if (!a) this.map.set(k, a = []);
      a.push(P[i], P[i + 1], P[i + 2]);
    }
  }
  key(x, y, z) { const c = this.cell; return `${Math.floor(x / c)},${Math.floor(y / c)},${Math.floor(z / c)}`; }
  dist(x, y, z, rings = 3) {
    const c = this.cell, ix = Math.floor(x / c), iy = Math.floor(y / c), iz = Math.floor(z / c);
    let best = Infinity;
    for (let r = 0; r <= rings; r++) {
      for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) for (let k = -r; k <= r; k++) {
        if (Math.max(Math.abs(i), Math.abs(j), Math.abs(k)) !== r) continue;
        const a = this.map.get(`${ix + i},${iy + j},${iz + k}`);
        if (!a) continue;
        for (let m = 0; m < a.length; m += 3) { const d = (a[m] - x) ** 2 + (a[m + 1] - y) ** 2 + (a[m + 2] - z) ** 2; if (d < best) best = d; }
      }
      if (best < (r * c) ** 2) break;
    }
    return Math.sqrt(best);
  }
}

// Distance minimale (échantillonnée) d'un chunk à une grille.
export function chunkDist(c, grid, samples = 160) {
  const nv = c.pos.length / 3, step = Math.max(1, Math.floor(nv / samples));
  let best = Infinity;
  for (let i = 0; i < nv; i += step) best = Math.min(best, grid.dist(c.pos[i * 3], c.pos[i * 3 + 1], c.pos[i * 3 + 2]));
  return best;
}

// Statistiques d'impression : volume (unités³), triangles, boîte.
export function volume(c) {
  const P = c.pos, I = c.idx;
  let v = 0;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, d = I[t + 2] * 3;
    v += P[a] * (P[b + 1] * P[d + 2] - P[b + 2] * P[d + 1]) - P[a + 1] * (P[b] * P[d + 2] - P[b + 2] * P[d]) + P[a + 2] * (P[b] * P[d + 1] - P[b + 1] * P[d]);
  }
  return v / 6;
}

// Fusionne plusieurs chunks en un seul (même source).
export function mergeChunks(list) {
  if (list.length === 1) return list[0];
  let nv = 0, nt = 0;
  for (const c of list) { nv += c.pos.length / 3; nt += c.idx.length / 3; }
  const pos = new Float32Array(nv * 3), idx = new Uint32Array(nt * 3), tag = new Uint8Array(nt);
  let ov = 0, ot = 0;
  for (const c of list) {
    pos.set(c.pos, ov * 3);
    for (let i = 0; i < c.idx.length; i++) idx[ot * 3 + i] = c.idx[i] + ov;
    tag.set(c.tag, ot);
    ov += c.pos.length / 3; ot += c.idx.length / 3;
  }
  return { pos, idx, tag, src: list[0].src, label: list[0].label, mat: list[0].mat };
}
