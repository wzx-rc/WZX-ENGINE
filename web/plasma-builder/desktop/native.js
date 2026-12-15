// Viewport natif (Windows) : PlasmaView.exe, le moteur vp3d de WZX ENGINE (DirectX 12 + ray tracing), dessiné SOUS la
// page du Builder. La fenêtre de l'app est transparente au-dessus du viewport ; la page envoie la scène (maillages,
// matériaux, textures, objets, caméra, réglages Lighting) et ce module la passe à l'exe par son entrée standard :
// [u32 taille de l'en-tête JSON][u32 taille des données][JSON][données]. Ses événements (prêt, statistiques, HDRI
// chargé, erreurs) reviennent à la page, une ligne JSON par événement.
//
// L'exe et ses shaders sont dans resources\app\native\ (PlasmaView.exe, shaders\, DLL OIDN / DLSS). Variables :
// PLASMA_NATIVE=0 le coupe (retour au rendu three.js simple), PLASMA_VIEW_EXE donne un autre exe, PLASMA_VIEW_MODE
// child (défaut : fenêtre enfant tout en bas) ou under (fenêtre derrière l'app, qui la suit).
const { ipcMain, BrowserWindow } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const EXE = process.env.PLASMA_VIEW_EXE || path.join(__dirname, 'native', 'PlasmaView.exe');
const MODE = process.env.PLASMA_VIEW_MODE === 'under' ? 'under' : 'child';
const available = () => process.platform === 'win32' && process.env.PLASMA_NATIVE !== '0' && fs.existsSync(EXE);

// Messages dont seul le dernier compte : un nouveau remplace celui qui attend encore son tour (même maillage pour verts).
const LATEST = new Set(['camera', 'settings', 'rect', 'select', 'bounds', 'show']);

function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return (b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0))).toString();
}

function frame(head, payload) {
  const h = Buffer.from(JSON.stringify(head), 'utf8');
  const p = payload ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength) : Buffer.alloc(0);
  const pre = Buffer.alloc(8);
  pre.writeUInt32LE(h.length, 0);
  pre.writeUInt32LE(p.length, 4);
  return [pre, h, p];
}

class NativeView {
  constructor(win) {
    this.win = win;
    this.proc = null;
    this.queue = [];
    this.blocked = false;
    this.ready = null;
    this.buf = '';
  }

  start() {
    if (this.proc) return true;
    let p;
    try {
      p = spawn(EXE, ['--parent', hwndOf(this.win), '--mode', MODE], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch (err) {
      this.emit({ ev: 'error', fatal: true, msg: 'PlasmaView.exe : ' + err.message });
      return false;
    }
    this.proc = p;
    p.stdin.on('error', () => {});
    p.stdout.on('data', d => {
      this.buf += d.toString('utf8');
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.ev === 'ready') this.ready = ev;
        this.emit(ev);
      }
    });
    p.on('error', err => this.emit({ ev: 'error', fatal: true, msg: 'PlasmaView.exe : ' + err.message }));
    p.on('exit', code => {
      if (this.proc !== p) return;
      this.proc = null;
      this.ready = null;
      this.queue = [];
      this.blocked = false;
      this.emit({ ev: 'exit', code });
    });
    return true;
  }

  emit(ev) {
    if (!this.win.isDestroyed()) this.win.webContents.send('native:event', ev);
  }

  send(head, payload) {
    if (!this.proc) return;
    const q = this.queue;
    if (LATEST.has(head.cmd) || head.cmd === 'verts') {
      const i = q.findIndex(m => m.head.cmd === head.cmd && (head.cmd !== 'verts' || m.head.id === head.id));
      if (i >= 0) { q[i] = { head, payload }; return; }
    }
    q.push({ head, payload });
    this.pump();
  }

  pump() {
    const p = this.proc;
    while (p && !this.blocked && this.queue.length) {
      const { head, payload } = this.queue.shift();
      let ok = true;
      for (const b of frame(head, payload)) if (b.length) ok = p.stdin.write(b);
      if (!ok) {
        this.blocked = true;
        p.stdin.once('drain', () => { this.blocked = false; this.pump(); });
      }
    }
  }

  // La page s'en va (navigation, rechargement) : la scène est vidée et le viewport caché jusqu'à la suivante.
  pageLeft() {
    this.queue = [];
    if (!this.proc || this.blocked) return;
    this.send({ cmd: 'show', on: false });
    this.send({ cmd: 'reset' });
  }

  stop() {
    const p = this.proc;
    this.proc = null;
    if (!p) return;
    try { p.stdin.end(); } catch { /* déjà fermé */ }
    setTimeout(() => { try { p.kill(); } catch { /* déjà parti */ } }, 1500);
  }
}

const views = new WeakMap();
const viewOf = e => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win) return null;
  let v = views.get(win);
  if (!v) {
    v = new NativeView(win);
    views.set(win, v);
    win.on('closed', () => v.stop());
    win.webContents.on('did-start-navigation', d => { if (d.isMainFrame && !d.isSameDocument) v.pageLeft(); });
    win.webContents.on('render-process-gone', () => v.pageLeft());
  }
  return v;
};

// HDRI fournis avec l'app (app\assets\hdri) : .hdr, .exr, aussi des .jpg / .png d'environnement.
function listHdris(root) {
  const dir = path.join(root, 'assets', 'hdri');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(n => /\.(hdr|exr|jpe?g|png)$/i.test(n)).sort((a, b) => a.localeCompare(b)).map(n => {
    const file = path.join(dir, n);
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* ignoré */ }
    return { name: n.replace(/\.[^.]+$/, ''), file: n, path: file, url: 'app://builder/assets/hdri/' + encodeURIComponent(n), size };
  });
}

function setupNative({ root }) {
  ipcMain.handle('native:start', e => {
    const v = viewOf(e);
    if (!v || !available()) return { ok: false };
    const ok = v.start();
    return { ok, ready: v.ready, mode: MODE };
  });
  ipcMain.on('native:send', (e, head, payload) => {
    const v = viewOf(e);
    if (v && head && typeof head.cmd === 'string') v.send(head, payload || null);
  });
  ipcMain.handle('native:hdris', () => listHdris(root));
}

module.exports = { setupNative, nativeAvailable: available, NATIVE_MODE: MODE };
