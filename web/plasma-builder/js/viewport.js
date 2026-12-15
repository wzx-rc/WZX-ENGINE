// Viewport du Plasma Builder.
// - Rendu natif (app Windows, Builder) : PlasmaView.exe, le moteur vp3d de WZX ENGINE (DirectX 12 + ray tracing), est
//   dessiné sous la page. three.js ne dessine plus que les aides (gizmo, contrôleurs, grille, pièce en main), testées
//   contre la profondeur des surfaces, et garde la sélection à la souris. La scène part au natif par nativeview.js.
//   Qualités : temps réel (raster, SSAO), HQ (raster + ombres, occlusion et reflets tracés), path tracing.
// - Rendu simple (Rig Lab, Importer, navigateur, ou si le natif manque) : three.js standard, environnement, une
//   lumière ombrée, mêmes fonds, sol, cyclo et LookDev balls.
// Les réglages (espace Lighting) sont les mêmes pour les deux : HDRI et sa rotation, intensité, fond uni / dégradé /
// HDRI, sol / cyclo, LookDev balls (grise et chrome), exposition, transformée, vignettage, occlusion.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { MayaGizmo } from './gizmo.js';
import { createNavUI } from './navui.js';
import { NativeSync, isNativeSurface } from './nativeview.js';

// Clay : la résine grise du builder (sa couleur se règle dans l'espace Lighting).
const RESIN = { color: 0x8f9297, roughness: 0.56, metalness: 0, clearcoat: 0.12, clearcoatRoughness: 0.55 };
const PAINT = {
  skin: { color: 0x5b7a37, roughness: 0.62, metalness: 0, sheen: 0.3, sheenColor: 0x9fbf6a },
  metal: { color: 0x7d7f84, roughness: 0.42, metalness: 0.85 },
  leather: { color: 0x4a3122, roughness: 0.7, metalness: 0 },
  cloth: { color: 0x4f4b3b, roughness: 0.85, metalness: 0 },
  wood: { color: 0x5e3f25, roughness: 0.75, metalness: 0 },
  bone: { color: 0xd9cfb3, roughness: 0.5, metalness: 0 },
  stone: { color: 0x6f6c66, roughness: 0.9, metalness: 0 },
  eye: { color: 0xd8322a, roughness: 0.3, metalness: 0, emissive: 0x9a1a14 },
  imported: { color: 0x8f9297, roughness: 0.56, metalness: 0 },
};

export const TONEMAPPERS = [{ name: 'ACES' }, { name: 'AgX' }, { name: 'AgX Punchy' }, { name: 'Standard' }];
export const QUALITIES = ['rt', 'hq', 'pt'];

// Réglages de l'espace Lighting (enregistrés dans plasmaork.lighting). hdri : 'sky' (ciel procédural), 'app:<fichier>'
// (HDRI fournis avec l'app) ou 'file:<chemin>' (fichier chargé par l'utilisateur).
export const LIGHT_DEFAULTS = {
  quality: 'rt',
  hdri: '', envIntensity: 1, envRotation: 0, envSun: true,
  background: 'solid', bgColor: '#1b1d21', bgColor2: '#08090a',
  ground: 'floor', groundColor: '#5a5c60', groundRoughness: 0.7,
  lookdevBalls: false, ballsSide: 'right', ballsScale: 1,
  clayColor: '#8f9297',
  ev: 0, tonemapper: 0, vignette: 0.12, ao: true, aoRadius: 0.05,
  samples: 1024, bounces: 6, denoise: true,
};
export const RENDER_DEFAULTS = LIGHT_DEFAULTS;

// '#rrggbb' -> sRGB 0..1 (le natif fait lui-même le passage en linéaire et l'inverse de la transformée pour le fond)
const srgb = hex => { const n = parseInt(String(hex || '#000000').slice(1), 16) || 0; return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
const DEPTH_ONLY = new THREE.MeshBasicMaterial({ colorWrite: false });
const BLACK = new THREE.MeshBasicMaterial({ color: 0x000000 });
const WHITE = new THREE.MeshBasicMaterial({ color: 0xffffff });

// Fond studio courbe : sol devant, quart de cercle, mur derrière (même profil que le natif).
function cycloGeometry(h) {
  const W = 40, F = 4 * h, B = 2.2 * h, r = 1.3 * h, H = 6 * h, N = 28;
  const prof = [[F, 0, 0, 1]];
  for (let k = 0; k <= N; k++) { const a = 0.5 * Math.PI * k / N; prof.push([-B + r - r * Math.sin(a), r - r * Math.cos(a), Math.sin(a), Math.cos(a)]); }
  prof.push([-B, H, 1, 0]);
  const pos = [], nrm = [], idx = [];
  for (const [z, y, nz, ny] of prof) { pos.push(-W / 2, y, z, W / 2, y, z); nrm.push(0, ny, nz, 0, ny, nz); }
  for (let i = 0; i + 1 < prof.length; i++) { const a = i * 2, b = a + 1, c = a + 3, d = a + 2; idx.push(a, b, c, a, c, d); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex(idx);
  return g;
}

// Ciel procédural simple pour le rendu three.js (le natif a le sien).
function skyTexture() {
  const w = 256, h = 128, d = new Float32Array(w * h * 4);
  const sun = new THREE.Vector3(Math.cos(0.6) * Math.sin(2.4), Math.sin(0.6), Math.cos(0.6) * Math.cos(2.4));
  const v = new THREE.Vector3();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const th = (y + 0.5) / h * Math.PI, ph = (x + 0.5) / w * Math.PI * 2;
    v.set(Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph));
    const up = v.y, i = (y * w + x) * 4;
    let c = up > 0 ? [0.25 + 0.35 * (1 - up), 0.45 + 0.3 * (1 - up), 0.85 + 0.1 * (1 - up)] : [0.22, 0.2, 0.18];
    const s = Math.max(0, v.dot(sun));
    if (s > 0.9995) c = [60, 55, 48];
    else c = c.map((k, j) => k + Math.pow(s, 64) * [1.5, 1.3, 1.0][j]);
    d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 1;
  }
  const t = new THREE.DataTexture(d, w, h, THREE.RGBAFormat, THREE.FloatType);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.flipY = true;
  t.needsUpdate = true;
  return t;
}

// Contour de sélection du rendu three.js : masque des meshes marqués outline, bord dessiné par-dessus l'image.
class Outline {
  constructor() {
    this.rt = new THREE.WebGLRenderTarget(1, 1);
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { mask: { value: null }, texel: { value: new THREE.Vector2() }, color: { value: new THREE.Color(0xf2c230) } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D mask; uniform vec2 texel; uniform vec3 color; varying vec2 vUv;
        void main() {
          float c = texture2D(mask, vUv).r, m = 0.0;
          for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) m = max(m, texture2D(mask, vUv + vec2(float(i), float(j)) * texel).r);
          float a = clamp(m - c, 0.0, 1.0);
          if (a < 0.01) discard;
          gl_FragColor = vec4(color, a);
        }`,
      transparent: true, depthTest: false, depthWrite: false,
    }));
  }
  render(r, scene, camera, size) {
    const swapped = [];
    let any = false;
    scene.traverseVisible(o => {
      if (!o.isMesh || o.userData.rasterOnly) return;
      swapped.push([o, o.material, o.visible]);
      if (o.userData.helper) o.visible = false;
      else o.material = o.userData.outline ? WHITE : BLACK;
      any ||= !!o.userData.outline;
    });
    if (any) {
      if (this.rt.width !== size.x || this.rt.height !== size.y) this.rt.setSize(size.x, size.y);
      const bg = scene.background, tm = r.toneMapping, sm = r.shadowMap.autoUpdate;
      scene.background = null; r.shadowMap.autoUpdate = false;
      r.setRenderTarget(this.rt); r.setClearColor(0x000000, 1); r.clear(); r.render(scene, camera);
      r.setRenderTarget(null); r.setClearColor(0x000000, 0);
      scene.background = bg; r.toneMapping = tm; r.shadowMap.autoUpdate = sm;
    }
    for (const [o, m, v] of swapped) { o.material = m; o.visible = v; }
    if (!any) return;
    this.quad.material.uniforms.mask.value = this.rt.texture;
    this.quad.material.uniforms.texel.value.set(1 / size.x, 1 / size.y);
    const ac = r.autoClear; r.autoClear = false;
    this.quad.render(r);
    r.autoClear = ac;
  }
}

export class Viewport {
  // opts.native : la page veut le rendu natif quand l'app Windows le propose (Builder).
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.setClearColor(0x000000, 0);

    this.scene = new THREE.Scene();
    this.overlay = new THREE.Scene();
    this.settings = { ...LIGHT_DEFAULTS };
    if (!opts.native) this.settings.ground = 'none';   // Rig Lab, Importer : ombre portée seule, comme avant
    this.mode = 'resin';
    this.materials = new Map();
    this.quality = 'rt';
    this.unitsPerMeter = 61;
    this.floorY = null;          // hauteur du sol (sinon le point le plus bas de la figurine)
    this.stats = null;           // statistiques du natif (fps, spp…)
    this.onNative = null;        // la page suit l'état du natif ('starting' | 'on' | 'off' | 'error', message)
    this.onHdri = null;          // HDRI chargé : { ok, name, rotation proposée }
    this.backend = 'basic';
    this.nativeState = 'off';

    // environnement studio de three.js : rendu simple, et aides éclairées (pièce en main) en rendu natif
    this.pmrem = new THREE.PMREMGenerator(r);
    this.roomEnv = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = this.roomEnv;
    this.envTex = null;          // HDRI du rendu simple (PMREM) et son image (fond HDRI)
    this.envBg = null;
    this.envKey = '';

    // scène du rendu simple : lumière ombrée, sol, cyclo, LookDev balls (le natif a les siens)
    const stage = this.stage = new THREE.Group();
    stage.userData.rasterOnly = true;
    this.scene.add(stage);
    const key = this.key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.02;
    stage.add(key, key.target);
    const tag = m => { m.userData.rasterOnly = true; return m; };
    this.catcher = tag(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.5, depthWrite: false })));
    this.catcher.rotation.x = -Math.PI / 2;
    this.catcher.receiveShadow = true;
    this.groundMat = new THREE.MeshStandardMaterial({ color: 0x5a5c60, roughness: 0.7 });
    this.floor = tag(new THREE.Mesh(new THREE.CircleGeometry(40, 96), this.groundMat));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.cyclo = tag(new THREE.Mesh(new THREE.BufferGeometry(), this.groundMat));
    this.cyclo.receiveShadow = true;
    this.cycloH = 0;
    const ball = new THREE.SphereGeometry(1, 64, 32);
    this.balls = [
      tag(new THREE.Mesh(ball, new THREE.MeshStandardMaterial({ color: new THREE.Color(0.18, 0.18, 0.18), roughness: 0.85 }))),
      tag(new THREE.Mesh(ball, new THREE.MeshStandardMaterial({ color: 0xf5f5f7, metalness: 1, roughness: 0.02 }))),
    ];
    for (const b of this.balls) b.castShadow = b.receiveShadow = true;
    stage.add(this.catcher, this.floor, this.cyclo, ...this.balls);
    this.bounds = new THREE.Box3(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 2, 0.5));
    this.boundsAt = -1e9;
    this.outline = new Outline();

    this.grid = new THREE.GridHelper(4, 40, 0x3a3c42, 0x26282d);
    this.grid.position.y = -0.099;
    this.grid.visible = false;
    this.overlay.add(this.grid);

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.05, 100);
    this.camera.position.set(2.4, 2.0, 4.6);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 1.05, 0);
    this.controls.enableDamping = true;
    this.controls.minDistance = 0.25;
    this.controls.maxDistance = 12;
    // Navigation demandée par Wzx : clic gauche tourner, clic milieu déplacer, clic droit zoom (glisser), F cadrer.
    // Un clic gauche sans glisser (moins de 4 px) sélectionne toujours ; le gizmo coupe la caméra pendant qu'on le tire.
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.DOLLY };
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };

    this.gizmo = new MayaGizmo(this.camera, canvas);   // gizmo façon Maya (gizmo.js)
    this.gizmo.setSize(0.8);
    this.gizmo.setSpace('local');
    this.gizmo.addEventListener('dragging-changed', e => { this.controls.enabled = !e.value; });
    this.gizmo.blocked = e => this.navBlocks(e);
    this.overlay.add(this.gizmo.getHelper());
    // Navigation façon Maya : Alt + clic gauche / milieu / droit = tourner / déplacer / zoom, sans sélectionner.
    // navTool : outil de la barre de navigation ('orbit' | 'pan' | 'zoom' | 'pivot'), le clic gauche fait ce geste.
    this.navTool = null;
    this.onFocus = null;      // cadrer la sélection (F, bouton Cadrer), fourni par la page
    this.home = null;         // vue de départ (maison du ViewCube)
    // Alt + clic droit : zoom comme Maya (glisser à droite / en bas = avancer, à gauche / en haut = reculer),
    // vers le centre de rotation, sans limite trop proche.
    canvas.addEventListener('pointerdown', e => {
      if (!(e.altKey && e.button === 2)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      canvas.setPointerCapture(e.pointerId);
      this.camAnim = null;
      let x = e.clientX, y = e.clientY;
      const mv = ev => {
        const d = (ev.clientX - x) + (ev.clientY - y); x = ev.clientX; y = ev.clientY;
        const off = this.camera.position.clone().sub(this.controls.target);
        off.setLength(THREE.MathUtils.clamp(off.length() * Math.exp(-d * 0.006), this.controls.minDistance, this.controls.maxDistance));
        this.camera.position.copy(this.controls.target).add(off);
      };
      const up = () => { canvas.removeEventListener('pointermove', mv); canvas.removeEventListener('pointerup', up); };
      canvas.addEventListener('pointermove', mv); canvas.addEventListener('pointerup', up);
    }, true);
    // Shift + clic droit glissé : tourne l'HDRI (la lumière) comme Substance Painter.
    canvas.addEventListener('pointerdown', e => {
      if (!(e.shiftKey && !e.altKey && e.button === 2)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      canvas.setPointerCapture(e.pointerId);
      let x = e.clientX;
      canvas.style.cursor = 'ew-resize';
      const mv = ev => {
        const dx = ev.clientX - x; x = ev.clientX;
        const T = Math.PI * 2;
        this.setRender({ envRotation: (((this.settings.envRotation + dx * 0.01) % T) + T) % T });
      };
      const up = () => {
        canvas.removeEventListener('pointermove', mv); canvas.removeEventListener('pointerup', up);
        canvas.style.cursor = '';
        canvas.dispatchEvent(new CustomEvent('plasma-light', { bubbles: true }));
      };
      canvas.addEventListener('pointermove', mv); canvas.addEventListener('pointerup', up);
    }, true);
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('pointerdown', e => {
      const L = this.navTool === 'pan' ? THREE.MOUSE.PAN : this.navTool === 'zoom' ? THREE.MOUSE.DOLLY : THREE.MOUSE.ROTATE;
      this.controls.mouseButtons.LEFT = e.altKey ? THREE.MOUSE.ROTATE : L;
      if (e.altKey || this.navTool) this.controls.enabled = true;
    }, true);
    this.nav = createNavUI(this);

    this.clock = new THREE.Clock();
    this.onFrame = null;
    this.camAnim = null;
    this.size = new THREE.Vector2(1, 1);
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
    this.applyBasic();
    r.setAnimationLoop(() => this.frame());
    if (opts.native && window.plasmaDesktop?.native?.available) this.startNative();
  }

  // ---------------------------------------------------------------- matériaux (clay, texture, filaire)
  material(tag) {
    const key = this.mode + ':' + tag;
    if (!this.materials.has(key)) {
      const base = this.mode === 'paint' ? (PAINT[tag] || PAINT.imported) : RESIN;
      const m = new THREE.MeshPhysicalMaterial(base);
      if (this.mode !== 'paint') m.color.set(this.settings.clayColor || RESIN.color);
      if (this.mode === 'wire') m.wireframe = true;
      this.materials.set(key, m);
    }
    return this.materials.get(key);
  }
  setMode(mode) { this.mode = mode; this.pushSettings(); }

  // ---------------------------------------------------------------- réglages (espace Lighting)
  setRender(patch) {
    const prev = this.settings;
    this.settings = { ...prev, ...patch };
    const s = this.settings;
    if (!QUALITIES.includes(s.quality)) s.quality = 'rt';
    if ('quality' in patch) this.quality = s.quality;
    if (patch.clayColor && patch.clayColor !== prev.clayColor)
      for (const [k, m] of this.materials) if (!k.startsWith('paint:')) m.color.set(s.clayColor);
    if ('hdri' in patch && patch.hdri !== prev.hdri) this.hdriChanged = true;
    this.applyBasic();
    this.pushSettings();
  }
  async setQuality(q) { this.setRender({ quality: q }); }
  rotateLight(step = Math.PI / 4) {
    const T = Math.PI * 2;
    this.setRender({ envRotation: (((this.settings.envRotation + step) % T) + T) % T });
  }
  // Le path tracing n'existe qu'en rendu natif.
  get canPathTrace() { return this.backend === 'native'; }
  get spp() { return this.backend === 'native' && this.settings.quality === 'pt' ? this.stats?.spp || 0 : 0; }

  // HDRI choisi dans la bibliothèque de l'espace Lighting : { id, path?, url?, file? } (file : File du rendu simple).
  // Le natif lit le fichier lui-même (chemin) ; le rendu simple passe par HDRLoader / EXRLoader.
  setHdri(entry, { autoRotate = false } = {}) {
    this.hdriEntry = entry || null;
    this.autoRotate = autoRotate;
    this.setRender({ hdri: entry ? entry.id : '' });
    this.hdriChanged = true;
    this.pushHdri();
    this.loadBasicEnv();
  }

  pushSettings() {
    if (this.backend !== 'native' || !this.nativeSync) return;
    const s = this.settings;
    const q = s.quality;
    this.nativeSync.send({
      cmd: 'settings',
      quality: q, ev: +s.ev, tonemapper: +s.tonemapper, vignette: +s.vignette,
      envIntensity: +s.envIntensity, envRotation: +s.envRotation, envSun: !!s.envSun,
      background: s.background, bgColor: srgb(s.bgColor), bgColor2: srgb(s.bgColor2),
      ground: s.ground, groundColor: srgb(s.groundColor), groundRoughness: +s.groundRoughness,
      lookdevBalls: !!s.lookdevBalls, ballsSide: s.ballsSide, ballsScale: +s.ballsScale,
      ao: !!s.ao, aoRadius: +s.aoRadius, samples: +s.samples, bounces: +s.bounces, denoise: !!s.denoise,
      wireframe: this.mode === 'wire' ? 1 : 0,
    });
  }
  pushHdri() {
    if (this.backend !== 'native' || !this.nativeSync || !this.hdriChanged) return;
    this.hdriChanged = false;
    const e = this.hdriEntry;
    if (e && e.path) this.nativeSync.send({ cmd: 'hdri', path: e.path });
    else this.nativeSync.send({ cmd: 'hdri', sky: true });
  }

  // ---------------------------------------------------------------- rendu natif
  async startNative() {
    const api = window.plasmaDesktop.native;
    this.nativeApi = api;
    this.setNativeState('starting');
    api.onEvent(ev => this.onNativeEvent(ev));
    let res;
    try { res = await api.start(); } catch (err) { res = { ok: false, error: err.message }; }
    if (!res?.ok) { this.setNativeState('error', res?.error || tr('PlasmaView.exe introuvable', 'PlasmaView.exe not found')); this.loadBasicEnv(); return; }
    if (res.ready) this.onNativeEvent({ ev: 'ready', ...res.ready });
  }
  setNativeState(st, msg = '') {
    this.nativeState = st;
    this.nativeMsg = msg;
    this.onNative?.(st, msg);
  }
  onNativeEvent(ev) {
    switch (ev.ev) {
      case 'ready':
        this.nativeInfo = ev;
        this.nativeSync = new NativeSync(this.nativeApi, this);
        this.nativeSync.reset();
        this.setBackend('native');
        this.hdriChanged = true;
        this.pushSettings();
        this.pushHdri();
        this.setNativeState('on', ev.adapter || '');
        break;
      case 'stats': this.stats = ev; break;
      case 'hdri':
        if (ev.ok && this.autoRotate) { this.autoRotate = false; this.setRender({ envRotation: ((ev.rotation % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) }); }
        this.onHdri?.(ev);
        break;
      case 'error':
        console.warn('[PlasmaView]', ev.msg);
        if (ev.fatal || /^moteur|fenêtre|CreateWindow/.test(ev.msg || '')) { this.setNativeState('error', ev.msg); this.setBackend('basic'); this.loadBasicEnv(); }
        break;
      case 'exit':
        this.nativeSync = null;
        this.setNativeState('error', tr(`Le rendu natif s'est arrêté (code ${ev.code})`, `Native rendering stopped (code ${ev.code})`));
        this.setBackend('basic');
        this.loadBasicEnv();
        break;
    }
  }
  setBackend(b) {
    if (this.backend === b) return;
    this.backend = b;
    document.documentElement.classList.toggle('native-vp', b === 'native');
    if (b !== 'native') this.clearHole();
    this.holeKey = '';
    this.applyBasic();
    this.loadBasicEnv();
  }

  // La page est opaque partout sauf sur le viewport, où le natif se voit à travers (css : html.native-vp).
  updateHole() {
    const vp = this.canvas.parentElement, r = vp.getBoundingClientRect();
    const panel = vp.closest('.viewport-panel');
    const pr = panel ? panel.getBoundingClientRect() : null;
    const key = [r.left, r.top, r.width, r.height, pr?.left, pr?.top].map(x => Math.round(x || 0)).join();
    if (key === this.holeKey) return;
    this.holeKey = key;
    const rad = parseFloat(getComputedStyle(vp).borderTopLeftRadius) || 0;
    const hole = (x, y, w, h) => {
      const k = Math.min(rad, w / 2, h / 2);
      return `path(evenodd, "M-50000 -50000 H50000 V50000 H-50000 Z M${x + k} ${y} H${x + w - k} A${k} ${k} 0 0 1 ${x + w} ${y + k} V${y + h - k} A${k} ${k} 0 0 1 ${x + w - k} ${y + h} H${x + k} A${k} ${k} 0 0 1 ${x} ${y + h - k} V${y + k} A${k} ${k} 0 0 1 ${x + k} ${y} Z")`;
    };
    const st = document.documentElement.style;
    st.setProperty('--vp-hole-page', hole(r.left, r.top, r.width, r.height));
    if (panel) st.setProperty('--vp-hole-panel', hole(r.left - pr.left - panel.clientLeft, r.top - pr.top - panel.clientTop, r.width, r.height));
  }
  clearHole() {
    const st = document.documentElement.style;
    st.removeProperty('--vp-hole-page');
    st.removeProperty('--vp-hole-panel');
  }

  frameNative() {
    const ns = this.nativeSync, r = this.renderer;
    this.updateHole();
    ns.syncRect(this.canvas.parentElement);
    ns.syncCamera(this.camera, this.controls.target);
    ns.sync(this.scene, { floorY: this.floorY });
    // three.js : profondeur des surfaces du natif (les aides passent derrière la figurine), puis les aides
    const saved = [];
    this.scene.traverseVisible(o => { if (isNativeSurface(o)) { saved.push([o, o.material]); o.material = DEPTH_ONLY; } });
    const bg = this.scene.background;
    this.scene.background = null;
    this.stage.visible = false;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1;
    r.shadowMap.autoUpdate = false;
    r.setClearColor(0x000000, 0);
    r.clear();
    r.render(this.scene, this.camera);
    r.shadowMap.autoUpdate = true;
    this.scene.background = bg;
    for (const [o, m] of saved) o.material = m;
  }

  // ---------------------------------------------------------------- rendu simple (three.js)
  applyBasic() {
    const s = this.settings, r = this.renderer;
    const native = this.backend === 'native';
    this.stage.visible = !native;
    if (native) { this.scene.background = null; this.scene.environment = this.roomEnv; this.scene.environmentIntensity = 1; return; }
    const TM = [THREE.ACESFilmicToneMapping, THREE.AgXToneMapping, THREE.AgXToneMapping, THREE.LinearToneMapping];
    r.toneMapping = TM[+s.tonemapper] ?? THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = Math.pow(2, +s.ev) * (+s.tonemapper === 2 ? 1.1 : 1);
    const env = this.envTex || this.roomEnv;
    this.scene.environment = env;
    this.scene.environmentIntensity = +s.envIntensity;
    this.scene.environmentRotation.set(0, +s.envRotation, 0);
    if (s.background === 'hdri') {
      this.scene.background = this.envBg || env;
      this.scene.backgroundIntensity = +s.envIntensity;
      this.scene.backgroundRotation.set(0, +s.envRotation, 0);
      this.scene.backgroundBlurriness = 0;
    } else if (s.background === 'gradient') {
      const key = s.bgColor + s.bgColor2;
      if (this.gradKey !== key) {
        this.gradKey = key;
        const c = document.createElement('canvas'); c.width = 4; c.height = 256;
        const g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 256);
        gr.addColorStop(0, s.bgColor); gr.addColorStop(1, s.bgColor2);
        g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
        this.gradTex?.dispose();
        this.gradTex = new THREE.CanvasTexture(c);
        this.gradTex.colorSpace = THREE.SRGBColorSpace;
      }
      this.scene.background = this.gradTex;
    } else {
      this.scene.background = new THREE.Color(s.bgColor);
    }
    this.groundMat.color.set(s.groundColor);
    this.groundMat.roughness = +s.groundRoughness;
    this.placeStage();
  }

  async loadBasicEnv() {
    // en rendu natif (ou pendant son démarrage) l'HDRI est lu par le moteur : rien à charger ici
    if (this.backend === 'native' || this.nativeState === 'starting') return;
    const e = this.hdriEntry, key = e ? e.id : '';
    if (key === this.envKey) return;
    this.envKey = key;
    let tex = null;
    try {
      if (e && e.id === 'sky') tex = skyTexture();
      else if (e && (e.url || e.file)) {
        const name = (e.file?.name || e.url || '').toLowerCase();
        const loader = /\.exr(\?|$)/.test(name) ? new EXRLoader() : /\.hdr(\?|$)/.test(name) ? new HDRLoader() : new THREE.TextureLoader();
        if (e.file) { const u = URL.createObjectURL(e.file); try { tex = await loader.loadAsync(u); } finally { URL.revokeObjectURL(u); } }
        else tex = await loader.loadAsync(e.url);
        if (loader instanceof THREE.TextureLoader) tex.colorSpace = THREE.SRGBColorSpace;
      }
    } catch (err) { console.warn('HDRI', err); tex = null; }
    if (key !== this.envKey) return;   // un autre choix est arrivé entre-temps
    this.envTex?.dispose(); this.envBg?.dispose();
    this.envTex = this.envBg = null;
    if (tex) {
      tex.mapping = THREE.EquirectangularReflectionMapping;
      this.envBg = tex;
      this.envTex = this.pmrem.fromEquirectangular(tex).texture;
    }
    this.onHdri?.({ ok: !!tex || !e, name: e?.name || '' });
    this.applyBasic();
  }

  // Cadre de la figurine (sans aides ni scène du rendu simple) : sol, cyclo, balls et lumière se placent dessus.
  figureBounds() {
    const box = new THREE.Box3(), b = new THREE.Box3();
    this.scene.traverseVisible(o => {
      if (!o.isMesh || o.userData.helper || o.userData.rasterOnly) return;
      if (o.isSkinnedMesh) { if (!o.boundingBox) o.computeBoundingBox(); b.copy(o.boundingBox).applyMatrix4(o.matrixWorld); }
      else { if (!o.geometry.boundingBox) o.geometry.computeBoundingBox(); b.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld); }
      box.union(b);
    });
    return box;
  }
  placeStage() {
    const s = this.settings, bx = this.bounds;
    const floorY = this.floorY ?? bx.min.y;
    const h = Math.max(bx.max.y - floorY, 0.05);
    const cx = (bx.min.x + bx.max.x) / 2, cz = (bx.min.z + bx.max.z) / 2;
    this.catcher.visible = s.ground === 'none';
    this.catcher.position.set(cx, floorY + 0.0005, cz);
    this.catcher.scale.setScalar(h * 6);
    this.floor.visible = s.ground === 'floor';
    this.floor.position.set(cx, floorY - 0.002 * h, cz);
    this.cyclo.visible = s.ground === 'cyclo';
    if (this.cyclo.visible && Math.abs(h - this.cycloH) > 0.05 * this.cycloH) {
      this.cycloH = h;
      this.cyclo.geometry.dispose();
      this.cyclo.geometry = cycloGeometry(h);
    }
    this.cyclo.position.set(cx, floorY - 0.002 * h, cz);
    const r = 0.09 * h * Math.max(0.2, +s.ballsScale), left = s.ballsSide === 'left';
    const x0 = left ? bx.min.x - 0.3 * h - r : bx.max.x + 0.3 * h + r, step = (left ? -1 : 1) * 2.6 * r;
    this.balls.forEach((b, k) => { b.visible = !!s.lookdevBalls; b.scale.setScalar(r); b.position.set(x0 + step * k, floorY + r, cz); });
    // lumière principale : vient du haut de l'HDRI tourné (en face, à droite), ombre serrée sur la figurine
    const a = +s.envRotation + 0.6, d = h * 4;
    this.key.position.set(cx + Math.sin(a) * d * 0.7, floorY + d * 0.8, cz + Math.cos(a) * d * 0.7);
    this.key.target.position.set(cx, floorY + h * 0.45, cz);
    this.key.intensity = 2.2 * +s.envIntensity * (s.envSun ? 1 : 0.35);
    const sc = this.key.shadow.camera, ext = Math.max(h, bx.max.x - bx.min.x, bx.max.z - bx.min.z) * 0.9 + (s.lookdevBalls ? 6 * r : 0);
    sc.left = -ext; sc.right = ext; sc.top = ext; sc.bottom = -ext; sc.near = d * 0.2; sc.far = d * 2.5;
    sc.updateProjectionMatrix();
  }

  frameBasic() {
    const r = this.renderer, now = performance.now();
    if (now - this.boundsAt > 400) {
      this.boundsAt = now;
      const b = this.figureBounds();
      if (!b.isEmpty() && (!b.min.equals(this.bounds.min) || !b.max.equals(this.bounds.max))) { this.bounds.copy(b); this.placeStage(); }
    }
    r.setClearColor(0x000000, 0);
    r.clear();
    r.render(this.scene, this.camera);
    this.outline.render(r, this.scene, this.camera, r.getDrawingBufferSize(this.size));
  }

  // ---------------------------------------------------------------- vue
  resize() {
    const p = this.canvas.parentElement;
    const w = Math.max(1, p.clientWidth), h = Math.max(1, p.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // Un clic qui navigue (Alt, ou outil de la barre de navigation) ne sélectionne rien et ne prend pas le gizmo.
  navBlocks(e) { return !!(e && e.altKey) || !!this.navTool; }
  setNavTool(t) { this.navTool = t || null; this.canvas.style.cursor = t === 'pivot' ? 'crosshair' : t ? 'grab' : ''; }

  // Cadre l'objet depuis une direction (vues caméra), avec une transition douce. Comme le F de Maya : la boîte de
  // ce qui est visible (sans les aides), pose courante comprise, tient dans l'écran et devient le centre de rotation.
  frameObject(obj, dir = null, instant = false) {
    const box = new THREE.Box3();
    obj.updateWorldMatrix(true, true);
    obj.traverseVisible(o => {
      if (!o.isMesh || o.userData.helper || o.userData.rasterOnly) return;
      if (o.isSkinnedMesh) { o.computeBoundingBox(); box.union(o.boundingBox.clone().applyMatrix4(o.matrixWorld)); return; }
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
    });
    if (box.isEmpty()) box.setFromObject(obj);
    if (box.isEmpty()) return;
    if (instant && !this.home) this.home = { obj, dir: dir ? dir.clone() : null };
    this.frameSphere(box.getBoundingSphere(new THREE.Sphere()), dir, instant);
  }
  // Cadre des points (os sélectionnés…), avec un rayon minimal.
  framePoints(points, minR = 0.05, dir = null) {
    if (!points.length) return;
    const s = new THREE.Sphere().setFromPoints(points);
    s.radius = Math.max(s.radius, minR);
    this.frameSphere(s, dir);
  }
  frameSphere(sph, dir = null, instant = false) {
    const c = sph.center, d = dir ? dir.clone().normalize() : this.camera.position.clone().sub(this.controls.target).normalize();
    const vf = THREE.MathUtils.degToRad(this.camera.fov);
    const hf = 2 * Math.atan(Math.tan(vf / 2) * this.camera.aspect);
    const dist = THREE.MathUtils.clamp(sph.radius / Math.sin(Math.min(vf, hf) / 2) * 1.05, this.controls.minDistance * 0.3, this.controls.maxDistance);
    const to = c.clone().addScaledVector(d, dist);
    if (instant) { this.camera.position.copy(to); this.controls.target.copy(c); return; }
    this.camAnim = { t: 0, fromP: this.camera.position.clone(), toP: to, fromT: this.controls.target.clone(), toT: c.clone() };
  }
  focus() { if (this.onFocus) this.onFocus(); else if (this.home) this.frameObject(this.home.obj); }
  // Focus façon Maya pour un perso : la sélection devient le centre de rotation, mais la caméra recule assez pour
  // garder tout le personnage (whole) à l'écran.
  focusAt(center, whole) {
    const box = new THREE.Box3();
    whole.updateWorldMatrix(true, true);
    whole.traverseVisible(o => {
      if (!o.isMesh || o.userData.helper || o.userData.rasterOnly) return;
      if (o.isSkinnedMesh) { o.computeBoundingBox(); box.union(o.boundingBox.clone().applyMatrix4(o.matrixWorld)); return; }
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
      box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
    });
    if (box.isEmpty()) return;
    // distance qui cadre la boîte du perso (hauteur et largeur), plus le décalage du nouveau centre
    const s = box.getSize(new THREE.Vector3()), bc = box.getCenter(new THREE.Vector3());
    const vf = THREE.MathUtils.degToRad(this.camera.fov), t = Math.tan(vf / 2);
    const off = Math.abs(center.y - bc.y), offx = Math.hypot(center.x - bc.x, center.z - bc.z);
    // demandé : 50 % plus près que le cadrage du perso entier
    const dist = (Math.max((s.y / 2 + off) / t, (Math.max(s.x, s.z) / 2 + offx) / t / this.camera.aspect) * 1.02 + Math.max(s.x, s.z) / 4) * 0.5;
    const d = this.camera.position.clone().sub(this.controls.target).normalize();
    this.camAnim = { t: 0, fromP: this.camera.position.clone(), toP: center.clone().addScaledVector(d, THREE.MathUtils.clamp(dist, this.controls.minDistance, this.controls.maxDistance)), fromT: this.controls.target.clone(), toT: center.clone() };
  }
  homeView() { if (this.home) this.frameObject(this.home.obj, this.home.dir || new THREE.Vector3(0.55, 0.25, 1)); }
  // Vue alignée depuis une direction (ViewCube) : même centre, même distance, rotation en arc de cercle.
  viewFrom(dir) {
    const t = this.controls.target, off = this.camera.position.clone().sub(t);
    const to = dir.clone().normalize();
    if (Math.abs(to.y) > 0.999) to.z += 0.002 * (to.z >= 0 ? 1 : -1) || 0.002;
    to.normalize();
    this.camAnim = { t: 0, orbit: true, from: off.clone(), q: new THREE.Quaternion().setFromUnitVectors(off.clone().normalize(), to), fromT: t.clone(), toT: t.clone() };
  }

  frame() {
    const dt = Math.min(this.clock.getDelta(), 0.1);
    if (this.camAnim) {
      const a = this.camAnim;
      a.t = Math.min(1, a.t + dt * 2.5);
      const k = 1 - Math.pow(1 - a.t, 3);
      this.controls.target.lerpVectors(a.fromT, a.toT, k);
      if (a.orbit) this.camera.position.copy(a.from).applyQuaternion(new THREE.Quaternion().slerp(a.q, k)).add(this.controls.target);
      else this.camera.position.lerpVectors(a.fromP, a.toP, k);
      if (a.t >= 1) this.camAnim = null;
    }
    this.controls.update();
    if (this.onFrame) this.onFrame(dt);
    const r = this.renderer;
    this.scene.updateMatrixWorld();
    if (this.backend === 'native' && this.nativeSync) this.frameNative();
    else this.frameBasic();
    r.autoClear = false;
    this.gizmo.update();
    r.render(this.overlay, this.camera);
    this.nav?.update();
    r.autoClear = true;
  }
}

// Petit moteur de vignettes (three.js) : environnement studio, une lumière, fond dégradé, rendu hors écran en PNG.
export class Thumbs {
  constructor(w = 160, h = 200) {
    this.canvas = document.createElement('canvas');
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(1);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x000000, 0);
    this.scene = new THREE.Scene();
    const pm = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.9;
    const c = document.createElement('canvas'); c.width = 4; c.height = 128;
    const g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 128);
    gr.addColorStop(0, '#26282d'); gr.addColorStop(1, '#16171a');
    g.fillStyle = gr; g.fillRect(0, 0, 4, 128);
    this.scene.background = new THREE.CanvasTexture(c);
    this.scene.background.colorSpace = THREE.SRGBColorSpace;
    this.key = new THREE.DirectionalLight(0xffffff, 1.6);
    this.scene.add(this.key, this.key.target);
    this.camera = new THREE.PerspectiveCamera(28, w / h, 0.01, 50);
    this.mode = 0;
    this.setSize(w, h);
  }

  setSize(w, h) {
    this.w = w; this.h = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // obj : un Object3D déjà construit (les meshes peuvent être partagés, il n'est pas modifié).
  render(obj, dir = new THREE.Vector3(0.45, 0.25, 1), pad = 1.12) {
    const parent = obj.parent;
    this.scene.add(obj);
    obj.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj);
    const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3());
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const r = Math.max(s.y, s.x / this.camera.aspect, s.z * 0.8) / 2;
    const dist = r / Math.tan(fov / 2) * pad + Math.max(s.x, s.z) / 2;
    this.camera.position.copy(c).addScaledVector(dir.clone().normalize(), dist);
    this.camera.lookAt(c);
    this.key.position.copy(this.camera.position).add(new THREE.Vector3(dist * 0.6, dist * 0.8, 0));
    this.key.target.position.copy(c);
    this.renderer.render(this.scene, this.camera);
    const url = this.canvas.toDataURL('image/png');
    this.scene.remove(obj);
    if (parent) parent.add(obj);
    return url;
  }
}
