// Test d'incrustation : fenêtre Electron transparente comme le Builder (barre de titre maison), rendu natif EmbedTest.exe
// dessous (mode child ou under, variable EMBED_MODE). Scénario automatique, captures d'écran et rapport JSON dans
// EMBED_OUT, puis l'app se ferme.
const { app, BrowserWindow, ipcMain, desktopCapturer, screen } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const MODE = process.env.EMBED_MODE || 'child';
const OUT = process.env.EMBED_OUT || path.join(app.getPath('temp'), 'plasma_embed_test');
const EXE = process.env.EMBED_EXE;
const TRANSPARENT = process.env.EMBED_TRANSPARENT !== '0';
fs.mkdirSync(OUT, { recursive: true });
const report = { mode: MODE, transparent: TRANSPARENT, electron: process.versions.electron, steps: [], pointer: [], native: [] };
const step = (name, data = {}) => { report.steps.push({ t: Date.now(), name, ...data }); };
let win, nat;

async function shot(name) {
  const d = screen.getPrimaryDisplay();
  const sz = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
  const src = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: sz });
  if (src[0]) fs.writeFileSync(path.join(OUT, `${MODE}_${name}.png`), src[0].thumbnail.toPNG());
  step('shot', { name, bounds: win.getBounds(), maximized: win.isMaximized() });
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const cmd = s => { if (nat) nat.stdin.write(s + '\n'); };

app.whenReady().then(() => {
  win = new BrowserWindow({
    x: 120, y: 90, width: 1200, height: 760, minWidth: 600, minHeight: 400,
    transparent: TRANSPARENT, backgroundColor: TRANSPARENT ? '#00000000' : '#0e0f11',
    titleBarStyle: 'hidden', resizable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.on('did-finish-load', async () => {
    const hwnd = win.getNativeWindowHandle();
    const h = hwnd.length >= 8 ? hwnd.readBigUInt64LE(0) : BigInt(hwnd.readUInt32LE(0));
    step('loaded', { hwnd: h.toString(), bounds: win.getBounds(), contentBounds: win.getContentBounds() });
    nat = spawn(EXE, ['--parent', h.toString(), '--mode', MODE], { stdio: ['pipe', 'pipe', 'inherit'] });
    nat.stdout.on('data', d => { for (const l of d.toString().split(/\r?\n/)) if (l) report.native.push(l); });
    nat.on('exit', c => step('native-exit', { code: c }));
    await wait(1500);
    await shot('A_initial');
    const b = win.getContentBounds(), r = await win.webContents.executeJavaScript('window.holeRect()');
    const sf = screen.getDisplayMatching(b).scaleFactor;
    const cx = Math.round((b.x + r.x + r.w / 2) * sf), cy = Math.round((b.y + r.y + r.h / 2) * sf);
    cmd(`click ${cx} ${cy}`);
    await wait(600);
    cmd(`click ${cx + 60} ${cy + 40}`);
    await wait(600);
    // redimensionner par le bord droit puis le bord bas (souris réelle)
    const wb = win.getBounds();
    step('before-edge-drag', { bounds: wb });
    const ex = Math.round((wb.x + wb.width - 2) * sf), ey = Math.round((wb.y + wb.height / 2) * sf);
    cmd(`drag ${ex} ${ey} ${ex + 200} ${ey}`);
    await wait(1500);
    step('after-edge-drag', { bounds: win.getBounds() });
    await shot('B_after_edge_drag');
    win.maximize();
    await wait(1200);
    step('after-maximize', { bounds: win.getBounds(), maximized: win.isMaximized() });
    await shot('C_maximized');
    win.unmaximize();
    await wait(800);
    win.setPosition(300, 160);
    await wait(80);
    await shot('D_moved_immediately');
    await wait(700);
    await shot('E_moved_settled');
    step('pointer-count', { n: report.pointer.length });
    fs.writeFileSync(path.join(OUT, `${MODE}_report.json`), JSON.stringify(report, null, 2));
    cmd('quit');
    await wait(300);
    app.quit();
  });
});
ipcMain.on('rect', (_e, r) => { report.rect = r; cmd(`rect ${r.x} ${r.y} ${r.w} ${r.h}`); });
ipcMain.on('pointer', (_e, p) => report.pointer.push(p));
