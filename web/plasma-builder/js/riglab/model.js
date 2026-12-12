// Ork riggé importé de Maya (assets/ork_boy.glb, produit par tools/ma2glb depuis ORK_V3.ma) : squelette du rig
// (noms dans rigdef.js), basemesh low skinné, high-poly avec poids transférés, tête / dents / yeux rigides sur head.
// La pose est une rotation locale par joint, relative au repos (bone.quaternion = repos * offset),
// plus une translation du bassin.
// Morphologie CLASSIC <-> BRUTE (GLB de tools/ma2glb/morph2glb.py) : chaque mesh a une cible de morph, les joints ont
// une position de repos BRUTE (extras.morph.joints) ; setMorph(t) mélange les deux, mesh et os ensemble.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { applySlots } from './meshslots.js';

import { B, FINGERS, CHAINS, isFinger, migratePose } from './rigdef.js';
export { FINGERS, CHAINS, isFinger };

const HIPS = B.hips;

const LABELS = {
  [B.hips]: 'Bassin', [B.spine[0]]: 'Bas du dos', [B.spine[1]]: 'Dos', [B.spine[2]]: 'Torse',
  [B.neck]: 'Cou', [B.head]: 'Tête',
};
for (const s of ['L', 'R']) Object.assign(LABELS, {
  [B.clav(s)]: 'Clavicule', [B.arm(s)]: 'Bras', [B.fore(s)]: 'Avant-bras', [B.hand(s)]: 'Poignet',
  [B.thigh(s)]: 'Cuisse', [B.calf(s)]: 'Genou', [B.foot(s)]: 'Cheville', [B.toe(s)]: 'Orteils',
});
const FINGER_NAMES = ['Pouce', 'Index', 'Majeur', 'Annulaire', 'Auriculaire'];

export const GROUPS = [
  { id: 'body', label: 'Corps', bones: [B.hips, ...B.spine, B.neck, B.head] },
  { id: 'armL', label: 'Bras gauche', bones: [B.clav('L'), ...CHAINS.handL] },
  { id: 'armR', label: 'Bras droit', bones: [B.clav('R'), ...CHAINS.handR] },
  { id: 'handL', label: 'Main gauche', bones: FINGERS.L.flat() },
  { id: 'handR', label: 'Main droite', bones: FINGERS.R.flat() },
  { id: 'legL', label: 'Jambe gauche', bones: [...CHAINS.footL, B.toe('L')] },
  { id: 'legR', label: 'Jambe droite', bones: [...CHAINS.footR, B.toe('R')] },
];

// Libellés traduits par i18n.js (plasmaT) quand l'interface est en anglais ; côté G / D devient L / R.
const T = s => (globalThis.plasmaT ? globalThis.plasmaT(s) : s);
const SIDE = globalThis.plasmaLang === 'fr' ? { L: 'G', R: 'D' } : { L: 'L', R: 'R' };
export function label(name) {
  for (const side of ['L', 'R']) {
    const f = FINGERS[side].findIndex(c => c.includes(name));
    if (f >= 0) return `${T(FINGER_NAMES[f])} ${FINGERS[side][f].indexOf(name) + 1} ${SIDE[side]}`;
  }
  const g = GROUPS.find(g => g.bones.includes(name));
  const side = g && /L$/.test(g.id) ? ' ' + SIDE.L : g && /R$/.test(g.id) ? ' ' + SIDE.R : '';
  return T(LABELS[name] || name) + side;
}

// Peaux (textures peintes) : un dossier par peau, assets/ork/skins/<id>/ (body.jpg, head.jpg, swatch.jpg = portrait du
// visage pour le choix), fait par tools/ma2glb/skins.py depuis ORK BODY/10_PLASMA_BUILDER/TEXTURES/<dossier>.
export const SKINS = [
  { id: 'green', label: 'Green Classic', folder: 'GREEN CLASSIC' },
  { id: 'bluetek', label: 'Blue Tek', folder: 'BLUE TEK' },
  { id: 'beige', label: 'Beige Skin', folder: 'BEIGE SKIN' },
];
export const skinFile = (id, f) => `assets/ork/skins/${id}/${f}`;

const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();

export class OrkModel {
  static async load(url, onProgress) {
    const loader = new GLTFLoader();
    let gltf = await loader.loadAsync(url, onProgress).catch(() => null);
    // Hébergeurs qui ne servent pas le .glb (démo artifact) : copie en base64 à côté.
    if (!gltf) {
      const res = await fetch(url + '.b64.txt');
      if (!res.ok) throw new Error('GLB introuvable : ' + url);
      const bin = Uint8Array.from(atob((await res.text()).trim()), c => c.charCodeAt(0));
      gltf = await loader.parseAsync(bin.buffer, '');
    }
    const model = new OrkModel(gltf);
    // meshes remplacés dans le Rig Lab (Meshes) : même rig, autre maillage
    await applySlots(model);
    return model;
  }

  constructor(gltf) {
    this.root = gltf.scene;                      // groupe à l'échelle du viewport (le GLB est en cm)
    this.ork = this.root.getObjectByName('ORK_BOY');
    this.info = this.ork.userData || {};
    this.meshes = {};
    this.root.traverse(o => {
      if (o.isSkinnedMesh) {
        this.meshes[o.name] = o;
        if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();   // le GLB n'en stocke pas
        o.castShadow = o.receiveShadow = true;
        o.frustumCulled = false;
        // body / head : texture peinte de ce morceau ; aucune si le GLB dit textures: null (mesh sans texture à jour)
        o.userData.tex = this.info.textures === null ? '' : o.material?.name || '';
      }
    });
    this.skeleton = this.meshes.BODY_low.skeleton;
    this.bones = this.skeleton.bones;
    this.index = new Map(this.bones.map((b, i) => [b.name, i]));
    this.hips = this.bone(HIPS);
    this.root.updateMatrixWorld(true);
    for (const b of this.bones) {
      b.userData.restQ = b.quaternion.clone();
      b.userData.restP = b.position.clone();
      b.userData.restWQ = b.getWorldQuaternion(new THREE.Quaternion());
      b.userData.restW = b.getWorldPosition(new THREE.Vector3());   // espace de ORK_BOY = espace du root non mis à l'échelle
    }
    // Ordre parent avant enfant, utile au miroir.
    this.ordered = [];
    const visit = b => { this.ordered.push(b); for (const c of b.children) if (c.isBone) visit(c); };
    visit(this.hips);
    // Morphologie : repos CLASSIC (celui du GLB) et BRUTE de chaque joint, échelle monde de repos (matrices de bind).
    this.morph = 0;
    this.morphInfo = this.info.morph?.joints ? this.info.morph : null;
    for (const b of this.bones) {
      b.userData.restWC = b.userData.restW.clone();
      const j = this.morphInfo?.joints[b.name];
      b.userData.restWB = j ? new THREE.Vector3().fromArray(j) : b.userData.restW.clone();
      b.userData.restWS = b.getWorldScale(new THREE.Vector3());
    }
    this.computeMirror();
    this.computeCurlAxes();
    // Poids du low par sommet, pour retrouver l'os sous la souris (picking sur le low, rapide).
    const lw = this.meshes.BODY_low.geometry;
    this.lowSkin = { index: lw.attributes.skinIndex, weight: lw.attributes.skinWeight };
  }

  bone(name) { return this.bones[this.index.get(name)]; }

  // ---------------------------------------------------------------- morphologie CLASSIC (0) <-> BRUTE (1)
  // Mesh : influence de la cible BRUTE (TEETH_BRUTE a une cible CLASSIC, influence 1 - t). Os : la position de repos
  // glisse de CLASSIC à BRUTE (les rotations de repos ne changent pas), la pose (rotations, décalage du bassin) est
  // gardée ; les matrices inverses de bind suivent, donc au repos le mesh vaut exactement le morph et en pose il
  // tourne autour des pivots BRUTE.
  setMorph(t = 0) {
    t = Math.min(1, Math.max(0, +t || 0));
    this.morph = t;
    this.root.traverse(m => {
      if (!m.isMesh || !m.morphTargetInfluences) return;
      const d = m.morphTargetDictionary || {};
      if (d.BRUTE !== undefined) m.morphTargetInfluences[d.BRUTE] = t;
      if (d.CLASSIC !== undefined) m.morphTargetInfluences[d.CLASSIC] = 1 - t;
      m.boundingSphere = null; m.boundingBox = null;   // recalculés au besoin (picking)
    });
    if (!this.morphInfo) return;
    const hipsOff = this.hips.position.clone().sub(this.hips.userData.restP);
    for (const b of this.ordered) {
      const u = b.userData;
      u.restW.lerpVectors(u.restWC, u.restWB, t);
      const p = b.parent;
      if (p?.isBone) u.restP.copy(u.restW).sub(p.userData.restW).applyQuaternion(_q.copy(p.userData.restWQ).invert()).divide(p.userData.restWS);
      else u.restP.copy(u.restW);
      b.position.copy(u.restP);
    }
    this.hips.position.add(hipsOff);
    const inv = new Map();
    for (const b of this.bones) inv.set(b, new THREE.Matrix4().compose(b.userData.restW, b.userData.restWQ, b.userData.restWS).invert());
    const seen = new Set();
    this.root.traverse(m => {
      const sk = m.isSkinnedMesh && m.skeleton;
      if (!sk || seen.has(sk)) return;
      seen.add(sk);
      sk.bones.forEach((b, i) => { const x = inv.get(b); if (x) sk.boneInverses[i].copy(x); });
    });
    this.applyTeethSwitch();
    this.root.updateMatrixWorld(true);
  }

  // Dents CLASSIC et BRUTE (topologies différentes) : une seule des deux est montrée, on bascule à mi-chemin.
  applyTeethSwitch() {
    const T = this.morphInfo?.teeth;
    const a = T && this.meshes[T.classic], b = T && this.meshes[T.brute];
    if (!a || !b) return;
    const on = a.visible || b.visible, brute = this.morph >= (T.switch ?? 0.5);
    a.visible = on && !brute; b.visible = on && brute;
  }
  // Nom du mesh de dents montré (export STL).
  teethName() { const T = this.morphInfo?.teeth; return T && this.meshes[T.brute] && this.morph >= (T.switch ?? 0.5) ? T.brute : 'TEETH'; }

  // Textures peintes (assets/ork/, une paire corps / tête par peau, SKINS). Chargées après l'ork (le premier
  // affichage n'attend pas), gardées en mémoire quand on change de peau.
  async loadTextures(desktop = false, skin = 'green') {
    const set = SKINS.find(s => s.id === skin) || SKINS[0];
    this.skin = set.id;
    if (this.info.textures === null) { this.maps = {}; return this.maps; }
    const loader = new THREE.TextureLoader();
    this._tex ||= new Map();
    const get = f => {
      const url = skinFile(set.id, f);
      if (!this._tex.has(url)) this._tex.set(url, loader.loadAsync(url).then(t => { t.colorSpace = THREE.SRGBColorSpace; t.flipY = false; t.anisotropy = 8; return t; }).catch(() => null));
      return this._tex.get(url);
    };
    const [body, head] = await Promise.all([get('body.jpg'), get('head.jpg')]);
    if (this.skin !== set.id) return this.maps;   // une autre peau a été choisie entre-temps
    this.maps = {};
    if (body) this.maps.body = body;
    if (head) this.maps.head = head;
    return this.maps;
  }

  // Matériau d'un mesh de l'ork : celui du viewport (résine, peint, filaire) ; en mode peint, avec sa texture.
  materialFor(vp, name, tag) {
    const base = vp.material(tag);
    const map = vp.mode === 'paint' ? this.maps?.[this.meshes[name]?.userData.tex] : null;
    if (vp.mode === 'paint' && !map && this.info.textures === null) {
      // mode texture, ork sans texture à jour (GLB textures: null) : tout l'ork en lambert gris neutre
      this._lambert ||= new THREE.MeshLambertMaterial({ color: 0x9a9a9a });
      return this._lambert;
    }
    if (!map) return base;
    this._mats ||= new Map();
    const key = base.uuid + ':' + map.uuid;
    if (!this._mats.has(key)) {
      const m = base.clone();
      m.map = map; m.color.set(0xffffff); m.roughness = 0.62; m.sheen = 0;
      this._mats.set(key, m);
    }
    return this._mats.get(key);
  }

  // Échelle viewport : le builder travaille avec une figurine d'environ 2.1 unités de haut, plateau à y = -0.1.
  fit(height = 2.1, floorY = -0.1) {
    const box = new THREE.Box3().setFromObject(this.meshes.BODY_high);
    const k = height / (box.max.y - box.min.y);
    this.root.scale.setScalar(k);
    this.root.position.set(0, floorY - box.min.y * k, 0);
    this.k = k;
    this.root.updateMatrixWorld(true);
  }

  // Paires gauche / droite : le joint dont la position de repos est la plus proche du symétrique (x -> -x).
  computeMirror() {
    this.mirror = new Map();
    for (const b of this.bones) {
      const p = b.userData.restW.clone(); p.x = -p.x;
      let best = b, d = Infinity;
      for (const c of this.bones) { const e = c.userData.restW.distanceToSquared(p); if (e < d) { d = e; best = c; } }
      this.mirror.set(b, best);
    }
  }

  // Axe de flexion des doigts : l'axe qui traverse la paume (pouce -> auriculaire), en local de chaque phalange.
  computeCurlAxes() {
    this.curlAxis = new Map();
    for (const side of ['L', 'R']) {
      const ch = FINGERS[side];
      const across = this.bone(ch[4][0]).userData.restW.clone().sub(this.bone(ch[1][0]).userData.restW).normalize();
      for (let f = 0; f < 5; f++) {
        let axis = across.clone();
        if (f === 0) {   // le pouce se replie vers la paume : axe le long de la main
          const hand = this.bone(CHAINS[side === 'L' ? 'handL' : 'handR'][2]);
          axis = this.bone(ch[2][0]).userData.restW.clone().sub(hand.userData.restW).normalize();
        }
        if (side === 'R') axis.negate();   // l'axe est un vecteur polaire : la symétrie inverse le sens de rotation
        for (const n of ch[f]) {
          const b = this.bone(n);
          this.curlAxis.set(b, axis.clone().applyQuaternion(b.userData.restWQ.clone().invert()));
        }
      }
    }
  }

  // ---------------------------------------------------------------- état de pose
  offset(b) { return b.userData.restQ.clone().invert().multiply(b.quaternion); }

  getPose() {
    const rot = {};
    for (const b of this.bones) {
      const o = this.offset(b);
      if (1 - Math.abs(o.w) > 1e-7) rot[b.name] = o.toArray().map(x => +x.toFixed(6));
    }
    const t = this.hips.position.clone().sub(this.hips.userData.restP);
    return { rot, hips: t.toArray().map(x => +x.toFixed(5)) };
  }

  setPose(pose) {
    pose = migratePose(pose, n => this.bone(n)?.userData.restWQ);
    for (const b of this.bones) {
      const o = pose?.rot?.[b.name];
      b.quaternion.copy(b.userData.restQ);
      if (o) b.quaternion.multiply(_q.fromArray(o));
    }
    this.hips.position.copy(this.hips.userData.restP);
    if (pose?.hips) this.hips.position.add(_v.fromArray(pose.hips));
    this.root.updateMatrixWorld(true);
  }

  // Échelle de la tête (et de tout ce qui y est accroché) : un Nob en 40 mm ou un Boss en 50 mm garde une tête un peu
  // plus petite que le Boy 32 mm agrandi. Pivot = joint head (base du crâne) ; le cou fait la transition (poids).
  setHeadScale(k = 1) {
    const h = this.bone(B.head);
    h.scale.setScalar(k);
    this.headScale = k;
    this.root.updateMatrixWorld(true);
  }

  resetBone(b) { b.quaternion.copy(b.userData.restQ); if (b === this.hips) b.position.copy(b.userData.restP); }

  // Rotation d'un os autour d'un axe exprimé dans l'espace de la figurine (cm, avant = +z, gauche = +x).
  rotateWorld(name, axis, deg) {
    const b = typeof name === 'string' ? this.bone(name) : name;
    this.ork.updateMatrixWorld(true);
    const parentQ = this.figureQuat(b.parent);
    _q.setFromAxisAngle(_v.fromArray(axis).normalize(), THREE.MathUtils.degToRad(deg));
    const wq = parentQ.clone().multiply(b.quaternion);
    b.quaternion.copy(parentQ.invert().multiply(_q.multiply(wq)));
    b.updateMatrixWorld(true);
  }

  // Rotation monde d'un objet relative à ORK_BOY (sans l'échelle du viewport).
  figureQuat(o) {
    const q = new THREE.Quaternion();
    const chain = [];
    for (let x = o; x && x !== this.ork; x = x.parent) chain.push(x);
    for (let i = chain.length - 1; i >= 0; i--) q.multiply(chain[i].quaternion);
    return q;
  }
  figurePos(o, target = new THREE.Vector3()) {
    o.updateWorldMatrix(true, false);
    return this.ork.worldToLocal(o.getWorldPosition(target));
  }

  // ---------------------------------------------------------------- doigts
  curl(side, amount) {
    FINGERS[side].forEach((chain, f) => {
      chain.forEach((n, k) => {
        const b = this.bone(n);
        const a = (f === 0 ? 0.6 : 1) * amount * (k === 0 ? 0.7 : 1);
        b.quaternion.copy(b.userData.restQ).multiply(_q.setFromAxisAngle(this.curlAxis.get(b), a));
      });
    });
    this.root.updateMatrixWorld(true);
  }

  // ---------------------------------------------------------------- miroir
  // Rotation monde de chaque joint relative à son repos, symétrisée (x, -y, -z, w), appliquée au joint opposé.
  mirrorPose(mode = 'swap') {
    const delta = new Map();
    for (const b of this.bones) delta.set(b, this.figureQuat(b).multiply(b.userData.restWQ.clone().invert()));
    const hipsT = this.hips.position.clone().sub(this.hips.userData.restP);
    for (const b of this.ordered) {
      const src = this.mirror.get(b);
      const side = b.userData.restW.x > 0.5 ? 'L' : b.userData.restW.x < -0.5 ? 'R' : 'C';
      if (mode === 'LtoR' && side !== 'R') continue;
      if (mode === 'RtoL' && side !== 'L') continue;
      const d = delta.get(src);
      const m = new THREE.Quaternion(d.x, -d.y, -d.z, d.w);
      const target = m.multiply(b.userData.restWQ);
      const parentQ = this.figureQuat(b.parent);
      b.quaternion.copy(parentQ.invert().multiply(target));
    }
    if (mode === 'swap') { hipsT.x = -hipsT.x; this.hips.position.copy(this.hips.userData.restP).add(hipsT); }
    this.root.updateMatrixWorld(true);
  }

  // Recopie la rotation de quelques os sur leurs opposés (symétrie auto, « os → opposé »).
  mirrorBones(list) {
    const set = new Set(list);
    for (const b of this.ordered) {
      if (!set.has(b)) continue;
      const m = this.mirror.get(b);
      if (m === b) continue;
      const d = this.figureQuat(b).multiply(b.userData.restWQ.clone().invert());
      const target = new THREE.Quaternion(d.x, -d.y, -d.z, d.w).multiply(m.userData.restWQ);
      m.quaternion.copy(this.figureQuat(m.parent).invert().multiply(target));
    }
    this.root.updateMatrixWorld(true);
  }

  // ---------------------------------------------------------------- IK deux os
  // Cible en espace figure. Garde le plan du membre (le coude / genou reste du même côté) et l'orientation
  // monde de l'effecteur (la main ne tourne pas quand on la déplace).
  // pole (facultatif, espace figure) : point vers lequel le coude / genou doit pointer (pole vector Maya).
  solveIK(chainId, target, keepEnd = true, pole = null) {
    const [a, b, c] = CHAINS[chainId].map(n => this.bone(n));
    this.ork.updateMatrixWorld(true);
    const endQ = this.figureQuat(c);
    const pa = this.figurePos(a), pb = this.figurePos(b), pc = this.figurePos(c);
    const l1 = pa.distanceTo(pb), l2 = pb.distanceTo(pc);
    const toT = _v.copy(target).sub(pa);
    let d = toT.length();
    d = THREE.MathUtils.clamp(d, Math.abs(l1 - l2) + 1e-3, l1 + l2 - 1e-3);
    const dir = toT.normalize();
    // plan courant du membre ; s'il est dégénéré (bras tendu), on garde le plan du repos.
    let n = _v2.copy(pb).sub(pa).cross(_v3.copy(pc).sub(pa));
    if (n.lengthSq() < 1e-6) n = b.userData.restW.clone().sub(a.userData.restW).cross(c.userData.restW.clone().sub(a.userData.restW));
    n.normalize();
    let perp = new THREE.Vector3().crossVectors(n, dir).normalize();
    if (perp.dot(_v3.copy(pb).sub(pa)) < 0) perp.negate();
    if (pole) {
      const pp = pole.clone().sub(pa);
      pp.addScaledVector(dir, -pp.dot(dir));
      if (pp.lengthSq() > 1e-8) perp = pp.normalize();
    }
    const cosA = THREE.MathUtils.clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const pbNew = pa.clone().addScaledVector(dir, l1 * cosA).addScaledVector(perp, l1 * sinA);
    this.aim(a, pb.clone().sub(pa).normalize(), pbNew.clone().sub(pa).normalize());
    const pb2 = this.figurePos(b), pc2 = this.figurePos(c);
    const goal = pa.clone().addScaledVector(dir, d);
    this.aim(b, pc2.clone().sub(pb2).normalize(), goal.sub(pb2).normalize());
    if (keepEnd) c.quaternion.copy(this.figureQuat(c.parent).invert().multiply(endQ));
    this.root.updateMatrixWorld(true);
  }

  // Position du pole vector d'une chaîne (espace figure) : devant le coude / genou, à mi-longueur du membre.
  polePos(chainId, out = new THREE.Vector3()) {
    const [a, b, c] = CHAINS[chainId].map(n => this.bone(n));
    const pa = this.figurePos(a), pb = this.figurePos(b), pc = this.figurePos(c);
    const l = pa.distanceTo(pb) + pb.distanceTo(pc);
    const dir = pc.clone().sub(pa).normalize();
    const off = pb.clone().sub(pa);
    off.addScaledVector(dir, -off.dot(dir));
    if (off.lengthSq() < 1e-8) {
      // membre tendu : le plan du repos, sinon genou vers l'avant, coude vers l'arrière
      const ra = a.userData.restW, rb = b.userData.restW, rc = c.userData.restW;
      const rd = rc.clone().sub(ra).normalize();
      off.copy(rb).sub(ra).addScaledVector(rd, -rb.clone().sub(ra).dot(rd));
      if (off.lengthSq() < 1e-8) off.set(0, 0, chainId.startsWith('foot') ? 1 : -1);
    }
    return out.copy(pb).addScaledVector(off.normalize(), l * 0.55);
  }

  // Tourne un os du plus petit arc qui amène la direction `from` sur `to` (espace figure).
  aim(b, from, to) {
    _q.setFromUnitVectors(from, to);
    const parentQ = this.figureQuat(b.parent);
    const wq = parentQ.clone().multiply(b.quaternion);
    b.quaternion.copy(parentQ.invert().multiply(_q.multiply(wq)));
    b.updateMatrixWorld(true);
  }

  // ---------------------------------------------------------------- picking
  // Os dominant au point touché du low (somme des poids des trois sommets, pondérée par les barycentriques).
  boneAtFace(face, bary) {
    const acc = new Map();
    [face.a, face.b, face.c].forEach((vi, k) => {
      const w = bary ? bary.getComponent(k) : 1 / 3;
      for (let j = 0; j < 4; j++) {
        const idx = this.lowSkin.index.getComponent(vi, j), wt = this.lowSkin.weight.getComponent(vi, j);
        if (wt > 0) acc.set(idx, (acc.get(idx) || 0) + wt * w);
      }
    });
    let best = -1, bw = -1;
    for (const [i, w] of acc) if (w > bw) { bw = w; best = i; }
    return this.bones[best];
  }

  // Géométrie posée (pour l'export STL) : skinning appliqué sur le CPU, en coordonnées monde.
  bakedMeshes(names) {
    this.root.updateMatrixWorld(true);
    const out = [];
    for (const n of names) {
      const m = this.meshes[n];
      if (!m) continue;
      const src = m.geometry, pos = src.attributes.position, arr = new Float32Array(pos.count * 3);
      m.skeleton.update();
      for (let i = 0; i < pos.count; i++) {
        m.getVertexPosition(i, _v);
        _v.applyMatrix4(m.matrixWorld);
        arr[i * 3] = _v.x; arr[i * 3 + 1] = _v.y; arr[i * 3 + 2] = _v.z;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
      g.setIndex(src.index.clone());
      out.push(new THREE.Mesh(g));
    }
    return out;
  }
}
