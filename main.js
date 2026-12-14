
// Nabbit — main process
const { app, BrowserWindow, WebContentsView, session, ipcMain, dialog, shell, net, Menu, Tray, nativeImage, Notification, nativeTheme, safeStorage, globalShortcut } = require('electron');
app.setMaxListeners(30);
const path = require('path');
const fs = require('fs');
const os = require('os');
// Work done in the background (loops, music videos, covers, waveforms, loudness, the game watch): below
// normal priority, so it never takes the CPU from the song playing or the window (no stutters).
function bgPrio(child) {
  try { if (child && child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* as it is */ }
  return child;
}
const bgSpawn = (...a) => bgPrio(spawn(...a));
const bgExecFile = (...a) => bgPrio(execFile(...a));
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
// ---------- What went wrong, kept: userData/app-errors.txt (the newest 256 KB, the one before as .old) ----------
// Every failed request from the window (an IPC handler that threw: most of these used to vanish, the
// window just showing nothing), errors in the window's console, its crashes, and the main process's own.
// The same failure again within 10 minutes is counted, not written again.
const errSeen = new Map();
function errLog(msg) {
  try {
    const line = String(msg).slice(0, 2000), now = Date.now(), seen = errSeen.get(line);
    if (seen && now - seen.at < 600e3) { seen.n++; return; }
    errSeen.set(line, { at: now, n: 0 });
    if (errSeen.size > 500) errSeen.delete(errSeen.keys().next().value);
    const f = path.join(app.getPath('userData'), 'app-errors.txt');
    try { if (fs.statSync(f).size > 256e3) fs.renameSync(f, `${f}.old`); } catch { /* new */ }
    const again = seen && seen.n ? ` (and ${seen.n} more time${seen.n > 1 ? 's' : ''} before this)` : '';
    fs.appendFileSync(f, `[${new Date().toISOString()}] ${line}${again}\n`);
  } catch { /* not kept */ }
}
process.on('unhandledRejection', (e) => errLog(`Main: ${(e && e.stack) || e}`));
process.on('uncaughtExceptionMonitor', (e) => errLog(`Main crashed: ${(e && e.stack) || e}`));
{
  // (every handler wrapped: its error still goes back to the window as before, and is written down)
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => handle(channel, async (...args) => {
    try { return await fn(...args); } catch (e) {
      const m = String((e && e.message) || e).replace(/^Dagnabbit! /, '');
      if (/\s/.test(m.trim())) errLog(`${channel}: ${m}${e && e.tail ? ` · ${String(e.tail).split('\n').slice(-2).join(' ')}` : ''}`);
      throw e;
    }
  });
}
// Renames a file, waiting out Windows' brief locks on a file just written (antivirus, search indexing,
// thumbnailing: "EBUSY: resource busy or locked") — tried again for up to ~2.5 s, then copied across
// and the old one removed; to another drive, copied straight away. Used wherever a file is moved into
// place. (There were two of these: the later one, without the waiting, was the one every caller got.)
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };
function moveFile(from, to) {
  const waits = [50, 100, 200, 400, 700, 1000];
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      // (to another drive: a rename can't, so copied across straight away)
      if (e.code === 'EXDEV') { fs.copyFileSync(from, to); try { fs.rmSync(from, { force: true }); } catch { /* the copy is in place */ } return; }
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      if (i < waits.length) { sleepSync(waits[i]); continue; }
      try { fs.copyFileSync(from, to); } catch { throw e; }
      try { fs.rmSync(from, { force: true }); } catch { /* the copy is in place; the leftover goes later */ }
      return;
    }
  }
}
const converter = require('./converter');
const presets = require('./converter/presets');
const magickLib = require('./magick');
const musicLayout = require('./music-layout');
const cdLib = require('./converter/cd');
const { MAGICK_ONLY } = require('./converter/image');
const downloaderInfo = require('./downloader/info');
const music = require('./downloader/music');
const drm = require('./downloader/drm');
const ytmusic = require('./downloader/ytmusic');
const mbz = require('./downloader/musicbrainz');
const soundcloud = require('./downloader/soundcloud');
const better = require('./downloader/better');
const trimmer = require('./trimmer');
const compressor = require('./compressor');
const mastering = require('./mastering');
const libCore = require('./library');
const slskLib = require('./slsk');
const acctLib = require('./account');
const slskSearch = require('./slsk-search');
const slskInputs = require('./slsk-inputs');
const Formats = require('./downloader/formats');
const bridge = require('./bridge');
const spotify = require('./spotify');
const streamer = require('./streamer');
// Data use (Settings → Streaming): songs fetched ahead, and how fast anything in the background may
// download (KB a second; 0: no limit), so it never fills the line.
const AHEAD_CHOICES = [0, 1, 2, 3, 5, 10];
const BG_LIMITS = [0, 250, 500, 1000, 2000, 5000];
const bgRate = () => { const s = readSettings(); let k = BG_LIMITS.includes(Number(s.bgLimitKB)) ? Number(s.bgLimitKB) : 1000; if (s.dataSaver && (!k || k > 500)) k = 500; return k * 1024; }; // (Data saver: 500 KB/s at most)
const subsonic = require('./downloader/subsonic');
// Covers from your music server (nbcover://art/<id>): fetched with your sign-in, which pages never see.
require('electron').protocol.registerSchemesAsPrivileged([{ scheme: 'nbcover', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false } }, { scheme: 'nbtheme', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const quick = require('./downloader/quick');
const shellmenu = require('./shellmenu');
const { writeFfmetadata } = require('./converter/tags');
const chain = require('./converter/chain');
const extraHandlers = require('./converter/extra');

// One copy at a time: opening Nabbit again just brings the running one (or its tray icon) back.
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  return; // (CommonJS: stops loading the rest of this file in the second copy)
}
// Windows knows Nabbit by its own name (not "Electron"): the media overlay, the taskbar and
// notifications show Nabbit, also when running from source. Same id as the installer's shortcut.
if (process.platform === 'win32') app.setAppUserModelId('com.nabbit.app');
// Renamed from Clipsmith: carry the converter presets over from the old data folder, once.
try {
  const dataDir = app.getPath('userData');
  const oldDir = path.join(path.dirname(dataDir), 'Clipsmith');
  for (const f of ['presets.json']) {
    const from = path.join(oldDir, f);
    const to = path.join(dataDir, f);
    if (fs.existsSync(from) && !fs.existsSync(to)) {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.copyFileSync(from, to);
    }
  }
} catch { /* nothing to carry over */ }

// ---------- Theme (black & white, light or dark) ----------
// 'system' follows Windows; 'light' / 'dark' force one. nativeTheme drives every window's
// prefers-color-scheme, so the main window and the jobs popup switch together.
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) || {}; } catch { return {}; }
}
function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2)); } catch { /* not saved */ }
}
const THEMES = ['system', 'light', 'dark'];
// Where everything Nabbit makes goes, downloads included (folders.js; Settings → Where results go):
// Nabbit's own folders in Music, Videos and Documents; one Nabbit folder you choose (Nabbit\Music,
// Nabbit\Videos, Nabbit\Misc); or next to the original. resultDir makes the folder.
const folders = require('./folders');
const homes = () => ({ music: app.getPath('music'), videos: app.getPath('videos'), documents: app.getPath('documents') });
const saveLayout = () => (folders.LAYOUTS.includes(readSettings().saveLayout) ? readSettings().saveLayout : 'nabbit');
// The folder you chose for "One Nabbit folder" ('' if none, or it's gone: then Windows' folders).
const saveRoot = () => { const d = readSettings().saveRoot; return typeof d === 'string' && d && path.isAbsolute(d) && isDir(d) ? d : ''; };
const curRoot = () => folders.rootFor(saveLayout(), saveRoot());
function resultDir(input, result, purpose) {
  const d = folders.outDir({ homes: homes(), layout: saveLayout(), root: saveRoot(), input, result, purpose });
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* it's there, or it'll fail on writing */ }
  return d;
}
// Where downloads go: Videos\Nabbit\Videos and Music\Nabbit\Music, or <yours>\Nabbit\{Videos,Music}\Downloads.
const downloadDir = () => resultDir('', 'mp4', 'download');
const musicDownloadDir = () => resultDir('', 'mp3', 'download');
const savedTheme = () => (THEMES.includes(readSettings().theme) ? readSettings().theme : 'system');
try { nativeTheme.themeSource = savedTheme(); } catch { /* set again once ready */ }
const windowBackground = () => (nativeTheme.shouldUseDarkColors ? '#0c0c0c' : '#e8e8e5');
// Window blur: Windows 11's acrylic material behind a see-through page (Settings → Appearance).
// Needs Windows 11 22H2 (build 22621) or later. On by default there.
const blurSupported = process.platform === 'win32' && Number(String(os.release()).split('.')[2] || 0) >= 22621;
const blurOn = () => blurSupported && readSettings().windowBlur !== false;
// Acrylic misbehaves on a maximized / full-screen window, and once the material is switched off it
// won't come back until a restart. So the material is never switched off: while the window fills the
// screen (or blur is turned off in Settings) the page and window are simply solid on top of it.
const filling = () => !!(win && !win.isDestroyed() && (win.isMaximized() || win.isFullScreen()));
const blurNow = () => blurOn() && !filling();
const windowFill = () => (blurNow() ? '#00000000' : windowBackground());
let materialOn = false; // acrylic applied to this window (at creation, or the first time it's turned on)
// A window made with blur on is a "glass" window: Windows must never maximize it (that drops the acrylic
// for good), so it isn't maximizable, has no Windows caption buttons, and the page draws its own
// (src/index.html .tb-ctrl). Its maximize fills the screen as a normal window. Decided when the window
// is made; switching blur on later asks for a restart.
let glassWin = false;
// The window's default size; un-maximizing always comes back to it, centred on that screen.
const DEFAULT_SIZE = { width: 940, height: 735 };
function defaultBoundsOn(display) {
  const a = display.workArea;
  const width = Math.min(DEFAULT_SIZE.width, a.width), height = Math.min(DEFAULT_SIZE.height, a.height);
  return { x: Math.round(a.x + (a.width - width) / 2), y: Math.round(a.y + (a.height - height) / 2), width, height };
}
let fillBack = null;   // glass window filling the screen: the size to go back to
let ownResize = false; // our own setBounds, not the user moving / resizing
function toggleFill() {
  if (!win || win.isDestroyed()) return;
  if (!glassWin) { if (win.isMaximized()) win.unmaximize(); else win.maximize(); return; }
  const { screen } = require('electron');
  ownResize = true;
  // Filling the screen: no resizing by the edges (like a maximized window), which also lets the
  // caption buttons reach the very top / right edge of the screen.
  if (fillBack) { win.setResizable(true); win.setBounds(defaultBoundsOn(screen.getDisplayMatching(win.getBounds()))); fillBack = null; }
  else { fillBack = win.getBounds(); win.setResizable(false); win.setBounds(screen.getDisplayMatching(fillBack).workArea); }
  setTimeout(() => { ownResize = false; }, 300);
  win.webContents.send('win-state', { filled: !!fillBack });
}
// "Dagnabbit!" in front of every error Nabbit shows you: thrown by anything the window asks for (here,
// once for all of them) and a failed job's message. Only sentences: one-word codes the window checks
// for ("cancelled", "signed-out") stay as they are.
const dagnabbit = (m) => (typeof m === 'string' && /\s/.test(m.trim()) && !/^dagnabbit/i.test(m) ? `Dagnabbit! ${m}` : m);
{
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => handle(channel, async (...a) => {
    try { return await fn(...a); } catch (e) {
      if (e && typeof e.message === 'string') e.message = dagnabbit(e.message);
      throw e;
    }
  });
}
// Full screen for the visualizer and full-screen lyrics (the page's own requestFullscreen did nothing
// on a glass window: it can't maximize, and full screen goes the same way). A glass window covers the
// whole screen instead (taskbar included), and goes back to where it was; others use real full screen.
let fullBack = null;
const isFull = () => (glassWin ? !!fullBack : !!(win && !win.isDestroyed() && win.isFullScreen()));
ipcMain.handle('win-fullscreen', (_e, on) => setFull(on === 'toggle' ? !isFull() : !!on));
function setFull(on) {
  if (!win || win.isDestroyed()) return false;
  if (!glassWin) { win.setFullScreen(!!on); return win.isFullScreen(); }
  const { screen } = require('electron');
  if (on && !fullBack) {
    fullBack = { bounds: win.getBounds(), resizable: win.isResizable() };
    ownResize = true;
    win.setResizable(false);
    win.setBounds(screen.getDisplayMatching(fullBack.bounds).bounds);
    win.focus();
    setTimeout(() => { ownResize = false; }, 300);
  } else if (!on && fullBack) {
    const b = fullBack;
    fullBack = null;
    ownResize = true;
    win.setResizable(b.resizable);
    win.setBounds(b.bounds);
    setTimeout(() => { ownResize = false; }, 300);
  }
  return !!fullBack;
}
ipcMain.handle('win-control', (_e, action) => {
  if (!win || win.isDestroyed()) return null;
  if (action === 'min') win.minimize();
  else if (action === 'max') toggleFill();
  else if (action === 'close') win.close();
  return { filled: glassWin ? !!fillBack : win.isMaximized() };
});
function applyBlur() {
  if (!win || win.isDestroyed()) return;
  if (blurSupported && blurOn() && !materialOn) {
    try { win.setBackgroundMaterial('acrylic'); materialOn = true; } catch (e) { console.warn('Window blur:', e.message); }
  }
  win.setBackgroundColor(windowFill());
  win.webContents.send('window-blur', blurNow());
}
// After un-maximizing: Windows finishes its restore animation first; then apply the material again
// (it can be dropped while maximized) and go see-through.
function reapplyBlur() {
  applyBlur();
  if (!blurNow()) return;
  setTimeout(() => {
    if (!win || win.isDestroyed() || !blurNow()) return;
    try { win.setBackgroundMaterial('acrylic'); } catch {}
    win.setBackgroundColor('#00000000');
  }, 350);
}
// The window draws its own title bar (src/index.html); Windows only draws the minimize / maximize /
// close buttons on top of it, in this colour.
const TITLE_BAR_HEIGHT = 32;
const symbolColor = () => (nativeTheme.shouldUseDarkColors ? '#e9e9e6' : '#0e0e0e');
let shownSymbol = null;
// Fades the caption buttons' colour along with the page's 0.3 s theme transition.
function fadeTitleBarSymbols() {
  if (!win || win.isDestroyed() || glassWin || typeof win.setTitleBarOverlay !== 'function') return;
  const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const from = hex(shownSymbol || symbolColor());
  const to = hex(symbolColor());
  const steps = 18;
  let i = 0;
  clearInterval(fadeTitleBarSymbols.timer);
  fadeTitleBarSymbols.timer = setInterval(() => {
    i++;
    const t = i / steps;
    const ease = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    const c = from.map((v, k) => Math.round(v + (to[k] - v) * ease));
    shownSymbol = `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    try { win.setTitleBarOverlay({ color: '#00000000', symbolColor: shownSymbol, height: TITLE_BAR_HEIGHT }); } catch { /* window closing */ }
    if (i >= steps) clearInterval(fadeTitleBarSymbols.timer);
  }, 300 / steps);
}
const currentTheme = () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');

// Started with Windows ("--hidden"): stay in the tray until opened.
function isFileArg(f) {
  try { return fs.statSync(f).isFile(); } catch { return false; }
}
// Also stays in the tray when started from Explorer's right-click menu to convert / compress a file.
const launchAction = shellmenu.parseArgs(process.argv, isFileArg);
const startHidden = process.argv.includes('--hidden') || (!!launchAction && launchAction.action !== 'open');
let quitting = false; // true once Quit is chosen: closing the window then really quits

// ---------- Binary locations ----------
const unpacked = (p) => p.replace('app.asar', 'app.asar.unpacked');
const FFMPEG = unpacked(require('ffmpeg-static'));
// The FFmpeg yt-dlp merges and cuts with (your own, if you set one).
const dlFfmpeg = () => customTool('ffmpegCustom') || FFMPEG;
const videoOpts = require('./video-opts');
let ytHome = null; // youtube-home.js (set up with the Video section, further down)
const FFPROBE = unpacked(require('ffprobe-static').path);
const isWin = process.platform === 'win32';

// Looks for a bundled binary: <resources>/<dir>/<name> when packaged, ./<dir>/<name> in dev.
function bundled(dir, name) {
  return [process.resourcesPath && path.join(process.resourcesPath, dir, name), path.join(__dirname, dir, name)]
    .filter(Boolean)
    .find((p) => fs.existsSync(p)) || null;
}
// yt-dlp: on Windows, its unpacked build when Nabbit has fetched one (ytUnpacked below: it starts much
// quicker than the single-file yt-dlp.exe, which unpacks itself into a temporary folder every run), else
// the one in bin.
// Settings → Video Downloader → Your own yt-dlp / FFmpeg: a copy you chose, used in place of Nabbit's.
const customTool = (k) => { const p = readSettings()[k]; return typeof p === 'string' && p && fs.existsSync(p) && fs.statSync(p).isFile() ? p : null; };
const ytDlpPath = () => { const c = customTool('ytdlpCustom'); if (c) return c; try { const u = ytUnpackedExe(); if (u) return u; } catch { /* not set up yet */ } return bundled('bin', isWin ? 'yt-dlp.exe' : 'yt-dlp') || 'yt-dlp'; };
// The tools in bin (Deno, for yt-dlp's YouTube challenges) found by everything Nabbit starts: yt-dlp
// looks for Deno beside itself or on PATH, and the unpacked build lives elsewhere.
{
  const binDir = [process.resourcesPath && path.join(process.resourcesPath, 'bin'), path.join(__dirname, 'bin')].filter(Boolean).find((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
  if (binDir) { const k = Object.keys(process.env).find((x) => x.toUpperCase() === 'PATH') || 'PATH'; if (!String(process.env[k] || '').split(path.delimiter).includes(binDir)) process.env[k] = [binDir, process.env[k]].filter(Boolean).join(path.delimiter); }
}

// Converter engines (fetched by `npm run setup` into vendor/engines): the same ffmpeg and Ghostscript
// builds File Converter ships. Falls back to ffmpeg-static / Ghostscript on PATH.
const converterFfmpeg = () => bundled(path.join('vendor', 'engines'), isWin ? 'ffmpeg.exe' : 'ffmpeg') || FFMPEG;
const ghostscript = () => bundled(path.join('vendor', 'engines'), isWin ? 'gswin64c.exe' : 'gs') || (isWin ? null : 'gs');
const OFFICE_SCRIPT = unpacked(path.join(__dirname, 'converter', 'office-to-pdf.ps1'));
const CD_SCRIPT = unpacked(path.join(__dirname, 'converter', 'cd-audio.ps1'));

// ---------- Refresh with Ctrl+R ----------
// UI files (src/) only need the window reloaded. Main-process files (main.js, preload.js, converter/,
// downloader/) are loaded once at startup, so if any of those changed the whole app restarts instead.
// Every .js file next to main.js (main.js, preload.js, shellmenu.js, streamer.js, trimmer.js …) plus these folders.
const MAIN_SIDE_DIRS = ['converter', 'downloader'];
const mainSideRoots = () => [...fs.readdirSync(__dirname).filter((n) => n.endsWith('.js')), ...MAIN_SIDE_DIRS];
function mainSideFiles(p = __dirname, rel = '') {
  const out = [];
  for (const name of rel ? fs.readdirSync(p) : mainSideRoots()) {
    const full = path.join(p, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (st.isDirectory()) out.push(...mainSideFiles(full, path.join(rel, name)));
    else out.push([full, st.mtimeMs]);
  }
  return out;
}
const startupSnapshot = new Map(mainSideFiles());
const mainSideChanged = () => {
  const now = mainSideFiles();
  return now.length !== startupSnapshot.size || now.some(([f, t]) => startupSnapshot.get(f) !== t);
};

async function refreshApp(forceRestart = false) {
  const restart = forceRestart || mainSideChanged();
  if (jobs.size) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [restart ? 'Restart' : 'Reload', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `${jobs.size} job${jobs.size > 1 ? 's are' : ' is'} still running.`,
      detail: restart ? 'Restarting will cancel them.' : 'Reloading will hide their progress (they keep running).',
    });
    if (response !== 0) return;
  }
  if (restart) {
    for (const job of jobs.values()) job.cancel();
    app.relaunch();
    app.exit(0);
  } else {
    win.webContents.reloadIgnoringCache();
  }
}

// ---------- Window ----------
let win;
function createWindow() {
  glassWin = blurOn();
  win = new BrowserWindow({
    // Always opens at the same size, centered (sizes are window bounds incl. the title bar).
    width: DEFAULT_SIZE.width,
    height: DEFAULT_SIZE.height,
    center: true,
    minWidth: 820,
    minHeight: 600,
    backgroundColor: windowFill(),
    ...(blurOn() ? { backgroundMaterial: 'acrylic' } : {}),
    // "(dev)" makes it obvious when you're running from source (npm start / start.bat),
    // where Ctrl+R picks up edits, versus the installed copy, which never changes.
    title: app.isPackaged ? 'Nabbit' : 'Nabbit (dev)',
    icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
    show: false,
    titleBarStyle: 'hidden',
    ...(glassWin ? { maximizable: false } : { titleBarOverlay: { color: '#00000000', symbolColor: symbolColor(), height: TITLE_BAR_HEIGHT } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Errors from the window (and the cover loop's lookups) kept in userData/app-errors.txt, for finding
  // out what went wrong after the fact (the newest 256 KB).
  win.webContents.on('console-message', (e) => {
    if (!(e && (e.level === 'error' || e.level === 3))) return;
    errLog(`${e.message || ''} (${String(e.sourceId || '').split('/').pop()}:${e.lineNumber || ''})`);
  });
  win.webContents.on('render-process-gone', (_e, d) => errLog(`Window crashed: ${d && d.reason}`));
  win.setMenuBarVisibility(false);
  // Hidden to the tray and back: Windows forgets the taskbar thumbnail's buttons.
  win.on('show', () => setTimeout(applyThumbar, 100));
  shownSymbol = symbolColor();
  // Keyboard shortcuts: Ctrl+R / F5 refresh, Ctrl+Shift+R force a full restart,
  // F12 / Ctrl+Shift+I developer tools (only when running from source).
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    const ctrl = input.control || input.meta;
    if ((ctrl && key === 'r') || key === 'f5') {
      e.preventDefault();
      refreshApp(input.shift);
    } else if (key === 'f11') {
      e.preventDefault();
      setFull(!isFull()); // full screen on / off (the whole app, anywhere)
    } else if (!app.isPackaged && (key === 'f12' || (ctrl && input.shift && key === 'i'))) {
      e.preventDefault();
      win.webContents.toggleDevTools();
    }
  });
  // Links never open inside the app window: http(s) links go to the default browser.
  // The pop-outs (src/popout.js: the visualizer, lyrics, the mini library) are the exception: a blank
  // window of the page's own named "nabbit-pop-…", a view of the page moved into it.
  win.webContents.setWindowOpenHandler((details) => {
    const { url, frameName, frame } = details;
    if (url === 'about:blank' && /^nabbit-pop-[a-z-]+$/.test(frameName || '')) {
      const b = (readSettings().popBounds || {})[frameName];
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...(b && b.width ? { x: b.x, y: b.y, width: b.width, height: b.height } : {}),
          minWidth: 320, minHeight: 220, autoHideMenuBar: true, backgroundColor: '#111111',
          icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    const fromMain = !!(frame && frame === win.webContents.mainFrame);
    if (fromMain && /^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // A pop-out: kept where you put it; F11 full screen; this page at full speed while any is open
  // (the main window may be minimised while one plays on another screen).
  const pops = new Set();
  win.webContents.on('did-create-window', (child, { frameName }) => {
    if (!/^nabbit-pop-/.test(frameName || '')) return;
    pops.add(child);
    win.webContents.setBackgroundThrottling(false);
    child.setMenuBarVisibility(false);
    child.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.key === 'F11') { e.preventDefault(); child.setFullScreen(!child.isFullScreen()); }
    });
    let t = 0;
    const keep = () => { clearTimeout(t); t = setTimeout(() => { if (child.isDestroyed() || child.isFullScreen() || child.isMaximized()) return; const all = { ...(readSettings().popBounds || {}) }; all[frameName] = child.getBounds(); writeSettings({ popBounds: all }); }, 400); };
    child.on('moved', keep);
    child.on('resized', keep);
    child.on('closed', () => { pops.delete(child); if (!pops.size && win && !win.isDestroyed()) win.webContents.setBackgroundThrottling(true); });
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('page-title-updated', (e) => e.preventDefault());
  // The mouse's back / forward buttons (and the keyboard's), as Windows reports them: Back / Forward in the app (src/nav-history.js).
  win.on('app-command', (_e, cmd) => { if (cmd === 'browser-backward' || cmd === 'browser-forward') send('nav-history', cmd === 'browser-backward' ? 'back' : 'forward'); });
  materialOn = blurOn();
  win.on('maximize', applyBlur);
  // Blur off (a normal maximize): un-maximizing also comes back to the default size, centred.
  win.on('unmaximize', () => {
    if (glassWin) return;
    const { screen } = require('electron');
    // Only the size: when it's dragged off the top, Windows has put it under the pointer.
    setTimeout(() => {
      if (!win || win.isDestroyed() || win.isMaximized()) return;
      const d = defaultBoundsOn(screen.getDisplayMatching(win.getBounds()));
      win.setSize(d.width, d.height);
    }, 0);
  });
  // Moving or resizing a glass window yourself ends "filling the screen".
  // Dragging it away while it fills the screen: back to the default size where it was dropped.
  for (const ev of ['moved', 'resized']) win.on(ev, () => {
    if (ownResize || !fillBack) return;
    fillBack = null;
    win.setResizable(true);
    ownResize = true;
    win.setSize(DEFAULT_SIZE.width, DEFAULT_SIZE.height);
    setTimeout(() => { ownResize = false; }, 300);
    win.webContents.send('win-state', { filled: false });
  });
  for (const ev of ['enter-full-screen', 'enter-html-full-screen']) win.on(ev, applyBlur);
  for (const ev of ['unmaximize', 'leave-full-screen', 'leave-html-full-screen']) win.on(ev, reapplyBlur);
  // Running from source, the taskbar button belongs to electron.exe and can take its icon: name Nabbit's own.
  if (process.platform === 'win32' && !app.isPackaged) {
    try { win.setAppDetails({ appId: 'com.nabbit.app', appIconPath: path.join(__dirname, 'src', 'assets', 'icon.ico'), appIconIndex: 0, relaunchDisplayName: 'Nabbit (dev)' }); } catch { /* the window's own icon stays */ }
  }
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.once('ready-to-show', () => {
    const reveal = () => {
      if (!startHidden || shownOnce) {
        if (splashWin && !splashWin.isDestroyed()) {
          setSplash({ mode: 'boot', message: mockUpdate ? `Updated to v${app.getVersion()}` : 'Ready', detail: `Nabbit v${app.getVersion()}`, percent: 100, stage: 'READY' });
          setTimeout(() => {
            if (win && !win.isDestroyed()) win.show();
            closeSplash();
          }, 240);
        } else {
          win.show();
        }
      }
      shownOnce = true;
    };
    if (mockSplashPromise) mockSplashPromise.then(reveal);
    else reveal();
  });
  // Settings → Mini player: it opens when Nabbit is minimized or closed to the tray (with a song loaded).
  for (const ev of ['minimize', 'hide']) win.on(ev, () => { if (readSettings().miniOnMinimize && nowState && nowState.has) openMini(); });
  // Closing the window keeps Nabbit running in the tray (jobs and the browser extension keep working).
  // Settings → "Keep running in the tray when closed" off: closing quits (after asking about running jobs).
  win.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    if (readSettings().closeToTray === false) { quitApp(); return; }
    win.hide();
    trayHint();
  });
}
let shownOnce = false;
const mockUpdate = !app.isPackaged && process.argv.includes('--updated') && !startHidden;
let mockSplashPromise = null;
function runMockUpdateSplash() {
  const v = app.getVersion();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = [
    [350, { mode: 'update', version: v, message: `Updating to v${v}…`, detail: 'Connecting to GitHub Releases…', percent: 0, stage: 'CONNECTING', error: false }],
    [350, { mode: 'update', version: v, message: `Downloading Nabbit v${v}…`, detail: '4.2 MB of 28.4 MB', percent: 15, stage: 'DOWNLOADING' }],
    [350, { mode: 'update', version: v, message: `Downloading Nabbit v${v}…`, detail: '11.4 MB of 28.4 MB', percent: 40, stage: 'DOWNLOADING' }],
    [350, { mode: 'update', version: v, message: `Downloading Nabbit v${v}…`, detail: '19.3 MB of 28.4 MB', percent: 68, stage: 'DOWNLOADING' }],
    [350, { mode: 'update', version: v, message: `Downloading Nabbit v${v}…`, detail: '28.4 MB of 28.4 MB', percent: 100, stage: 'DOWNLOADING' }],
    [450, { mode: 'update', version: v, message: `Verifying Nabbit v${v}…`, detail: 'Checking SHA-512 signature…', percent: 100, stage: 'VERIFYING' }],
    [550, { mode: 'update', version: v, message: `Installing Nabbit v${v}…`, detail: 'Applying update…', percent: 100, stage: 'INSTALLING' }],
    [400, { mode: 'boot', version: v, message: `Updated to v${v}`, detail: 'Starting Nabbit…', percent: 95, stage: 'BOOT' }],
  ];
  return (async () => {
    for (const [ms, patch] of steps) {
      if (!splashWin || splashWin.isDestroyed()) return;
      setSplash(patch);
      await wait(ms);
    }
  })();
}
// ---------- Startup & update splash popup (src/splash.html) ----------
let splashWin = null;
let splashData = { version: app.getVersion(), mode: 'boot', message: 'Starting Nabbit…', detail: '', percent: 10, stage: 'BOOT', error: false };
function setSplash(patch) {
  splashData = { ...splashData, ...patch };
  if (splashWin && !splashWin.isDestroyed()) splashWin.webContents.send('splash-state', splashData);
}
function showSplash(patch) {
  setSplash(patch);
  if (splashWin && !splashWin.isDestroyed()) {
    if (!splashWin.isVisible()) splashWin.show();
    return;
  }
  const { screen } = require('electron');
  const b = defaultBoundsOn(screen.getPrimaryDisplay());
  splashWin = new BrowserWindow({
    width: b.width,
    height: b.height,
    x: b.x,
    y: b.y,
    frame: false,
    resizable: false,
    show: false,
    // (Not its own taskbar button: the main window is Nabbit's. An update keeps one, as the main window is hidden then.)
    skipTaskbar: splashData.mode !== 'update',
    backgroundColor: windowBackground(),
    title: app.isPackaged ? 'Nabbit' : 'Nabbit (dev)',
    icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  splashWin.setMenuBarVisibility(false);
  splashWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splashWin.webContents.on('will-navigate', (e) => e.preventDefault());
  splashWin.loadFile(path.join(__dirname, 'src', 'splash.html'));
  splashWin.webContents.on('did-finish-load', () => {
    const a = readSettings().accent;
    if (/^#[0-9a-f]{6}$/i.test(a || '')) splashWin.webContents.insertCSS(`:root { --red: ${a} !important; }`).catch(() => {});
    splashWin.webContents.send('splash-state', splashData);
  });
  splashWin.once('ready-to-show', () => { if (splashWin && !splashWin.isDestroyed()) splashWin.show(); });
  splashWin.on('closed', () => { splashWin = null; });
}
function closeSplash() {
  if (splashWin && !splashWin.isDestroyed()) splashWin.close();
  splashWin = null;
}
ipcMain.handle('splash-state', () => splashData);

// (Saved sign-ins opened first: secretsWarm.)
app.whenReady().then(async () => {
  nativeTheme.themeSource = savedTheme();
  // (The splash shows only just after an update — or the dev --updated preview — not on every start.)
  if (!startHidden && process.argv.includes('--updated')) {
    showSplash({
      mode: mockUpdate ? 'update' : 'boot',
      version: app.getVersion(),
      message: mockUpdate ? `Updating to v${app.getVersion()}…` : process.argv.includes('--updated') ? `Updated to v${app.getVersion()}` : 'Starting Nabbit…',
      detail: mockUpdate ? 'Connecting to GitHub Releases…' : 'Warming saved sessions…',
      percent: mockUpdate ? 0 : 15,
      stage: mockUpdate ? 'CONNECTING' : 'SESSION',
      error: false,
    });
    if (mockUpdate) mockSplashPromise = runMockUpdateSplash();
  }
  await secretsWarm();
  if (!mockUpdate) setSplash({ message: 'Loading interface…', detail: 'Preparing workspace…', percent: 45, stage: 'UI' });
  // A hidden menu whose only job is the keyboard shortcuts. It backs up the before-input-event
  // handler below (which handles them first and stops the menu from firing twice).
  Menu.setApplicationMenu(Menu.buildFromTemplate([{
    label: 'App',
    submenu: [
      { label: 'Refresh', accelerator: 'CmdOrCtrl+R', click: () => refreshApp() },
      { label: 'Refresh', accelerator: 'F5', click: () => refreshApp() },
      { label: 'Restart', accelerator: 'CmdOrCtrl+Shift+R', click: () => refreshApp(true) },
      { label: 'Full screen', accelerator: 'F11', click: () => setFull(!isFull()) },
      ...(app.isPackaged ? [] : [{ label: 'Developer tools', accelerator: 'F12', click: () => win && win.webContents.toggleDevTools() }]),
    ],
  }]));
  createWindow();
  if (!mockUpdate) setSplash({ message: 'Initializing services…', detail: 'Tray, bridge & defaults…', percent: 75, stage: 'SERVICES' });
  createTray();
  startBridge();
  applyDefaults();
  applyLoginItem();
  if (isWin && readSettings().shellMenu) registerShellMenu(true).catch((e) => console.warn('Right-click menu:', e.message));
  if (launchAction) runShellAction(launchAction);
});
app.on('second-instance', (_e, argv) => {
  const action = shellmenu.parseArgs(argv, isFileArg);
  if (action) runShellAction(action);
  else showWindow();
});
ipcMain.handle('theme-get', () => nativeTheme.themeSource);
ipcMain.handle('theme-set', (_e, mode) => {
  if (!THEMES.includes(mode)) return nativeTheme.themeSource;
  nativeTheme.themeSource = mode;
  writeSettings({ theme: mode });
  if (win && !win.isDestroyed()) win.webContents.send('settings-changed', settingsView());
  return mode;
});
nativeTheme.on('updated', () => {
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowFill());
  fadeTitleBarSymbols();
});
ipcMain.handle('window-title', () => (app.isPackaged ? 'Nabbit' : 'Nabbit (dev)'));
app.on('before-quit', () => { quitting = true; try { presence.close(); } catch { /* fine */ } try { require('electron').session.fromPartition('persist:nabbit-ytmusic').cookies.flushStore(); } catch { /* fine */ } });

// ---------- System tray ----------
let tray = null;
const TOOLS = [
  ['Video Downloader', { tool: 'download', mode: 'video' }],
  ['Music Downloader', { tool: 'download', mode: 'music' }],
  ['Converter', { tool: 'convert' }],
  ['Trimmer', { tool: 'trim' }],
  ['Compressor', { tool: 'compress' }],
  ['Audio Tools', { tool: 'editor' }],
];
function openTool(target) {
  showWindow();
  const go = () => send('nav', target);
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', go); else go();
}
// ---------- Explorer right-click menu (shellmenu.js) ----------
// Convert / compress run straight away in the background, with the jobs popup; "Open in …" / Trim
// open the window on that tool with the file loaded.
const fileActionBatch = new Map(); // 'play:next' → { paths, timer }
function runShellAction(a) {
  // Started Nabbit just now: let the window load first, so its Jobs list shows the job too.
  if (win && !win.isDestroyed() && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => runShellAction(a));
    return;
  }
  const name = path.basename(a.file);
  if (a.action === 'convert') {
    startJob('convert', { input: a.file, preset: a.value, hwAccel: readSettings().hwAccel || 'off' }, `Convert · ${name} → ${a.value}`, { fromBrowser: true });
  } else if (a.action === 'chain') {
    const r = chain.route(presets.loadPresets(app.getPath('userData')), path.extname(a.file).slice(1).toLowerCase(), a.value);
    startJob('chain', { input: a.file, to: a.value, hwAccel: readSettings().hwAccel || 'off' },
      `Convert · ${name} → ${r ? chain.label(r) : a.value.toUpperCase()}`, { fromBrowser: true });
  } else if (a.action === 'share') {
    // Share link (copy): made in the background; a notification says when it's copied.
    const tell = (title, body) => { try { new Notification({ title, body, silent: true }).show(); } catch { /* none */ } };
    shareCreate(a.file).then((r) => {
      if (r.copied) tell('Link copied', `${r.name}: paste it in Discord.${r.fixed && !r.fixed.startsWith('failed') ? ' (An MP4 copy was made so it plays there.)' : ''}`);
      else { tell('Link made, not copied yet', r.state === 'needs-enable' ? 'Turn on Funnel for your tailnet in Nabbit (Settings → Share links).' : 'Sharing isn\'t running: see Settings → Share links.'); openTool({ tool: 'settings' }); }
    }).catch((e) => tell("Couldn't share", e.message));
  } else if (a.action === 'play' || a.action === 'stems' || a.action === 'slsk') {
    // Play / Play next / Add to queue / Add to playlist…, Separate stems, Search on Soulseek: done in the
    // window (src/file-actions.js). Explorer starts Nabbit once per selected file, so the files that
    // come in together (within half a second) go as one list, in the order they came.
    const k = `${a.action}:${a.value}`;
    let b = fileActionBatch.get(k);
    if (!b) { b = { paths: [], timer: 0 }; fileActionBatch.set(k, b); }
    if (!b.paths.includes(a.file)) b.paths.push(a.file);
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      fileActionBatch.delete(k);
      // Play next / Add to queue happen quietly (a notification says so); the rest show the window.
      const quiet = a.action === 'play' && (a.value === 'next' || a.value === 'queue');
      if (!quiet) showWindow();
      send('file-action', { action: a.action, how: a.value, paths: b.paths });
      if (quiet) {
        try { new Notification({ title: a.value === 'next' ? 'Playing next' : 'Added to the queue', body: b.paths.length === 1 ? path.basename(b.paths[0]) : `${b.paths.length} files`, silent: true }).show(); } catch { /* none */ }
      }
    }, 500);
  } else if (a.action === 'compress') {
    const how = a.options.targetMB ? `${a.options.targetMB} MB` : a.options.quality;
    startJob('compress', { input: a.file, ...a.options }, `Compress · ${name} (${how})`, { fromBrowser: true });
  } else {
    openTool({ tool: a.value, file: a.file });
  }
}
const shellLaunch = () => (app.isPackaged ? [process.execPath] : [process.execPath, app.getAppPath()]);
const shellIcon = () => (app.isPackaged ? `${process.execPath},0` : path.join(__dirname, 'src', 'assets', 'icon.ico'));
function importReg(text) {
  const file = path.join(app.getPath('temp'), `nabbit-menu-${process.pid}.reg`);
  // .reg files are UTF-16 LE with a byte-order mark.
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  return new Promise((resolve, reject) => {
    execFile('reg', ['import', file], { windowsHide: true }, (err, _out, stderr) => {
      fs.rm(file, { force: true }, () => {});
      if (err) reject(new Error(String(stderr || err.message).trim())); else resolve();
    });
  });
}
// quiet: refreshing at startup (exe path or presets may have changed), not a click.
async function registerShellMenu(quiet = false) {
  const { text, exts } = shellmenu.buildReg({
    launch: shellLaunch(),
    icon: shellIcon(),
    presets: presets.loadPresets(app.getPath('userData')),
    previous: readSettings().shellMenuExts || [],
  });
  await importReg(text);
  writeSettings({ shellMenu: true, shellMenuExts: exts });
  if (!quiet) console.log(`Right-click menu added for ${exts.length} file types.`);
}
async function unregisterShellMenu() {
  const exts = readSettings().shellMenuExts || shellmenu.extensions(presets.loadPresets(app.getPath('userData')));
  await importReg(shellmenu.removeReg(exts));
  writeSettings({ shellMenu: false, shellMenuExts: [] });
}
async function setShellMenu(on) {
  try {
    if (on) await registerShellMenu(); else await unregisterShellMenu();
  } catch (e) {
    dialog.showErrorBox('Explorer right-click menu', `Couldn't ${on ? 'add' : 'remove'} the menu: ${e.message}`);
  }
  settingsChanged();
}
ipcMain.handle('shell-menu-get', () => !!readSettings().shellMenu);
ipcMain.handle('shell-menu-set', async (_e, on) => { await setShellMenu(!!on); return !!readSettings().shellMenu; });
// The converter's hardware-acceleration choice, for conversions started from the right-click menu.
ipcMain.handle('hwaccel-set', (_e, v) => { if (['off', 'cuda', 'amf'].includes(v)) writeSettings({ hwAccel: v }); });

// Start with Windows: a login item (HKCU\...\Run\Nabbit). With "start minimized" it opens straight
// into the tray (--hidden). Re-applied at every launch, so it follows the app if it moves; running from
// source (start.bat) registers electron.exe plus this folder.
const LOGIN_NAME = 'Nabbit';
const startsWithWindows = () => readSettings().startWithWindows === true;
function applyLoginItem() {
  if (!isWin) return;
  const s = readSettings();
  const args = [...shellLaunch().slice(1), ...(s.startMinimized !== false ? ['--hidden'] : [])];
  try {
    app.setLoginItemSettings({ openAtLogin: s.startWithWindows === true, path: process.execPath, args, name: LOGIN_NAME });
  } catch (e) { console.warn('Start with Windows:', e.message); }
}
function setStartWithWindows(on) {
  writeSettings({ startWithWindows: !!on });
  applyLoginItem();
  settingsChanged();
}

// ---------- Settings ----------
// settings.json holds: theme, shellMenu, shellMenuExts, hwAccel, startWithWindows, startMinimized,
// closeToTray, downloadDir. New installs (and older ones, once) get the defaults below.
const SETTINGS_VERSION = 2;
function applyDefaults() {
  const s = readSettings();
  if ((s.defaultsVersion || 0) >= SETTINGS_VERSION) return false;
  // An entry from older versions used Electron's default name; replaced by the "Nabbit" one.
  if (isWin) try { app.setLoginItemSettings({ openAtLogin: false }); } catch { /* none */ }
  writeSettings({ defaultsVersion: SETTINGS_VERSION, startWithWindows: true, startMinimized: true, closeToTray: true, shellMenu: isWin });
  return true;
}
function settingsView() {
  const s = readSettings();
  return {
    isWindows: isWin,
    version: app.getVersion(),
    startWithWindows: s.startWithWindows === true,
    startMinimized: s.startMinimized !== false,
    closeToTray: s.closeToTray !== false,
    mediaKeys: s.mediaKeys !== false,
    windowBlur: blurOn(),
    blurNow: blurNow(),
    blurSupported,
    glassWindow: glassWin,
    shellMenu: !!s.shellMenu,
    downloadDir: downloadDir(),
    saveLayout: saveLayout(),
    saveRoot: saveRoot(),
    hwAccel: ['off', 'cuda', 'amf'].includes(s.hwAccel) ? s.hwAccel : 'off',
    convertAtOnce: Number.isInteger(Number(s.convertAtOnce)) && Number(s.convertAtOnce) >= 1 && Number(s.convertAtOnce) <= 8 ? Number(s.convertAtOnce) : 0, // 0: automatic
    convertAuto: CONVERT_AUTO,
    convertClipboard: s.convertClipboard === true,
    cdLookup: s.cdLookup !== false, // audio CD tracks named and tagged from MusicBrainz
    convertWindow: s.convertWindow !== false, // conversions show in the conversion window
    musicLayout: s.musicLayout === 'flat' ? 'flat' : 'artist', // music downloads filed into Artist\\Album folders
    videoDl: videoOpts.normalize(s.videoDl), // Settings → Video Downloader
    ytdlpCustom: typeof s.ytdlpCustom === 'string' ? s.ytdlpCustom : '', ffmpegCustom: typeof s.ffmpegCustom === 'string' ? s.ffmpegCustom : '',
    theme: nativeTheme.themeSource,
    accent: /^#[0-9a-f]{6}$/i.test(readSettings().accent || '') ? readSettings().accent : '',
    extClients: extBridge ? extBridge.clients() : [],
    streamQuality: streamer.QUALITIES.includes(s.streamQuality) ? s.streamQuality : 'normal',
    playDownload: s.playDownload !== false, // the player downloads each song first (else it streams)
    aheadSongs: AHEAD_CHOICES.includes(Number(s.aheadSongs)) ? Number(s.aheadSongs) : 2, // songs fetched ahead (Music Downloader songs in the queue)
    bgLimitKB: BG_LIMITS.includes(Number(s.bgLimitKB)) ? Number(s.bgLimitKB) : 1000, // background downloads' speed limit (KB/s, 0: none)
    ytBotCookies: s.ytBotCookies === true, // YouTube's "not a bot" check: tried again with your YouTube Music sign-in (off unless you turn it on)
    preferAlbumTracks: s.preferAlbumTracks !== false, // a YouTube music video plays as the album's own track
    downloadOneAtATime: s.downloadOneAtATime !== false, // downloads wait their turn (one after the other)
    preferLocal: s.preferLocal !== false, // a streamed song you have as a file plays from your library
    songPopup: s.songPopup !== false, // a song popup when media keys change the song (Nabbit not in front)
    miniOnMinimize: !!s.miniOnMinimize, // the mini player opens when Nabbit is minimized
    replayGain: ['track', 'album'].includes(s.replayGain) ? s.replayGain : 'off', // even out loudness (off by default)
    rgPreamp: Number.isFinite(Number(s.rgPreamp)) ? Math.max(-12, Math.min(12, Number(s.rgPreamp))) : 0,
    rgClip: s.rgClip !== false, // never raise a song past its peak
    ytmCompare: s.ytmCompare !== false,
    streamCacheMB: Number.isFinite(Number(s.streamCacheMB)) && s.streamCacheMB !== undefined ? Number(s.streamCacheMB) : 1024,
    slskUser: s.slskUser || '',
    slskHasPassword: !!s.slskPass,
    slskPort: Number(s.slskPort) || 2234,
    slskOnline: !!(slsk && slsk.loggedIn),
    ...dcView(),
    obsWidget: obsOn(), obsPort: obsPort(), obsError, obsRunning: !!obsServer,
    overlayOn: overlayOn(), overlayKey: overlayKey(), overlayError: overlayErr,
  };
}
// Tells the window (and tray) that something changed, e.g. a tray checkbox.
function settingsChanged() {
  updateTray();
  if (win && !win.isDestroyed()) win.webContents.send('settings-changed', settingsView());
}
ipcMain.handle('settings-get', () => settingsView());
ipcMain.handle('settings-set', async (_e, patch = {}) => {
  const p = patch && typeof patch === 'object' ? patch : {};
  if ('dataSaver' in p) writeSettings({ dataSaver: !!p.dataSaver }); // Settings → Streaming → Data saver (lite.js)
  if ('startWithWindows' in p || 'startMinimized' in p) {
    const next = {};
    if ('startWithWindows' in p) next.startWithWindows = !!p.startWithWindows;
    if ('startMinimized' in p) next.startMinimized = !!p.startMinimized;
    writeSettings(next);
    applyLoginItem();
  }
  if ('closeToTray' in p) writeSettings({ closeToTray: !!p.closeToTray });
  if ('saveLayout' in p && folders.LAYOUTS.includes(p.saveLayout)) { writeSettings({ saveLayout: p.saveLayout }); libAddMusicFolder(); libSyncNabbitFolder(); }
  if ('discordMode' in p && ['off', 'songs', 'tools'].includes(p.discordMode)) { writeSettings({ discordMode: p.discordMode }); if (dbot) { dbotPresence(); dbotCards(500); dbotBioSync(); } }
  if ('discordPicture' in p && ['mine', 'preset'].includes(p.discordPicture)) writeSettings({ discordPicture: p.discordPicture });
  if ('discordAppId' in p && (p.discordAppId === '' || /^\d{15,25}$/.test(String(p.discordAppId)))) writeSettings({ discordAppId: String(p.discordAppId) });
  if ('discordLookServer' in p && (p.discordLookServer === '' || /^https:\/\/[\w.-]+(:\d+)?\/?$/.test(String(p.discordLookServer)))) { writeSettings({ discordLookServer: String(p.discordLookServer).replace(/\/+$/, '') }); setImmediate(dcUpdate); }
  for (const k of ['discordAlbum', 'discordTime', 'discordPlay']) if (k in p) writeSettings({ [k]: !!p[k] });
  if (Object.keys(p).some((k) => k.startsWith('discord'))) { dcUpdate(); dcNetSync(); }
  if ('mediaKeys' in p) { writeSettings({ mediaKeys: !!p.mediaKeys }); applyMediaKeys(); }
  if ('windowBlur' in p) {
    writeSettings({ windowBlur: !!p.windowBlur });
    applyBlur();
    // Turning blur on needs a window made for it (see glassWin): offer a restart.
    if (p.windowBlur && blurSupported && !glassWin && win && !win.isDestroyed()) {
      setTimeout(async () => {
        const { response } = await dialog.showMessageBox(win, { type: 'question', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1,
          message: 'Restart Nabbit to turn on window blur?', detail: 'The blurred window needs its own title bar buttons, which take a restart.' });
        if (response === 0) refreshApp(true);
      }, 50);
    }
  }
  if ('overlayOn' in p) { writeSettings({ overlayOn: !!p.overlayOn }); overlayRegister(); setImmediate(settingsChanged); }
  if ('overlayKey' in p && typeof p.overlayKey === 'string' && /^[\w+ ]{1,40}$/.test(p.overlayKey)) { writeSettings({ overlayKey: p.overlayKey }); overlayRegister(); setImmediate(settingsChanged); }
  if ('obsWidget' in p) { writeSettings({ obsWidget: !!p.obsWidget }); obsStop(); obsStart(); setTimeout(settingsChanged, 300); }
  if ('obsPort' in p && Number.isInteger(Number(p.obsPort)) && Number(p.obsPort) >= 1024 && Number(p.obsPort) <= 65535) { writeSettings({ obsPort: Number(p.obsPort) }); obsStop(); obsStart(); setTimeout(settingsChanged, 300); }
  if ('ytmCompare' in p) writeSettings({ ytmCompare: !!p.ytmCompare });
  if ('streamQuality' in p && streamer.QUALITIES.includes(p.streamQuality)) writeSettings({ streamQuality: p.streamQuality });
  if ('preferAlbumTracks' in p) { writeSettings({ preferAlbumTracks: !!p.preferAlbumTracks }); videoSwap.clear(); }
  if ('preferLocal' in p) { writeSettings({ preferLocal: !!p.preferLocal }); setImmediate(settingsChanged); }
  if ('songPopup' in p) writeSettings({ songPopup: !!p.songPopup });
  if ('downloadOneAtATime' in p) writeSettings({ downloadOneAtATime: !!p.downloadOneAtATime });
  if ('miniOnMinimize' in p) writeSettings({ miniOnMinimize: !!p.miniOnMinimize });
  if ('replayGain' in p && ['off', 'track', 'album'].includes(p.replayGain)) { writeSettings({ replayGain: p.replayGain }); setImmediate(settingsChanged); }
  if ('rgPreamp' in p && Number.isFinite(Number(p.rgPreamp))) { writeSettings({ rgPreamp: Math.max(-12, Math.min(12, Number(p.rgPreamp))) }); setImmediate(settingsChanged); }
  if ('rgClip' in p) { writeSettings({ rgClip: !!p.rgClip }); setImmediate(settingsChanged); }
  if ('playDownload' in p) { writeSettings({ playDownload: !!p.playDownload }); if (!p.playDownload && stream) stream.release(); }
  if ('ytBotCookies' in p) writeSettings({ ytBotCookies: !!p.ytBotCookies });
  if ('aheadSongs' in p && AHEAD_CHOICES.includes(Number(p.aheadSongs))) { writeSettings({ aheadSongs: Number(p.aheadSongs) }); setImmediate(settingsChanged); }
  if ('bgLimitKB' in p && BG_LIMITS.includes(Number(p.bgLimitKB))) writeSettings({ bgLimitKB: Number(p.bgLimitKB) });
  if ('streamCacheMB' in p && [256, 512, 1024, 2048, 5120, 10240].includes(Number(p.streamCacheMB))) {
    writeSettings({ streamCacheMB: Number(p.streamCacheMB) });
    if (stream) stream.prune();
  }
  if ('hwAccel' in p && ['off', 'cuda', 'amf'].includes(p.hwAccel)) writeSettings({ hwAccel: p.hwAccel });
  if ('convertAtOnce' in p) { const n = Number(p.convertAtOnce); writeSettings({ convertAtOnce: Number.isInteger(n) && n >= 1 && n <= 8 ? n : 0 }); convertPump(); }
  if ('convertClipboard' in p) writeSettings({ convertClipboard: !!p.convertClipboard });
  if ('cdLookup' in p) writeSettings({ cdLookup: !!p.cdLookup });
  if ('convertWindow' in p) writeSettings({ convertWindow: !!p.convertWindow });
  if ('musicLayout' in p) writeSettings({ musicLayout: p.musicLayout === 'flat' ? 'flat' : 'artist' });
  if (p.videoDl && typeof p.videoDl === 'object') writeSettings({ videoDl: videoOpts.normalize({ ...readSettings().videoDl, ...p.videoDl }) });
  if ('shellMenu' in p && isWin && !!p.shellMenu !== !!readSettings().shellMenu) await setShellMenu(!!p.shellMenu);
  if ('theme' in p && THEMES.includes(p.theme)) { nativeTheme.themeSource = p.theme; writeSettings({ theme: p.theme }); }
  if ('accent' in p && (p.accent === '' || /^#[0-9a-f]{6}$/i.test(String(p.accent)))) { writeSettings({ accent: String(p.accent).toLowerCase() }); accentToJobs(); accentToSmall(); }
  settingsChanged();
  return settingsView();
});
const extAccent = () => (/^#[0-9a-f]{6}$/i.test(readSettings().accent || '') ? readSettings().accent : '');
// The accent colour (Settings → Appearance) in the Jobs window too.
let jobsAccentKey = null;
async function accentToJobs() {
  if (!jobsWin || jobsWin.isDestroyed()) return;
  const wc = jobsWin.webContents;
  if (jobsAccentKey) { try { await wc.removeInsertedCSS(jobsAccentKey); } catch { /* gone */ } jobsAccentKey = null; }
  const a = readSettings().accent;
  if (/^#[0-9a-f]{6}$/i.test(a || '')) jobsAccentKey = await wc.insertCSS(`:root { --red: ${a} !important; }`).catch(() => null);
}
async function quitApp() {
  if (jobs.size) {
    showWindow();
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Quit', 'Cancel'], defaultId: 1, cancelId: 1,
      message: `${jobs.size} job${jobs.size > 1 ? 's are' : ' is'} still running.`,
      detail: 'Quitting will cancel them.',
    });
    if (response !== 0) return;
  }
  quitting = true;
  app.quit();
}
function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'src', 'assets', 'tray.png'));
  tray = new Tray(icon);
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  updateTray();
}
function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const running = jobs.size;
  tray.setToolTip(running ? `Nabbit — ${running} job${running > 1 ? 's' : ''} running` : 'Nabbit');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Nabbit', click: () => showWindow() },
    { label: 'Mini player', type: 'checkbox', checked: !!(miniWin && !miniWin.isDestroyed() && miniWin.isVisible()), click: (m) => (m.checked ? openMini() : closeMini()) },
    { type: 'separator' },
    ...TOOLS.map(([label, target]) => ({ label, click: () => openTool(target) })),
    { type: 'separator' },
    { label: running ? `${running} job${running > 1 ? 's' : ''} running` : 'No jobs running', enabled: false },
    { label: 'Open Downloads folder', click: () => shell.openPath(downloadDir()) },
    { type: 'separator' },
    ...(isWin ? [{ label: 'Explorer right-click menu', type: 'checkbox', checked: !!readSettings().shellMenu, click: (m) => setShellMenu(m.checked) }] : []),
    ...(isWin ? [{ label: 'Start with Windows', type: 'checkbox', checked: startsWithWindows(), click: (m) => setStartWithWindows(m.checked) }] : []),
    { label: 'Settings…', click: () => openTool({ tool: 'settings' }) },
    { label: 'Quit Nabbit', click: () => quitApp() },
  ]));
}
// The first time the window is closed, say where Nabbit went.
let hinted = false;
function trayHint() {
  if (hinted) return;
  hinted = true;
  if (Notification.isSupported()) {
    new Notification({ title: 'Nabbit is still running', body: 'It\'s in the system tray. Right-click the icon for options, or choose Quit to close it.', silent: true }).show();
  }
}

// ---------- Browser extension bridge (see bridge.js) ----------
function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
let extBridge = null;
function startBridge() {
  extBridge = bridge.createBridge({
    storeFile: path.join(app.getPath('userData'), 'browser-extensions.json'),
    version: app.getVersion(),
    log: (line) => console.log(line),
    confirmPair: async ({ name, code }) => {
      showWindow();
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Allow', 'Deny'],
        defaultId: 1,
        cancelId: 1,
        title: 'Connect browser extension',
        message: `Connect "${name}" to Nabbit?`,
        detail: `It will be able to send links to the Video and Music Downloaders.\n\nCode: ${code}\n\nOnly click Allow if your browser shows the same code.`,
      });
      return response === 0;
    },
    options: () => ({ ...quick.options(), theme: currentTheme(), accent: extAccent() }),
    theme: () => currentTheme(),
    accent: () => extAccent(), // the accent colour (Settings → Appearance), so the extension matches
    // Signing in from your browser (Player → YouTube Music / SoundCloud): only while asked for.
    wants: () => [...signinWaits.keys()],
    session: (req) => takeSession(req),
    // The newest extension out (Firefox Add-ons), so an older one can say so and update itself.
    extLatest: () => extLatestNow(),
    // Your SoundCloud likes, reposts and comments, done in your browser (src/sc-sync.js).
    scJobs,
    download: ({ url, mode, options, title }) => (mode === 'later' && ytHome ? ytHome.later(url, title, true) : startJob('quick', { url, mode, options },
      `${mode === 'music' ? 'Music' : 'Video'} · ${title || url}`, { fromBrowser: true })),
    open: ({ url, mode }) => {
      showWindow();
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => send('ext-open', { url, mode }));
      else send('ext-open', { url, mode });
    },
  });
}
ipcMain.handle('ext-clients', () => (extBridge ? extBridge.clients() : []));

// ---------- Keeping the browser extension up to date ----------
// Firefox updates add-ons from Firefox Add-ons by itself, about once a day; the extension (0.7.1 on) also
// asks for an update when it starts and applies one straight away. Nabbit checks which version is out
// there (every 6 hours) and, when a connected extension is older (or too old to say), offers the update:
// Settings → Browser extension, and the extension's own popup.
const EXT_PAGE = 'https://addons.mozilla.org/firefox/addon/nabbit/';
const EXT_XPI = 'https://addons.mozilla.org/firefox/downloads/latest/nabbit/latest.xpi';
let extLatest = { v: null, at: 0 };
function extLatestNow() {
  if (Date.now() - extLatest.at > 6 * 3600000) {
    extLatest.at = Date.now();
    net.fetch('https://addons.mozilla.org/api/v5/addons/addon/nabbit/', { signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { const v = j && j.current_version && j.current_version.version; if (/^\d+(\.\d+){1,3}$/.test(v || '')) extLatest.v = v; })
      .catch(() => { extLatest.at = Date.now() - 5.5 * 3600000; }); // offline: again in half an hour
  }
  return extLatest.v;
}
const verNewer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
// → { latest, page, clients: [{ name, ext, old }] } (old: an update is out for it)
ipcMain.handle('ext-update-info', () => {
  const latest = extLatestNow();
  const clients = (extBridge ? extBridge.clients() : []).map((c) => ({ ...c, old: !!(c.seen && (c.ext ? latest && verNewer(latest, c.ext) : true)) }));
  return { latest, page: EXT_PAGE, clients };
});
// Update now: the newest version, opened in your browser (Firefox asks to update it).
ipcMain.handle('ext-update-open', () => shell.openExternal(EXT_XPI));
ipcMain.handle('ext-forget', () => { if (extBridge) extBridge.forgetAll(); return []; });
// The extension for Chrome, Edge, Brave and Opera (extension/chrome: built from the Firefox one by
// scripts/build-chrome-extension.js). A copy is kept in Nabbit's own folder (%APPDATA%\Nabbit\Chrome
// extension), where anyone on this PC can pick it with "Load unpacked" (the app's own folder may be in
// Program Files, and changes on every update). Refreshed when Nabbit's copy changes, so an update of
// Nabbit updates the extension too (Chrome picks it up when it restarts, or with ↻ on its extensions page).
const chromeExtSrc = () => (app.isPackaged ? path.join(process.resourcesPath, 'extension-chrome') : path.join(__dirname, 'extension', 'chrome'));
const chromeExtDir = () => path.join(app.getPath('userData'), 'Chrome extension');
function chromeExtFiles(dir) {
  const out = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r); else if (e.isFile()) out.push(r);
    }
  })(dir, '');
  return out.sort();
}
const CHROME_EXT_README = `Nabbit for Chrome, Edge, Brave and Opera
==========================================

1. Open your browser's extensions page:
     Chrome: chrome://extensions    Edge: edge://extensions
     Brave:  brave://extensions     Opera: opera://extensions
2. Turn on "Developer mode" (a switch at the top right, or bottom left in Edge).
3. Click "Load unpacked" and pick this folder.
4. Pin Nabbit from the puzzle-piece menu, click it, and pair it with Nabbit.

Keep this folder where it is: the browser loads the extension from here.
Nabbit refreshes it when Nabbit updates; restart the browser (or click the
refresh arrow on the extension's card) to get the new version.
`;
function syncChromeExt() {
  const src = chromeExtSrc(), dst = chromeExtDir();
  if (!isDir(src)) return isDir(dst) ? dst : '';
  const files = chromeExtFiles(src);
  const hash = crypto.createHash('sha1');
  for (const f of files) hash.update(f).update(fs.readFileSync(path.join(src, f)));
  const stamp = hash.digest('hex');
  const stampFile = path.join(dst, '.nabbit-copy');
  let have = '';
  try { have = fs.readFileSync(stampFile, 'utf8').trim(); } catch { have = ''; }
  if (have === stamp && isFile(path.join(dst, 'manifest.json'))) return dst;
  for (const f of files) {
    const to = path.join(dst, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, f), to);
  }
  fs.writeFileSync(path.join(dst, 'README.txt'), CHROME_EXT_README.replace(/\n/g, '\r\n'));
  fs.writeFileSync(stampFile, stamp);
  return dst;
}
app.whenReady().then(() => setTimeout(() => { try { syncChromeExt(); } catch (e) { console.warn('Chrome extension copy:', e.message); } }, 4000)).catch(() => {});
// Its folder opened (and its address copied), to pick with "Load unpacked".
ipcMain.handle('ext-chrome-folder', async () => {
  let dir = '';
  try { dir = syncChromeExt(); } catch { dir = ''; }
  if (!dir) dir = isDir(chromeExtSrc()) ? chromeExtSrc() : '';
  if (!dir) throw new Error('The Chrome extension folder is missing (run npm run pack:chrome).');
  clipCopy(dir);
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
  return dir;
});
app.on('window-all-closed', () => {
  // Only reached when quitting (closing the window just hides it to the tray).
  for (const job of jobs.values()) job.cancel();
  if (process.platform !== 'darwin') app.quit();
});
app.on('will-quit', () => { if (tray && !tray.isDestroyed()) tray.destroy(); });

// ---------- Dialogs / shell ----------
ipcMain.handle('pick-file', async (_e, filters) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('pick-files', async (_e, filters) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters });
  return r.canceled ? [] : r.filePaths;
});
// Optional { title, defaultPath } (e.g. "Save album to", starting in the folder used last time).
ipcMain.handle('pick-folder', async (_e, o = {}) => {
  const opts = { properties: ['openDirectory', 'createDirectory'] };
  if (o && typeof o.title === 'string') opts.title = o.title.slice(0, 120);
  if (o && typeof o.defaultPath === 'string' && path.isAbsolute(o.defaultPath) && fs.existsSync(o.defaultPath)) opts.defaultPath = o.defaultPath;
  const r = await dialog.showOpenDialog(win, opts);
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('default-folder', () => downloadDir());
ipcMain.handle('music-folder', () => musicDownloadDir());
// Settings → Where results go: the folders, to show and open.
ipcMain.handle('nabbit-folders', () => folders.all(homes(), curRoot()));
// "One Nabbit folder": pick where its Nabbit folder goes (Nabbit\Music, Nabbit\Videos, Nabbit\Misc inside).
ipcMain.handle('save-root-pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose where your Nabbit folder goes', defaultPath: saveRoot() || app.getPath('home'), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0] || !isDir(r.filePaths[0])) return null;
  // Picking the Nabbit folder itself means its parent (no Nabbit\Nabbit).
  const pick = path.basename(r.filePaths[0]).toLowerCase() === 'nabbit' ? path.dirname(r.filePaths[0]) : r.filePaths[0];
  writeSettings({ saveRoot: pick, saveLayout: 'folder' });
  libAddMusicFolder();
  libSyncNabbitFolder();
  settingsChanged();
  return settingsView();
});
ipcMain.handle('nabbit-folder-open', (_e, dir) => { if (folders.all(homes(), curRoot()).some((f) => f.dir === dir)) { fs.mkdirSync(dir, { recursive: true }); return shell.openPath(dir); } return null; });
ipcMain.handle('show-item', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
});

// ---------- Helpers ----------
// Duration and size, plus (for the converter) the embedded cover picture and the tags.
function probe(file) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'error', '-show_entries',
      'stream=index,codec_type,codec_name,width,height:stream_disposition=attached_pic:stream_tags:format=duration:format_tags',
      '-of', 'json', file], { windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout) => {
      try {
        const info = JSON.parse(stdout);
        const streams = info.streams || [];
        const pic = streams.find((s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic === 1);
        const video = streams.find((s) => s.width && s.height && s !== pic) || {};
        const audio = streams.find((s) => s.codec_type === 'audio') || {};
        resolve({
          duration: parseFloat(info.format?.duration) || 0,
          width: video.width || 0,
          height: video.height || 0,
          cover: pic ? { index: pic.index, codec: pic.codec_name, width: pic.width || 0, height: pic.height || 0 } : null,
          // Tags: the file's, plus the audio stream's (where OGG / Opus keep theirs).
          tags: { ...(info.format?.tags || {}), ...(audio.tags || {}) },
        });
      } catch {
        resolve({ duration: 0, width: 0, height: 0, cover: null, tags: {} });
      }
    });
  });
}

const encoderCache = new Map();
function hasEncoder(bin, name) {
  if (!encoderCache.has(bin)) {
    encoderCache.set(bin, new Promise((resolve) =>
      execFile(bin, ['-hide_banner', '-encoders'], { windowsHide: true, maxBuffer: 4 << 20 }, (_e, out) => resolve(out || ''))));
  }
  return encoderCache.get(bin).then((out) => new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(out));
}

// Every encoder name this ffmpeg has, as a Set.
// Filter names this ffmpeg has (e.g. libvmaf), cached per binary.
const filterCache = new Map();
function hasFilterList(bin) {
  if (!filterCache.has(bin)) {
    filterCache.set(bin, new Promise((resolve) => execFile(bin, ['-hide_banner', '-filters'], { windowsHide: true, maxBuffer: 4e6 }, (_e, out) =>
      resolve(new Set([...String(out || '').matchAll(/^\s*[T.][S.][C.]?\s+(\S+)/gm)].map((m) => m[1]))))));
  }
  return filterCache.get(bin);
}

/**
 * Size targets, content-adaptive resolution (a small "per-title" search): encode a short sample from the
 * middle at each candidate height with x264 at the equivalent bitrate, scale it back up, score it against
 * the original (VMAF when this ffmpeg has it, otherwise SSIM) and keep the best. Ties go to the bigger
 * picture. → the height to use (null = the source's), or undefined to keep the estimate.
 */
async function pickHeightTrial(job, ffmpeg, input, plan, info, codec, tmp) {
  const cands = plan.trial || [];
  if (cands.length < 2 || !info.width || !info.height) return undefined;
  const vmaf = (await hasFilterList(ffmpeg)).has('libvmaf');
  const len = Math.min(8, info.duration);
  const at = Math.max(0, info.duration / 2 - len / 2).toFixed(2);
  const kx = Math.max(16, Math.round(plan.kbps * (compressor.CODEC_GAIN[codec] || 1)));
  const fpsF = plan.fps ? `fps=${plan.fps},` : '';
  const W = info.width - (info.width % 2), H = info.height - (info.height % 2);
  const metric = vmaf ? `libvmaf=n_threads=${Math.max(1, Math.min(8, os.cpus().length))}` : 'ssim';
  let best = null;
  for (const [i, h] of cands.entries()) {
    job.status(`Finding the best resolution for this size · ${h}p (${i + 1}/${cands.length})`);
    const f = path.join(tmp, `trial${h}.mp4`);
    const span = [(i / cands.length) * 100, ((i + 1) / cands.length) * 100];
    await job.exec(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-ss', at, '-t', String(len), '-i', input, '-map', '0:v:0', '-an',
      '-vf', `${fpsF}scale=-2:${h}:flags=lanczos`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-b:v', `${kx}k`, '-maxrate', `${Math.round(kx * 1.5)}k`, '-bufsize', `${kx * 3}k`, f], { duration: len, range: span });
    let score = null;
    await job.exec(ffmpeg, ['-hide_banner', '-nostdin', '-i', f, '-ss', at, '-t', String(len), '-i', input, '-lavfi',
      `[0:v]scale=${W}:${H}:flags=bicubic,format=yuv420p,setpts=PTS-STARTPTS[d];[1:v]${fpsF}scale=${W}:${H},format=yuv420p,setpts=PTS-STARTPTS[r];[d][r]${metric}`,
      '-f', 'null', '-'], { onLine: (l) => {
      const m = vmaf ? l.match(/VMAF score[:=]\s*([\d.]+)/) : l.match(/SSIM .*All:([\d.]+)/);
      if (m) score = Number(m[1]) * (vmaf ? 1 : 100);
    } });
    fs.rm(f, { force: true }, () => {});
    if (score == null) return undefined;
    job.log(`Resolution trial: ${h}p → ${vmaf ? 'VMAF' : 'SSIM'} ${score.toFixed(2)}`);
    // Smaller must win clearly (VMAF +1, SSIM +0.15) to be worth the lost detail.
    if (!best || score > best.score + (vmaf ? 1 : 0.15)) best = { h, score };
  }
  return best.h >= info.height ? null : best.h;
}

async function hasEncoderList(bin) {
  await hasEncoder(bin, 'libx264');
  const out = await encoderCache.get(bin);
  return new Set([...out.matchAll(/^\s*[VAS][^\s]*\s+(\S+)/gm)].map((m) => m[1]));
}

// Names handed out while jobs run: two tools working at once (say, two compresses of the same file)
// would otherwise both pick "name_small.mp4", since neither has written it yet. Cleared when nothing runs.
const pathsTaken = new Set();
// Electron 44+: the clipboard answers with a promise (older versions return nothing).
function clipCopy(text) { try { Promise.resolve(require('electron').clipboard.writeText(String(text))).catch(() => {}); } catch { /* no clipboard */ } }

function uniquePath(dir, base, ext) {
  if (!jobs.size) pathsTaken.clear(); // (nothing running: the disk alone says what's taken)
  let candidate = path.join(dir, `${base}.${ext}`);
  let i = 1;
  while (fs.existsSync(candidate) || pathsTaken.has(candidate.toLowerCase())) candidate = path.join(dir, `${base} (${i++}).${ext}`);
  pathsTaken.add(candidate.toLowerCase());
  return candidate;
}

const toSeconds = (t) => {
  if (!t) return 0;
  return String(t).split(':').reverse().reduce((acc, v, i) => acc + parseFloat(v || 0) * 60 ** i, 0);
};

// ---------- Job runner ----------
// A job is an async function that runs one or more processes through ctx.exec().
const jobs = new Map();
let nextId = 1;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  if (channel.startsWith('job-')) {
    trackJob(channel, payload);
    if (jobsWin && !jobsWin.isDestroyed()) jobsWin.webContents.send(channel, payload);
    const j = payload && jobInfo.get(payload.id);
    if (j && CONV_TYPES.has(j.type) && convWin && !convWin.isDestroyed()) convWin.webContents.send(channel, payload);
  }
}

// What each job is doing, so the jobs popup can show jobs that started before it opened.
const jobInfo = new Map(); // id -> { id, title, status, percent, done, ok, output, error }
function trackJob(channel, d) {
  const j = jobInfo.get(d.id);
  if (!j) return;
  if (channel === 'job-status') j.status = d.text;
  else if (channel === 'job-progress') j.percent = d.percent;
  else if (channel === 'job-done') Object.assign(j, { done: true, ok: d.ok, output: d.output, outputs: d.outputs, error: d.error });
}

// Progress parsers: return seconds done (ffmpeg) or a percentage (yt-dlp), or null.
const ffmpegTime = (line) => {
  let m = line.match(/^out_time_(?:us|ms)=(\d+)/); // -progress pipe:1 (both are microseconds)
  if (m) return parseInt(m[1], 10) / 1e6;
  m = line.match(/time=(\d+:\d+:\d+\.\d+)/);
  return m ? toSeconds(m[1]) : null;
};
const ytPercent = (line) => {
  const m = line.match(/\[download\]\s+([\d.]+)%/);
  return m ? parseFloat(m[1]) : null;
};
// -progress output and ffmpeg's live stats line are noise in the log.
const isProgressNoise = (line) => /^[a-z_0-9]+=\S*$/.test(line) || /^(frame|size)=\s*\S+.*time=/.test(line);

class Job {
  constructor(id) {
    this.id = id;
    this.children = new Set();
    this.cancelled = false;
  }
  cancel() {
    this.cancelled = true;
    if (this.onCancelWait) { const f = this.onCancelWait; this.onCancelWait = null; f(); }
    for (const c of this.children) c.kill();
  }
  log(line) { send('job-log', { id: this.id, line }); }
  status(text) { send('job-status', { id: this.id, text }); }
  progress(percent) { send('job-progress', { id: this.id, percent: Math.max(0, Math.min(100, percent)) }); }
  // Per-track rows (albums, playlists, Soulseek): Recent downloads → Now → Tracks. rows: [{ key, name }];
  // state: waiting | queued | downloading (pct) | tagging | finishing | retry | done | failed, note: a few words.
  tracks(rows, keep = false) {
    const fresh = rows.map((r) => ({ key: String(r.key), name: String(r.name || '').slice(0, 200), state: r.state || 'waiting', pct: 0, note: '' }));
    this.rows = keep && this.rows ? [...this.rows, ...fresh.filter((r) => !this.rows.some((x) => x.key === r.key))] : fresh;
    this.sendRows(true);
  }
  track(key, patch) {
    const r = this.rows && this.rows.find((x) => x.key === String(key));
    if (!r) return;
    if (patch.pct != null) patch.pct = Math.max(0, Math.min(100, Math.round(patch.pct)));
    if (patch.state && patch.state !== 'downloading' && !('pct' in patch)) patch.pct = patch.state === 'done' ? 100 : r.pct;
    if (patch.state && !('note' in patch)) patch.note = '';
    Object.assign(r, patch);
    this.sendRows(patch.state != null && patch.state !== 'downloading');
  }
  sendRows(now) {
    const go = () => { this.rowsTimer = null; if (this.rows) send('job-tracks', { id: this.id, rows: this.rows }); };
    if (now) { clearTimeout(this.rowsTimer); go(); } else if (!this.rowsTimer) this.rowsTimer = setTimeout(go, 250);
  }

  // Runs a process. opts.duration enables ffmpeg progress, opts.range maps it into part of the bar,
  // opts.percent is a parser returning a percentage, opts.errors maps exit codes to messages,
  // opts.onLine sees every output line (e.g. to read a score).
  exec(bin, args, opts = {}) {
    // The converter's ffmpeg (vendor/engines) can fail on some PCs (blocked by antivirus, or a build this
    // PC can't run): then the same command once more with the ffmpeg that comes with Nabbit.
    const alt = bin !== FFMPEG && bin === converterFfmpeg() ? FFMPEG : null;
    if (!alt) return this.execOnce(bin, args, opts);
    return this.execOnce(bin, args, opts).catch((e) => {
      if (this.cancelled || /^Cancelled$/.test(e.message) || INPUT_FAULT.test(e.message)) throw e;
      this.log(`ffmpeg (converter engine) failed: ${e.message}. Trying Nabbit's own ffmpeg.`);
      return this.execOnce(alt, args, opts);
    });
  }
  execOnce(bin, args, { duration = 0, range = [0, 100], percent, errors = {}, onLine, cwd } = {}) {
    if (this.cancelled) return Promise.reject(new Error('Cancelled'));
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { windowsHide: true, ...(cwd ? { cwd } : {}) });
      this.children.add(child);
      this.log(`> ${path.basename(bin)} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
      const tail = [];
      const onData = (buf) => {
        for (const raw of buf.toString().split(/\r?\n|\r/)) {
          const line = raw.trim();
          if (!line) continue;
          if (onLine) onLine(line);
          const pct = percent ? percent(line) : duration ? ((ffmpegTime(line) ?? NaN) / duration) * 100 : NaN;
          if (Number.isFinite(pct)) this.progress(range[0] + ((range[1] - range[0]) * Math.min(100, pct)) / 100);
          if (isProgressNoise(line) || (percent && pct != null)) continue;
          this.log(line);
          tail.push(line);
          if (tail.length > 12) tail.shift();
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => {
        this.children.delete(child);
        reject(new Error(err.code === 'ENOENT' ? `${path.basename(bin)} was not found. Run "npm run setup".` : err.message));
      });
      child.on('close', (code) => {
        this.children.delete(child);
        if (this.cancelled) return reject(new Error('Cancelled'));
        if (code === 0) return resolve();
        // ffmpeg ends with a general "Conversion failed!" / "Error opening output files": an earlier line says why
        // (the first complaint is usually the cause, the rest follow from it).
        const useful = tail.filter((l) => !FF_GENERIC.test(l));
        const reason = errors[code] || useful.find((l) => /error|invalid|unsupported|no such|not found|failed|denied|cannot|can't|could not|unable/i.test(l))
          || useful[useful.length - 1] || tail[tail.length - 1];
        reject(new Error(reason || `${path.basename(bin)} exited with code ${code}`));
      });
    });
  }
}

// ffmpeg's closing lines that only say it failed, not why.
const FF_GENERIC = /^(conversion failed!?|error opening output files?: .*|error while filtering: .*|exiting normally.*|error closing file.*)$|non[- ]monoton|past duration|deprecated|guessed channel layout/i; // (and warnings that don't stop it)
// Faults in the file itself: another ffmpeg won't do better.
const INPUT_FAULT = /invalid data found|no such file|moov atom not found|does not contain any stream|input file not found/i;

// Conversions run a few at a time so a big batch doesn't start dozens of ffmpeg processes at once.
// Settings → Converter → Conversions at once (File Converter's "maximum number of simultaneous
// conversions"); Automatic: a quarter of the processor's threads, 1 to 4.
const CONVERT_AUTO = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 4)));
const convertSlots = () => { const n = Number(readSettings().convertAtOnce); return Number.isInteger(n) && n >= 1 && n <= 8 ? n : CONVERT_AUTO; };
let convertRunning = 0;
const convertQueue = [];
function convertSlot() {
  if (convertRunning < convertSlots()) {
    convertRunning++;
    return Promise.resolve();
  }
  return new Promise((resolve) => convertQueue.push(resolve));
}
function convertPump() {
  while (convertQueue.length && convertRunning < convertSlots()) { convertRunning++; convertQueue.shift()(); }
}
function releaseConvertSlot() {
  convertRunning = Math.max(0, convertRunning - 1);
  convertPump();
}

// Settings → Converter → Copy the converted files to the clipboard (File Converter's setting): once
// every conversion has finished, the files they made are on the clipboard, ready to paste in Explorer.
let convertMade = [];
let convertClipT = null;
function convertFinished(outputs) {
  if (readSettings().convertClipboard !== true || !isWin) return;
  convertMade.push(...(outputs || []).filter((f) => typeof f === 'string'));
  clearTimeout(convertClipT);
  convertClipT = setTimeout(() => {
    if (convertRunning || convertQueue.length || [...jobInfo.values()].some((j) => !j.done && (j.type === 'convert' || j.type === 'chain'))) return;
    const files = [...new Set(convertMade)].filter(isFile);
    convertMade = [];
    if (!files.length) return;
    // (A list of files, as Explorer copies them: Windows PowerShell's Set-Clipboard.) The paths go in
    // through the environment, never the command line.
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath ($env:NABBIT_CLIP -split "`n")'],
      { windowsHide: true, timeout: 20000, env: { ...process.env, NABBIT_CLIP: files.join('\n') } }, (e) => { if (e) console.warn('Copy converted files:', e.message); });
  }, 1200);
}

// ImageMagick (magick.js): fetched the first time a picture is converted.
let magickInst = null;
function magick() {
  if (!magickInst) magickInst = magickLib.createMagick({
    root: path.join(app.getPath('userData'), 'imagemagick'),
    fetch: (u, o) => net.fetch(u, o),
    execFile,
    tarExe: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'),
    tmpDir: app.getPath('temp'),
    log: (m) => console.log(m),
  });
  return magickInst;
}
// Before converting a picture: ImageMagick ready (fetched now if it never was; checked for a newer one
// in the background once a week). Without it, pictures ffmpeg can read still convert with ffmpeg.
async function magickFor(job, input) {
  const ext = path.extname(String(input)).slice(1).toLowerCase();
  const cat = presets.categoryOf(ext);
  if (!isWin || !(MAGICK_ONLY.includes(ext) || cat === 'image' || cat === 'animatedImage')) return;
  const m = magick();
  if (m.exe()) { m.ensure().catch(() => {}); return; }
  job.status('Getting ImageMagick');
  const tick = setInterval(() => { const st = m.status(); if (st.phase === 'downloading') job.status(`Getting ImageMagick · ${st.percent}%`); else if (st.phase === 'unpacking') job.status('Unpacking ImageMagick'); }, 400);
  try { await m.ensure(); } catch (e) {
    if (MAGICK_ONLY.includes(ext)) throw new Error(`.${ext} pictures need ImageMagick, and it couldn't be fetched: ${e.message}`);
    job.log(`ImageMagick couldn't be fetched (${e.message}); converting with ffmpeg.`);
  } finally { clearInterval(tick); }
}

// Context for the converter engine. `span` maps its 0-100% progress into part of the job's bar.
// ---------- Audio CDs (converter/cd.js, converter/cd-audio.ps1) ----------
// One read at a time per drive (a CD drive seeking between two tracks is slow and wears it); the
// disc's table of contents and its MusicBrainz release remembered while the same disc is in.
const cdChains = new Map(); // drive -> the last read's promise
function cdQueue(drive, fn) {
  const prev = cdChains.get(drive) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  cdChains.set(drive, next.catch(() => {}));
  return next;
}
const CD_PS = (args) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CD_SCRIPT, ...args];
const cdTocs = new Map(); // drive -> { at, toc }
const cdReleases = new Map(); // disc ID -> release | null
function cdToc(drive) {
  const had = cdTocs.get(drive);
  if (had && Date.now() - had.at < 20000) return Promise.resolve(had.toc); // (a batch of tracks: read once)
  return cdQueue(drive, () => new Promise((ok, no) => execFile('powershell.exe', CD_PS(['-Drive', drive, '-Toc']), { windowsHide: true, timeout: 60000 }, (e, out, err) => {
    if (e) return no(new Error(String(err || e.message).split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^(At |\+|CategoryInfo|FullyQualifiedErrorId)/.test(l)) || "Couldn't read the CD."));
    try {
      const toc = JSON.parse(String(out).trim().split(/\r?\n/).pop());
      toc.tracks = [].concat(toc.tracks || []);
      cdTocs.set(drive, { at: Date.now(), toc });
      ok(toc);
    } catch { no(new Error("Couldn't read the CD's track list.")); }
  })));
}
async function cdLookup(toc) {
  if (readSettings().cdLookup === false) return null;
  const id = cdLib.discId(toc);
  if (cdReleases.has(id)) return cdReleases.get(id);
  const count = toc.tracks.filter((t) => t.audio !== false).length;
  let rel = null;
  try {
    const r = await net.fetch(`https://musicbrainz.org/ws/2/discid/${encodeURIComponent(id)}?toc=${cdLib.tocParam(toc)}&inc=artist-credits+recordings&fmt=json`,
      { headers: { 'User-Agent': MB_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    if (r.ok) rel = cdLib.pickRelease(await r.json(), id, count);
  } catch { /* offline: plain track names */ }
  cdReleases.set(id, rel);
  return rel;
}
// The release's front cover (Cover Art Archive), once per release.
const cdCovers = new Map();
function cdCover(releaseId) {
  if (!cdCovers.has(releaseId)) cdCovers.set(releaseId, (async () => {
    const r = await net.fetch(`https://coverartarchive.org/release/${encodeURIComponent(releaseId)}/front-500`, { headers: { 'User-Agent': MB_UA }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    const file = path.join(app.getPath('temp'), `nabbit-cd-${releaseId.replace(/[^\w-]/g, '')}.jpg`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    return file;
  })().catch(() => null));
  return cdCovers.get(releaseId);
}

function converterCtx(job, span = [0, 100]) {
  const ffmpeg = converterFfmpeg();
  const map = (p) => span[0] + ((span[1] - span[0]) * p) / 100;
  const exec = (bin, args, opts = {}) => job.exec(bin, args, { ...opts, range: (opts.range || [0, 100]).map(map) });
  return {
    ffmpeg,
    gs: ghostscript(),
    officeScript: OFFICE_SCRIPT,
    exec,
    cd: isWin ? {
      toc: cdToc,
      lookup: cdLookup,
      cover: cdCover,
      read: (drive, track, out, range) => cdQueue(drive, () => exec('powershell.exe', CD_PS(['-Drive', drive, '-Track', String(track), '-OutputPath', out]), {
        range, percent: (l) => { const m = /^PROGRESS ([\d.]+)/.exec(l); return m ? Number(m[1]) : null; },
        onLine: (l) => { const m = /^UNREADABLE (\d+)/.exec(l); if (m) job.log(`${m[1]} sector(s) of track ${track} couldn't be read (a scratch?): silence there.`); },
      })),
    } : null,
    magick: isWin ? magick().exe() : null,
    run: (bin, args) => new Promise((ok, no) => execFile(bin, args, { windowsHide: true, timeout: 120000, maxBuffer: 16 << 20 }, (e, out, err) => (e ? no(new Error(String(err || e.message).trim().split(/\r?\n/).pop())) : ok(String(out || ''))))),
    log: (t) => job.log(t),
    probe,
    hasEncoder: (name) => hasEncoder(ffmpeg, name),
    status: (t) => job.status(t),
    progress: (p) => job.progress(map(p)),
    trash: (p) => shell.trashItem(p),
  };
}

// ---------- Download post-processing (shared by single and album downloads) ----------
// Validates the optional step after downloading: remux (stream copy), reencode (size / fps) or convert (preset).
function parsePost(p) {
  if (!p) return null;
  const REMUX_EXTS = ['mp4', 'mov', 'mkv', 'webm', 'aac', 'mp3', 'ogg', 'flac'];
  if (p.type === 'remux' && REMUX_EXTS.includes(p.ext)) return { type: 'remux', ext: p.ext };
  if (p.type === 'best') {
    const ext = p.ext === 'mp3' ? 'mp3' : 'flac';
    const name = ext === 'mp3' ? 'To Mp3' : 'To Flac';
    const preset = presets.loadPresets(app.getPath('userData')).find((x) => x.name === name);
    if (!preset) throw new Error(`Converter preset "${name}" not found. Use "Reset presets" in the Converter tab.`);
    return { type: 'best', ext, preset };
  }
  if (p.type === 'reencode' && ['mp4', 'mov', 'mkv', 'webm'].includes(p.ext)) {
    const height = parseInt(p.height, 10);
    const fps = parseInt(p.fps, 10);
    if (!(height >= 144 && height <= 4320) || !(fps >= 1 && fps <= 240)) throw new Error('Invalid resolution or frame rate.');
    return { type: 'reencode', ext: p.ext, height, fps };
  }
  if (p.type === 'convert' && typeof p.preset === 'string') {
    const preset = presets.loadPresets(app.getPath('userData')).find((x) => x.name === p.preset);
    if (!preset) throw new Error(`Converter preset "${p.preset}" not found. Use "Reset presets" in the Converter tab.`);
    // Optional exact resolution, frame rate, bitrates and sample size (any value) applied while converting.
    const int = (v) => (v != null && v !== '' ? parseInt(v, 10) : null);
    const target = { height: int(p.height), fps: int(p.fps), videoKbps: int(p.videoKbps), audioKbps: int(p.audioKbps), sampleBits: int(p.sampleBits), sampleRate: int(p.sampleRate) };
    if (target.sampleRate != null && !(target.sampleRate >= 8000 && target.sampleRate <= 384000)) throw new Error('Invalid sample rate.');
    const bad = (v, lo, hi) => v != null && !(v >= lo && v <= hi);
    if (bad(target.height, 16, 8640) || bad(target.fps, 1, 480) || bad(target.videoKbps, 50, 500000) || bad(target.audioKbps, 8, 1536) ||
        (target.sampleBits != null && ![16, 24].includes(target.sampleBits))) {
      throw new Error('Invalid resolution, frame rate, bitrate or sample size.');
    }
    return { type: 'convert', preset, target: Object.values(target).some((v) => v != null) ? target : null };
  }
  return null;
}

// Runs the post step on a downloaded file (named with tmpTag) and returns the final file(s).
// span: part of the job's progress bar to use.
async function applyPost(job, downloaded, post, tmpTag, span) {
  const { dir, ext } = path.parse(downloaded);
  const name = path.parse(downloaded).name.replace(tmpTag, ''); // final name without the temporary tag
  if (post.type === 'best') {
    // Highest quality possible → FLAC (16-bit) or MP3 (320 kbps), keeping the tags (the converter copies
    // them; the cover is embedded afterwards like any music file), at the source's sample rate but at
    // most 48 kHz. A file already in the chosen format is kept as it is, and so is an MP3 when FLAC was
    // chosen: converting can't improve it.
    const e = ext.slice(1).toLowerCase();
    const want = post.ext === 'mp3' ? 'mp3' : 'flac';
    const lossless = ['flac', 'wav', 'aif', 'aiff'].includes(e);
    if (e === want || (want === 'flac' && !lossless && (e === 'mp3' || !/\.(webm|opus|ogg|m4a|mp4|aac)$/i.test(ext)))) {
      const final = uniquePath(dir, name, e);
      moveFile(downloaded, final);
      job.log(`Kept as ${e.toUpperCase()}: converting it to ${want.toUpperCase()} wouldn't improve it.`);
      return [final];
    }
    const rate = Math.min(48000, await sampleRateOf(downloaded));
    const target = want === 'mp3' ? { audioKbps: 320, sampleRate: rate } : { sampleBits: 16, sampleRate: rate };
    return applyPost(job, downloaded, { type: 'convert', preset: post.preset, target }, tmpTag, span);
  }
  if (post.type === 'remux') {
    // Copy the streams into the new container: no re-encoding, no quality loss.
    job.status(`Remuxing to ${post.ext.toUpperCase()}`);
    const out = uniquePath(dir, name, post.ext);
    const audioOnly = ['aac', 'mp3', 'ogg', 'flac'].includes(post.ext);
    const maps = audioOnly ? ['-vn', '-map', '0:a:0'] : ['-map', '0:v?', '-map', '0:a?'];
    try {
      await job.exec(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', downloaded, ...maps, '-c', 'copy',
        ...(post.ext === 'mp4' || post.ext === 'mov' ? ['-movflags', '+faststart'] : []), out], { range: span });
    } finally {
      fs.rmSync(downloaded, { force: true });
    }
    return [out];
  }
  if (post.type === 'reencode') {
    // Out-of-range resolution / frame rate: scale and/or change the frame rate, re-encoding the video
    // (H.264 for MP4/MOV/MKV, VP9 for WebM). Audio is copied when the container can hold it.
    job.status(`Re-encoding to ${post.height}p ${post.fps} fps`);
    const out = uniquePath(dir, name, post.ext);
    const { duration } = await probe(downloaded);
    const webm = post.ext === 'webm';
    const video = webm
      ? ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
    const audio = webm ? ['-c:a', 'libopus', '-b:a', '160k'] : post.ext === 'mkv' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
    try {
      await job.exec(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', downloaded, '-map', '0:v:0', '-map', '0:a?',
        '-vf', `scale=-2:${post.height}:flags=lanczos,fps=${post.fps}`, ...video, ...audio,
        ...(webm ? [] : ['-movflags', '+faststart']), out], { duration, range: span });
    } finally {
      fs.rmSync(downloaded, { force: true });
    }
    return [out];
  }
  // Convert with the Converter engine and its preset (re-encode).
  const t = post.target || {};
  const detail = [t.height && `${t.height}p`, t.fps && `${t.fps} fps`, t.videoKbps && `${t.videoKbps} kbps`, t.audioKbps && `${t.audioKbps} kbps audio`, t.sampleBits && `${t.sampleBits}-bit`, t.sampleRate && `${t.sampleRate / 1000} kHz`].filter(Boolean);
  job.status(`Converting to ${post.preset.outputType.toUpperCase()}` + (detail.length ? ` · ${detail.join(' · ')}` : ''));
  const preset = { ...post.preset, inputTypes: [...new Set([...post.preset.inputTypes, ext.slice(1).toLowerCase()])], inputPostConversionAction: 'None' };
  try {
    const outputs = await converter.convert(converterCtx(job, span), preset, downloaded, { target: post.target });
    // The converter names outputs after its input; drop the temporary tag.
    return outputs.map((p) => {
      const parsed = path.parse(p);
      if (!parsed.name.includes(tmpTag)) return p;
      // "<title><tag> (2)" happens when input and output share an extension (e.g. MP4 → MP4):
      // the " (2)" only avoided the temporary file, so drop it along with the tag.
      const [before, after] = parsed.name.split(tmpTag);
      const final = uniquePath(parsed.dir, before + (/^ \(\d+\)$/.test(after) ? '' : after), parsed.ext.slice(1));
      moveFile(p, final);
      return final;
    });
  } finally {
    fs.rmSync(downloaded, { force: true });
  }
}

// ---------- Music extras: cover art + lyrics ----------
const LRCLIB_UA = `Nabbit/${app.getVersion ? app.getVersion() : '0.3.8'} (desktop media toolbox)`;

// yt-dlp args to save each track's thumbnail (as JPEG) into a temporary folder, plus cleanup.
function musicExtras(o) {
  const cover = o.cover !== false;
  const lyrics = o.lyrics !== false;
  const thumbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nabbit-covers-'));
  const args = cover ? ['--write-thumbnail', '--convert-thumbnails', 'jpg', '-o', `thumbnail:${path.join(thumbDir, '%(id)s.%(ext)s')}`] : [];
  return { cover, lyrics, thumbDir, args, cleanup: () => fs.rmSync(thumbDir, { recursive: true, force: true }) };
}

// Square album cover (max 1000 px) from a track's thumbnail, made once per track and reused.
async function squareCover(job, id, extras) {
  const thumb = id ? path.join(extras.thumbDir, `${id}.jpg`) : null;
  if (!thumb || !fs.existsSync(thumb)) return null;
  const sq = path.join(extras.thumbDir, `${id}.cover.jpg`);
  if (!fs.existsSync(sq)) {
    await job.exec(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', thumb,
      '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale='min(1000,iw)':-2", '-q:v', '2', sq]);
  }
  return sq;
}

// Writes cover.jpg into the album folder. An existing cover.jpg is left alone.
async function albumCover(job, tracks, extras, albumDir) {
  const dest = path.join(albumDir, 'cover.jpg');
  if (fs.existsSync(dest)) return null;
  for (const t of tracks) {
    try {
      const sq = await squareCover(job, t.id, extras);
      if (sq) {
        fs.copyFileSync(sq, dest);
        return dest;
      }
    } catch (e) {
      job.log(`cover.jpg skipped: ${e.message}`);
    }
  }
  return null;
}

// Embeds cover art (square, max 1000 px) and lyrics (synced when LRCLIB has them) into a finished
// audio file. MP3 lyrics go in as an ID3 USLT frame (music.id3SetLyrics). Returns extra files (none).
async function finishMusic(job, file, meta, extras, span) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const extra = [];
  let cover = null;
  if (extras.cover && music.COVER_FORMATS.includes(ext)) {
    try {
      const sq = await squareCover(job, meta.id, extras);
      if (sq) {
        const { width, height } = await probe(sq);
        cover = { file: sq, width: width || 0, height: height || 0, data: fs.readFileSync(sq) };
      }
    } catch (e) {
      job.log(`Cover art skipped: ${e.message}`);
    }
  }
  let lyricsText = null;
  if (extras.lyrics) {
    job.status('Looking up lyrics');
    try {
      const found = await music.findLyrics((url, opts) => net.fetch(url, { ...opts, signal: AbortSignal.timeout(10000) }), meta, LRCLIB_UA);
      lyricsText = found ? found.synced || found.plain : null;
      job.log(found ? (found.instrumental ? 'Lyrics: instrumental' : `Lyrics: ${found.synced ? 'synced' : 'plain'}`) : 'Lyrics: not found on LRCLIB');
    } catch (e) {
      job.log(`Lyrics skipped: ${e.message}`);
    }
  }
  if (cover || lyricsText) {
    job.status('Tagging');
    const tmp = path.join(path.dirname(file), `${path.parse(file).name}.nabbit-tag.${ext}`);
    let metaFile = null;
    try {
      // OGG / Opus with a cover: the tags go through an ffmetadata file (see music.embedArgs).
      if ((ext === 'ogg' || ext === 'opus') && cover && music.COVER_FORMATS.includes(ext)) {
        const { tags } = await probe(file);
        metaFile = writeFfmetadata(path.join(app.getPath('temp'), `nabbit-${job.id}-${Date.now()}.ffmeta`), {
          ...tags,
          METADATA_BLOCK_PICTURE: music.pictureBlock(cover.data, cover.width, cover.height),
          ...(lyricsText ? { LYRICS: lyricsText } : {}),
        });
      }
      await job.exec(FFMPEG, music.embedArgs(file, tmp, ext, cover, lyricsText, metaFile), { range: span });
      fs.rmSync(file, { force: true });
      moveFile(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      job.log(`Tagging skipped: ${e.message}`);
    } finally {
      if (metaFile) fs.rmSync(metaFile, { force: true });
    }
  }
  if (lyricsText && ext === 'mp3') {
    try {
      const tagged = music.id3SetLyrics(fs.readFileSync(file), lyricsText);
      if (tagged) {
        const tmp = `${file}.nabbit-lyrics`;
        fs.writeFileSync(tmp, tagged);
        fs.rmSync(file, { force: true });
        moveFile(tmp, file);
      } else job.log('Lyrics skipped: this MP3 has a tag Nabbit can\'t edit safely.');
    } catch (e) {
      job.log(`Lyrics skipped: ${e.message}`);
    }
  }
  return extra;
}

// ---------- Tools ----------
const isFile = (p) => typeof p === 'string' && fs.existsSync(p) && fs.statSync(p).isFile();
const isDir = (p) => { try { return typeof p === 'string' && fs.statSync(p).isDirectory(); } catch { return false; } };

const tools = {
  // Soulseek: an album (or song) from a search view; see slskDownloadGroup.
  // o: { session, key, user?, folder?, files?: [paths] }
  async slsk(job, o) {
    const sess = slskSessions.get(Number(o.session));
    const g = sess && sess.view && sess.view.find((x) => x.key === o.key);
    if (!g) throw new Error('That search is gone; search again.');
    try {
      return await slskDownloadGroup(job, sess, g, { ...o, meta: cleanMeta(o.meta) });
    } finally { fs.rm(path.join(app.getPath('temp'), `nabbit-${job.id}-cover.jpg`), { force: true }, () => {}); }
  },
  // Soulseek batch: find and download each item (from any input type; see slsk-inputs.js), one after another.
  async 'slsk-batch'(job, o) { return slskBatch(job, o); },
  // Music Downloader, "Soulseek · lossless FLAC": Soulseek first, YouTube Music for the rest.
  async 'slsk-auto'(job, o) { return slskAuto(job, o); },
  // Video / Music downloader (yt-dlp). videoId / audioId are format IDs picked in the Downloader dropdowns.
  async download(job, o) {
    if (subsonic.isServerUrl(o.url)) return srvDownload(job, o);
    if (typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url)) throw new Error('Enter a link starting with http:// or https://');
    const fmtId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:=-]{1,64}$/.test(v) ? v : null);
    const videoId = fmtId(o.videoId);
    const audioId = fmtId(o.audioId);
    const container = ['mp4', 'mov', 'webm', 'mkv'].includes(o.container) ? o.container : null;
    // Quick downloads (browser extension menu): a format selector and sort order instead of format IDs.
    const selector = typeof o.selector === 'string' && /^[\w\[\]=<>^$*+\/.:,!-]{1,120}$/.test(o.selector) ? o.selector : null;
    const sort = typeof o.sort === 'string' && /^[\w:,+.~-]{1,120}$/.test(o.sort) ? o.sort : null;
    // One-click song downloads (right-click a streamed song → Download): an album format name
    // (music.albumFormat, e.g. "best:flac") instead of format IDs.
    let quick = null;
    if (o.music && !videoId && !audioId && !selector && typeof o.format === 'string') {
      try { quick = music.albumFormat(o.format); } catch { quick = null; }
    }
    const post = parsePost(o.post || (quick && quick.post));
    const extras = o.music ? musicExtras(o) : null;
    // A YouTube (Music) song: its place on its album looked up while it downloads (written in after).
    const vidOf = o.music && !o.noTrackLookup ? ytVideoId(o.url) : null;
    const trackP = vidOf ? albumTrackOf({ videoId: vidOf }).catch(() => null) : null;
    // (And for a plain YouTube video: the same song on YouTube Music, for its album and details.)
    const detailsP = vidOf ? ytmSongDetails({ videoId: vidOf }).catch(() => null) : null;
    const fileList = path.join(os.tmpdir(), `nabbit-dl-${job.id}-${Date.now()}.txt`);
    // With a remux/convert step, download to a temporary name first: the intermediate file is deleted
    // afterwards, so it must never be a file that already existed in the folder.
    const tmpTag = `.nabbit-part-${job.id}-${Date.now()}`;
    // Music Downloader: name files "Artist - Title" and write title / artist / album tags into the file.
    const baseName = o.music ? '%(artist,creator,uploader)s - %(track,title)s' : '%(title)s';
    const outName = (post ? `${baseName}${tmpTag}` : baseName) + '.%(ext)s';
    const args = ['--newline', '--no-playlist', '--ffmpeg-location', dlFfmpeg(), '-P', o.outDir, '-o', outName];
    if (o.music) args.push('--embed-metadata', ...music.musicTagArgs(), ...extras.args);
    if (videoId && audioId) args.push('-f', `${videoId}+${audioId}`, '--merge-output-format', container || 'mkv');
    else if (videoId || audioId) args.push('-f', videoId || audioId);
    else if (selector || quick) {
      args.push('-f', selector || quick.selector);
      if (sort) args.push('-S', sort);
      if (!o.music) args.push('--merge-output-format', container || 'mkv');
    }
    else if (o.music) args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3'); // no separate audio: extract it as MP3
    else args.push('-f', 'bv*+ba/b'); // site offered no format list: best available
    // Video downloads: Settings → Video Downloader (SponsorBlock, chapters, pauses between downloads).
    if (!o.music) args.push(...videoOpts.args(readSettings().videoDl, { batch: o.batch === true }));
    // A YouTube video: its details (channel, date, description) written into the file and noted for the
    // Video section (youtube-home.js: channels, the player's details and SponsorBlock).
    const ytMeta = !o.music && ytHome && ytHome.isYt(o.url) ? path.join(os.tmpdir(), `nabbit-ytmeta-${job.id}-${Date.now()}.jsonl`) : null;
    if (ytMeta) args.push('--embed-metadata', '--print-to-file', ytHome.META_PRINT, ytMeta);
    // Report each finished file (for the remux / convert / music steps).
    args.push('--print-to-file', o.music ? music.PRINT_TEMPLATE : 'after_move:filepath', fileList, '--no-simulate');
    args.push('--', o.url); // '--' stops a URL from being parsed as an option

    // Video and audio download one after the other: weight each part by its size so the bar climbs once.
    const w = Array.isArray(o.weights) && videoId && audioId ? o.weights.map((n) => Math.max(0, Number(n) || 0)) : [];
    const total = w.reduce((a, b) => a + b, 0);
    const shares = total ? w.map((n) => n / total) : [1];
    let part = -1;
    const percent = (line) => {
      if (/^\[download\] Destination:/.test(line)) {
        part = Math.min(part + 1, shares.length - 1);
        job.status(shares.length > 1 ? (part === 0 ? 'Downloading video' : 'Downloading audio') : 'Downloading');
        return null;
      }
      if (/^\[Merger\]/.test(line)) { job.status('Merging'); return 100; }
      const pct = ytPercent(line);
      if (pct == null) return null;
      const i = Math.max(0, part);
      return shares.slice(0, i).reduce((a, b) => a + b, 0) * 100 + shares[i] * pct;
    };
    job.status('Starting');
    const end = post ? (post.type === 'remux' ? 95 : post.type === 'reencode' ? 60 : 75) : 100;
    const downloadEnd = extras && end === 100 ? 92 : end;
    let lines = [];
    try {
      await job.exec(ytDlpPath(), args, { percent, range: [0, downloadEnd] });
      lines = fs.existsSync(fileList) ? fs.readFileSync(fileList, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    } catch (err) {
      if (extras) extras.cleanup();
      if (ytMeta) fs.rmSync(ytMeta, { force: true });
      throw err;
    } finally {
      fs.rmSync(fileList, { force: true });
    }
    const meta = o.music ? lines.map(music.parsePrintLine).filter(Boolean).pop() : null;
    const downloaded = meta ? meta.filepath : lines.pop() || null;
    try {
      let outputs = [downloaded || o.outDir];
      if (post) {
        if (!downloaded || !fs.existsSync(downloaded) || !downloaded.includes(tmpTag)) {
          throw new Error("Downloaded, but couldn't find the file to remux/convert.");
        }
        outputs = await applyPost(job, downloaded, post, tmpTag, [end, extras ? 92 : 100]);
      }
      if (extras && meta) {
        const extra = [];
        for (const f of outputs) extra.push(...(await finishMusic(job, f, meta, extras, [92, 100])));
        outputs = outputs.concat(extra);
      }
      // Its track number on its album (not 1 for every song). A song with no album (a plain YouTube
      // video): the same song on YouTube Music gives its album, track, year, title and cover.
      if (trackP) {
        const wait = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), 30000))]);
        for (const f of outputs) {
          if (typeof f !== 'string' || !musicLayout.isAudio(f) || !isFile(f)) continue;
          try {
            const { tags, duration } = await musicTagsOf(f);
            // On an album YouTube Music knows (it plays the song from it): just its track number.
            const tr = tags.album ? await wait(trackP) : null;
            if (tr) {
              job.status('Writing its track number');
              // (With the album's own album artist: a compilation's songs stay one album.)
              const aa = tr.albumArtist && musicLayout.albumArtistOf(tags) !== tr.albumArtist ? { albumArtist: tr.albumArtist } : {};
              await writeTrackTag(f, `${tr.n}/${tr.total}`, aa);
            } else {
              job.status('Finding it on YouTube Music');
              let d = await wait(detailsP);
              // (Not by its video: by its artist and title, as YouTube Music lists the song.)
              if (!d) d = await wait(ytmSongDetails({ title: tags.title || '', artist: tags.artist || '', duration }));
              if (!d) { job.log("Not found on YouTube Music: it keeps the video's details."); continue; }
              job.status('Writing its album details');
              await writeSongDetails(job, f, d);
              job.log(`From YouTube Music: ${d.artist} · ${d.album} · track ${d.track}${d.year ? ` · ${d.year}` : ''}`);
            }
          } catch (e) { job.log(`Album details not written: ${e.message}`); }
        }
      }
      if (ytMeta) { try { ytHome.record(ytMeta, outputs, o.ytExtra && typeof o.ytExtra === 'object' ? o.ytExtra : {}); } catch (e) { job.log(`Its YouTube details weren't kept: ${e.message}`); } }
      job.progress(100);
      return outputs;
    } finally {
      if (extras) extras.cleanup();
    }
  },

  // Playlist Converter → Nabbit playlist: each song downloaded (one at a time, remuxed: tagged OGG / M4A) into
  // <Nabbit Music folder>\Playlist\<name>. → the song files, in the playlist's order (Player mode then
  // makes the Nabbit playlist of them, with the songs you already had).
  async playlist(job, o) {
    const rows = (Array.isArray(o.rows) ? o.rows : []).filter((r) => r && typeof r.url === 'string' && /^https:\/\//.test(r.url)).slice(0, 10000);
    if (!rows.length) throw new Error('No songs to download.');
    // Into the music folder (then filed into Artist\\Album folders, and listed in Playlists\\<name>.m3u8);
    // with that turned off, a folder of its own as before.
    const oldDir = path.join(musicDownloadDir(), 'Playlist', music.safeName(o.name, 'Playlist'));
    const outDir = musicLayoutOn() ? musicDownloadDir() : oldDir;
    fs.mkdirSync(outDir, { recursive: true });
    const n = rows.length, files = [], failed = [];
    // Picks up where it left off: each song saved is noted (Nabbit's data folder), so running the same
    // playlist again (after a cancel, a crash, more songs added) skips those. (Notes from before were
    // kept in the playlist's own folder: read from there too.)
    const notes = playlistNotesFile(o.name);
    let done = {};
    try { done = JSON.parse(fs.readFileSync(notes, 'utf8')) || {}; } catch { try { done = JSON.parse(fs.readFileSync(path.join(oldDir, '.nabbit-playlist.json'), 'utf8')) || {}; } catch { done = {}; } }
    try { fs.mkdirSync(path.dirname(notes), { recursive: true }); } catch { /* written next to nothing */ }
    let skipped = 0;
    for (let i = 0; i < n; i++) {
      if (job.cancelled) throw new Error('Cancelled');
      const r = rows[i];
      if (done[r.url] && isFile(done[r.url])) { files.push(done[r.url]); skipped++; job.progress(((i + 1) / n) * 100); continue; }
      // The same job, its bar and status showing this song's part.
      const sub = Object.create(job);
      sub.progress = (p) => job.progress(((i + Math.max(0, Math.min(100, p)) / 100) / n) * 100);
      sub.status = (t) => job.status(`${i + 1} of ${n} · ${t}`);
      sub.status('Starting');
      // A remux (the stream copied, no re-encoding) into a container that holds tags and cover art:
      // Opus / Vorbis into OGG; a song with no such stream (some SoundCloud tracks) as its M4A.
      let song = null, err = null;
      for (const format of ['remux:ogg', 'orig:m4a']) {
        try {
          const out = await tools.download(sub, { url: r.url, music: true, format, cover: o.cover !== false, lyrics: o.lyrics !== false, outDir });
          song = (out || []).find((f) => typeof f === 'string' && folders.kindOf(f) === 'audio' && isFile(f)) || null;
          if (song) break;
        } catch (e) {
          if (job.cancelled) throw e;
          err = e;
          if (!/Requested format is not available|format.*not available/i.test(e.message)) break; // only a missing stream is worth the other one
        }
      }
      if (song) {
        files.push(song);
        done[r.url] = song;
        try { fs.writeFileSync(notes, JSON.stringify(done)); } catch { /* not kept */ }
      } else {
        job.log(`Couldn't download ${[r.artist, r.title].filter(Boolean).join(' - ') || r.url}${err ? `: ${err.message}` : ''}`);
        failed.push(r.title || r.url);
      }
      job.progress(((i + 1) / n) * 100);
    }
    if (!files.length) throw new Error(`None of the songs downloaded${failed.length ? ` (${failed.length} failed)` : ''}.`);
    job.status(`Done${skipped ? ` · ${skipped} already there` : ''}${failed.length ? ` · ${failed.length} of ${n} failed` : ''}`);
    if (skipped) job.log(`${skipped} song${skipped === 1 ? ' was' : 's were'} already downloaded (from an earlier run): skipped.`);
    return files;
  },

  // Music Downloader: a whole album or playlist (all tracks, or the ones ticked in the track list).
  async album(job, o) {
    if (typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url)) throw new Error('Invalid album link.');
    // A list rebuilt from YouTube Music songs (a DRM service's playlist): each song's own link.
    const urls = Array.isArray(o.urls) ? o.urls.filter((u) => typeof u === 'string' && /^https:\/\/[^\s]+$/.test(u)).slice(0, 10000) : null;
    if (typeof o.outDir !== 'string' || !fs.existsSync(o.outDir)) throw new Error('Choose a folder to save to.');
    const fmt = music.albumFormat(o.format);
    const post = fmt.post ? parsePost({ ...fmt.post, audioKbps: o.audioKbps, sampleBits: o.sampleBits, sampleRate: o.sampleRate }) : null;
    const items = Array.isArray(o.items) ? o.items.map((n) => parseInt(n, 10)).filter((n) => n >= 1 && n <= 10000) : [];
    if (!items.length) throw new Error('No tracks selected.');
    const folder = music.safeName(o.folderName, 'Album');
    const albumDir = path.join(o.outDir, folder);
    const extras = musicExtras(o);
    const fileList = path.join(os.tmpdir(), `nabbit-album-${job.id}-${Date.now()}.txt`);
    const tmpTag = `.nabbit-part-${job.id}-${Date.now()}`;
    // "01 - Album Artist - Title.ext" (album artist = the uploader, set by musicTagArgs before the name is made).
    const name = `${urls ? '%(autonumber)02d' : '%(playlist_index)02d'} - %(meta_album_artist,uploader)s - %(track,title)s${post ? tmpTag : ''}.%(ext)s`;
    const args = ['--newline', ...(urls ? ['--no-playlist'] : ['--yes-playlist', '--playlist-items', items.join(',')]), '--ffmpeg-location', dlFfmpeg(),
      '-P', albumDir, '-o', name, '-f', fmt.selector, '--embed-metadata', ...music.musicTagArgs({ album: true }),
      // --no-write-playlist-metafiles: no "00 - Album - … .jpg" playlist thumbnail; cover.jpg is written below.
      ...extras.args, '--no-write-playlist-metafiles',
      '--print-to-file', music.PRINT_TEMPLATE, fileList, '--no-simulate', '--ignore-errors', '--', ...(urls || [o.url])];

    // Progress: "[download] Downloading item 3 of 12" + per-item percentage.
    let item = 0;
    let count = items.length;
    // Its tracks, each with its own state (Recent downloads → Tracks): titles from the window when sent.
    const titles = Array.isArray(o.titles) ? o.titles.map((t) => (typeof t === 'string' ? t : '')) : [];
    const rowKey = (i) => `yt${i}`;
    job.tracks((urls || items).map((x, i) => ({ key: rowKey(i), name: titles[i] || `Track ${urls ? i + 1 : x}` })), !!o.keepRows);
    const started = [];
    let cur = -1;
    const begin = (i) => {
      if (i === cur) return;
      if (cur >= 0) { const r = job.rows && job.rows.find((x) => x.key === rowKey(cur)); if (r && r.state === 'downloading') job.track(rowKey(cur), { state: 'downloaded' }); }
      cur = i;
      started.push(i);
      job.track(rowKey(i), { state: 'downloading', pct: 0 });
    };
    const percent = (line) => {
      // One song per link: "[youtube] Extracting URL: <link>" starts the next.
      const u = urls && /^\[\w+\] Extracting URL: (\S+)/.exec(line);
      if (u && urls.includes(u[1])) {
        item = urls.indexOf(u[1]);
        count = urls.length;
        begin(item);
        job.status(`Downloading track ${item + 1} of ${count}`);
        return (item / count) * 100;
      }
      const m = /^\[download\] Downloading item (\d+) of (\d+)/.exec(line);
      if (m) {
        item = Number(m[1]) - 1;
        count = Number(m[2]);
        begin(item);
        job.status(`Downloading track ${m[1]} of ${m[2]}`);
        return (item / count) * 100;
      }
      const pct = ytPercent(line);
      if (pct != null && cur >= 0) job.track(rowKey(cur), { state: 'downloading', pct });
      return pct == null ? null : ((item + pct / 100) / count) * 100;
    };
    const onLine = (line) => { if (cur >= 0 && /^ERROR:/.test(line)) job.track(rowKey(cur), { state: 'failed', note: line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]{6,}:\s*)?/, '').slice(0, 80) }); };
    job.status('Starting');
    fs.mkdirSync(albumDir, { recursive: true });
    let tracks = [];
    try {
      await job.exec(ytDlpPath(), args, { percent, range: [0, 70], onLine });
    } catch (err) {
      // --ignore-errors: a few unavailable tracks shouldn't lose the rest; fail only if nothing arrived.
      if (!fs.existsSync(fileList)) { extras.cleanup(); throw err; }
      job.log(`Some tracks failed: ${err.message}`);
    } finally {
      if (fs.existsSync(fileList)) tracks = fs.readFileSync(fileList, 'utf8').split(/\r?\n/).filter(Boolean).map(music.parsePrintLine).filter(Boolean);
      fs.rmSync(fileList, { force: true });
    }
    // Which row each downloaded track is (in the order they came, leaving out the ones that failed).
    const rowState = (i) => { const r = job.rows && job.rows.find((x) => x.key === rowKey(i)); return r ? r.state : ''; };
    const okRows = [...new Set(started)].filter((i) => rowState(i) !== 'failed');
    const rowOf = (i) => (okRows.length === tracks.length ? okRows[i] : -1);
    if (!tracks.length) {
      for (const i of okRows) job.track(rowKey(i), { state: 'failed', note: 'not downloaded' });
      extras.cleanup(); throw new Error('No tracks were downloaded.');
    }

    const finals = [];
    try {
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        const span = [70 + (30 * i) / tracks.length, 70 + (30 * (i + 1)) / tracks.length];
        const mid = (span[0] + span[1]) / 2;
        job.status(`Finishing track ${i + 1} of ${tracks.length}`);
        if (rowOf(i) >= 0) job.track(rowKey(rowOf(i)), { state: 'finishing' });
        let outs = [t.filepath];
        if (post) outs = await applyPost(job, t.filepath, post, tmpTag, [span[0], mid]);
        for (const f of outs) finals.push(f, ...(await finishMusic(job, f, t, extras, [mid, span[1]])));
        if (rowOf(i) >= 0) job.track(rowKey(rowOf(i)), { state: 'done' });
      }
      // (Counts that don't line up: every track that came is done.)
      if (!okRows.length || okRows.length !== tracks.length) for (const i of okRows) job.track(rowKey(i), { state: 'done' });
      for (const r of job.rows || []) if (r.key.startsWith('yt') && ['waiting', 'downloading', 'downloaded'].includes(r.state)) job.track(r.key, { state: 'failed', note: 'not downloaded' });
      // Album art as cover.jpg in the album folder (square, from the first track that has a thumbnail).
      if (extras.cover) {
        const cover = await albumCover(job, tracks, extras, albumDir);
        if (cover) finals.push(cover);
      }
    } finally {
      extras.cleanup();
    }

    if (o.package === 'zip') {
      job.status('Packaging zip');
      const zipPath = uniquePath(o.outDir, folder, 'zip');
      const files = finals.filter((f) => fs.existsSync(f)).sort();
      music.writeZip(files.map((f) => ({ path: f, name: `${folder}/${path.basename(f)}` })), zipPath);
      // Remove only the files this job created, then the folder if nothing else is in it.
      for (const f of files) fs.rmSync(f, { force: true });
      try { fs.rmdirSync(albumDir); } catch { /* folder had other files: keep it */ }
      job.progress(100);
      return [zipPath];
    }
    job.progress(100);
    return [finals[0] || albumDir, ...finals.slice(1)];
  },

  // Browser extension's download menu: download straight away with the chosen options.
  async quick(job, o) {
    const mode = o.mode === 'music' ? 'music' : 'video';
    const opts = quick.normalize(mode, o.options);
    const outDir = typeof o.outDir === 'string' && fs.existsSync(o.outDir) ? o.outDir : downloadDir();
    if (mode === 'video') return tools.download(job, { url: o.url, outDir, ...quick.videoArgs(opts), batch: o.batch === true });
    // Music: an album / playlist downloads as one, numbered and in its own folder (or zip).
    job.status('Looking up');
    const single = /[?&]v=|youtu\.be\//i.test(o.url) && !/\/playlist\?/i.test(o.url);
    const json = await ytDlpJson(o.url, single ? ['--no-playlist'] : ['--flat-playlist'], 120000, { shared: false });
    if (json._type === 'playlist') {
      const album = music.albumInfo(json);
      if (!album.count) throw new Error('That album or playlist has no playable tracks.');
      return tools.album(job, {
        url: o.url, outDir, items: album.entries.map((t) => t.index), total: album.count,
        format: opts.format, audioKbps: opts.audioKbps, sampleBits: opts.sampleBits, sampleRate: opts.sampleRate,
        package: opts.package, folderName: [album.artist, album.title].filter(Boolean).join(' - '),
      });
    }
    return tools.download(job, { ...quick.trackJob(o.url, opts), outDir });
  },

  // Thumbnail image (from the Downloader card's thumbnail menu)
  async thumbnail(job, o) {
    if (typeof o.url !== 'string' || !/^https:\/\//i.test(o.url)) throw new Error('Invalid thumbnail link.');
    if (typeof o.outDir !== 'string' || !fs.existsSync(o.outDir)) throw new Error('Choose a folder to save to.');
    job.status('Downloading thumbnail');
    const res = await net.fetch(o.url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(res.status === 404 ? "The site doesn't have this size for this video. Try another size." : `Download failed (HTTP ${res.status}).`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) throw new Error("That link didn't return an image.");
    const ext = { 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png', 'image/avif': 'avif', 'image/gif': 'gif' }[type] || 'jpg';
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > 25 * 1024 * 1024) throw new Error('Thumbnail is unexpectedly large.');
    // Safe file name from the video title: no characters Windows forbids, not too long.
    const title = String(o.title || 'thumbnail').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim().slice(0, 120) || 'thumbnail';
    const size = typeof o.label === 'string' && /^\d+x\d+$/.test(o.label) ? ` (${o.label})` : '';
    const out = uniquePath(o.outDir, `${title}${size}`, ext);
    fs.writeFileSync(out, data);
    job.progress(100);
    return [out];
  },

  // File converter (built-in engine ported from File Converter)
  async convert(job, o) {
    if (!isFile(o.input)) throw new Error('Input file not found.');
    const preset = presets.loadPresets(app.getPath('userData')).find((p) => p.name === o.preset);
    if (!preset) throw new Error(`Unknown preset: ${o.preset}`);
    const hwAccel = ['off', 'cuda', 'amf'].includes(o.hwAccel) ? o.hwAccel : 'off';

    job.status('Queued');
    await convertSlot();
    try {
      if (job.cancelled) throw new Error('Cancelled');
      await magickFor(job, o.input);
      // Into Music / Videos / Documents\\Nabbit (by what it makes), unless results stay beside the original.
      const out = saveLayout() !== 'beside' ? { ...preset, outputFileNameTemplate: folders.retarget(preset.outputFileNameTemplate, resultDir(o.input, preset.outputType || 'x', 'convert')) } : preset;
      const made = await converter.convert(converterCtx(job), out, o.input, { hwAccel });
      convertFinished(made);
      return made;
    } finally {
      releaseConvertSlot();
    }
  },

  // "Convert to anything": runs a chain of presets (converter/chain.js) in a temporary folder, then
  // puts the result(s) next to the original. e.g. DOCX → PDF → PNG, MP4 → MP3 → MIDI.
  async chain(job, o) {
    if (!isFile(o.input)) throw new Error('Input file not found.');
    const all = presets.loadPresets(app.getPath('userData'));
    const ext = path.extname(o.input).slice(1).toLowerCase();
    const r = chain.route(all, ext, String(o.to || '').toLowerCase());
    if (!r) throw new Error(`Nabbit can't turn .${ext} into ${o.to}.`);
    const hwAccel = ['off', 'cuda', 'amf'].includes(o.hwAccel) ? o.hwAccel : 'off';
    const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-chain-'));
    try {
      let files = [o.input];
      job.status('Queued');
      await convertSlot();
      try {
        await magickFor(job, o.input);
        for (let i = 0; i < r.steps.length; i++) {
          if (job.cancelled) throw new Error('Cancelled');
          const step = r.steps[i];
          const span = [(100 * i) / r.steps.length, (100 * (i + 1)) / r.steps.length];
          if (step.extra) {
            // An extra handler (converter/extra.js): the unusual formats.
            const h = extraHandlers.byId.get(step.extra);
            job.log(`Step ${i + 1} of ${r.steps.length}: ${h.label}`);
            job.status(h.label);
            const out = uniquePath(tmp, path.parse(files[0]).name, h.to);
            await h.run({ ...converterCtx(job, span), tmpDir: tmp }, files[0], out);
            if (!fs.existsSync(out)) throw new Error(`${h.label}: nothing was written.`);
            files = [out];
            continue;
          }
          const base = all.find((p) => p.name === step.preset);
          // Every step writes into the temporary folder and never touches the original.
          const preset = { ...base, inputPostConversionAction: 'None',
            outputFileNameTemplate: base.outputFileNameTemplate.split('(path)').join('(p)').split('(p)').join(tmp + path.sep) };
          job.log(`Step ${i + 1} of ${r.steps.length}: ${base.name}`);
          files = await converter.convert(converterCtx(job, span), preset, files[0], { hwAccel });
        }
      } finally {
        releaseConvertSlot();
      }
      // In the Nabbit folder for what it made (or next to the original), named after the original.
      const dir = resultDir(o.input, path.extname(files[0]).slice(1), 'convert');
      const name = path.parse(o.input).name;
      const made = files.map((f) => {
        const p = path.parse(f);
        const dest = files.length > 1 ? uniquePath(dir, p.name, p.ext.slice(1)) : uniquePath(dir, name, p.ext.slice(1));
        fs.copyFileSync(f, dest);
        return dest;
      });
      convertFinished(made);
      return made;
    } finally {
      fs.rm(tmp, { recursive: true, force: true }, () => {});
    }
  },

  // Trimmer: one or more segments, kept (or cut away), as separate files or merged into one.
  // o: { input, segments: [[start, end] …], keep, merge, mode: 'keyframe'|'exact', tracks: [stream index …], preset: Converter preset name | null }
  async trim(job, o) {
    if (!isFile(o.input)) throw new Error('Input file not found.');
    const info = await probeMedia(o.input);
    const duration = info.duration;
    if (!duration) throw new Error("Couldn't read how long this file is.");
    const mode = o.mode === 'exact' ? 'exact' : 'keyframe';
    const raw = Array.isArray(o.segments) ? o.segments.filter((g) => Array.isArray(g) && g.length === 2 && g.every(Number.isFinite)) : [];
    let segs = o.keep === false ? trimmer.invertSegments(raw, duration) : trimmer.cleanSegments(raw, duration);
    if (!segs.length) throw new Error('Nothing to export: add a segment first.');
    const wanted = new Set((o.tracks || []).map(Number));
    const tracks = info.tracks.filter((t) => wanted.has(t.index));
    if (!tracks.length) throw new Error('Pick at least one track to keep.');
    // Lossless cuts of a video start on a keyframe: seek to exactly that keyframe.
    if (mode === 'keyframe' && tracks.some((t) => t.type === 'video' && !t.cover)) {
      job.status('Finding keyframes');
      const text = await new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', o.input],
        { windowsHide: true, maxBuffer: 256 << 20 }, (_e, out) => resolve(out || '')));
      segs = trimmer.keyframeStarts(segs, trimmer.parseKeyframes(text));
    }
    const { name, ext } = path.parse(o.input);
    const outExt = trimmer.outputExt(ext, mode);
    const dir = resultDir(o.input, outExt, 'trim');
    const total = segs.reduce((n, g) => n + g[1] - g[0], 0);
    const merge = !!o.merge && segs.length > 1;
    // Optional output format: a Converter preset run on each finished cut (keeps the tags).
    const post = o.preset ? parsePost({ type: 'convert', preset: String(o.preset) }) : null;
    const tmpTag = post ? `.nabbit-part-${job.id}-${Date.now()}` : '';
    const cutEnd = post ? 50 : 100; // progress: cutting, then converting
    const finish = async (files) => {
      if (!post) return files;
      const finals = [];
      for (let i = 0; i < files.length; i++) {
        const span = [cutEnd + ((100 - cutEnd) * i) / files.length, cutEnd + ((100 - cutEnd) * (i + 1)) / files.length];
        finals.push(...(await applyPost(job, files[i], post, tmpTag, span)));
      }
      return finals;
    };
    const tmp = merge ? fs.mkdtempSync(path.join(os.tmpdir(), 'nabbit-trim-')) : null;
    const parts = [];
    try {
      let done = 0;
      for (let i = 0; i < segs.length; i++) {
        const [start, end] = segs[i];
        const out = merge ? path.join(tmp, `part${String(i + 1).padStart(3, '0')}.${outExt}`)
          : uniquePath(dir, (segs.length > 1 ? `${name}_part${String(i + 1).padStart(2, '0')}` : `${name}_trim`) + tmpTag, outExt);
        job.status(`${mode === 'exact' ? 'Re-encoding' : 'Cutting'} segment ${i + 1} of ${segs.length}`);
        const cutTo = merge ? cutEnd * 0.9 : cutEnd;
        const span = [(done / total) * cutTo, ((done + end - start) / total) * cutTo];
        await job.exec(FFMPEG, trimmer.cutArgs({ input: o.input, start, end, mode, tracks, ext: outExt, out }), { duration: end - start, range: span });
        parts.push(out);
        done += end - start;
      }
      if (!merge) return await finish(parts);
      // Join the parts without re-encoding (they share codecs and settings).
      job.status('Joining segments');
      const list = path.join(tmp, 'list.txt');
      fs.writeFileSync(list, trimmer.concatList(parts));
      const out = uniquePath(dir, `${name}_trim${tmpTag}`, outExt);
      // The tags (title, artist …) come from the original file.
      await job.exec(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', o.input, '-map', '0', '-map_metadata', '1', '-map_chapters', '-1', '-c', 'copy',
        ...(['mp4', 'mov', 'm4v', 'm4a'].includes(outExt) ? ['-movflags', '+faststart'] : []), out], { duration: total, range: [cutEnd * 0.9, cutEnd] });
      return await finish([out]);
    } finally {
      if (tmp) fs.rm(tmp, { recursive: true, force: true }, () => {});
    }
  },

  // Compressor: one file of any kind (video, audio, image, GIF, PDF) with that kind's settings.
  // o: { input, kind?, settings?, keepIfBigger? }. Old callers (the right-click menu): { input, quality, targetMB }.
  // Audio Tools · Mastering: the chain (mastering.js) over the whole file in a worker thread, then
  // encoded next to it as "<name> (master).<ext>" with the source's tags and cover.
  // o: { input, settings, format: 'auto' | 'wav' | 'flac' | 'mp3' }
  async master(job, o) { return masterFile(job, o); },
  async compress(job, o) {
    if (!isFile(o.input)) throw new Error('Input file not found.');
    const kind = compressor.kindOf(o.input);
    if (!kind) throw new Error("Nabbit can't compress this kind of file.");
    let s = { ...compressor.DEFAULTS[kind], ...(o.settings || {}) };
    if (!o.settings && kind === 'video') {
      // Right-click menu: Compress ▸ High quality / Balanced / Smallest file / Fit N MB.
      s = o.targetMB ? { ...s, mode: 'size', targetMB: Number(o.targetMB) }
        : { ...s, mode: 'quality', codec: 'h264', q: { high: 80, medium: 62, low: 40 }[o.quality] ?? 62 };
      s.hw = { cuda: 'nvenc', amf: 'amf' }[readSettings().hwAccel] || 'cpu';
    }
    // Right-click menu on a song or a picture: High quality / Balanced / Smallest file.
    if (!o.settings && kind === 'audio') s = { ...s, kbps: { high: 192, medium: 128, low: 96 }[o.quality] ?? 128 };
    if (!o.settings && kind === 'image') s = { ...s, q: { high: 85, medium: 75, low: 55 }[o.quality] ?? 75 };
    const { name } = path.parse(o.input);
    const ext = compressor.outExt(o.input, kind, s);
    const dir = resultDir(o.input, ext, 'compress');
    const out = uniquePath(dir, `${name}_small`, ext);
    const before = fs.statSync(o.input).size;
    if (kind === 'pdf') {
      const gs = ghostscript();
      if (!gs) throw new Error('Ghostscript is needed for PDFs. Run "npm run setup".');
      job.status(`Compressing PDF (${s.preset})`);
      await job.exec(gs, compressor.pdfArgs(o.input, out, s));
    } else {
      const info = await probeMedia(o.input).catch(() => ({ duration: 0, tracks: [] }));
      const audio = info.tracks.find((t) => t.type === 'audio');
      if (kind === 'video') {
        const ffmpeg = converterFfmpeg();
        const names = await hasEncoderList(ffmpeg);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nabbit-cp-'));
        const sizeMode = s.mode === 'size';
        if (sizeMode && !(info.duration > 0)) throw new Error("Couldn't read how long this video is, so it can't be fitted to a size. Try Quality mode.");
        const vinfo = { duration: info.duration, hasAudio: !!audio, audioCodec: audio ? audio.codec : null, width: info.width, height: info.height, fps: info.fps, scale: 1 };
        const limit = sizeMode ? s.targetMB * 1e6 : Infinity; // MB = 1,000,000 bytes: under the limit however it's counted
        const tries = sizeMode ? 3 : 1;
        const runPlan = async (settings, t) => {
          if (sizeMode && t === 0 && vinfo.forceHeight === undefined) {
            const guess = compressor.videoPlan(o.input, out, settings, vinfo, (e) => names.has(e), path.join(tmp, 'pass'));
            const picked = await pickHeightTrial(job, ffmpeg, o.input, guess, vinfo, settings.codec, tmp).catch((e) => {
              if (job.cancelled) throw e;
              job.log(`Resolution trial skipped: ${e.message}`);
            });
            if (picked !== undefined) vinfo.forceHeight = picked;
          }
          // Two-pass stats: named relative to the temp folder (ffmpeg runs in it), as x264 / x265 open that file
          // themselves and can't with some paths (letters outside English in a Windows user name, the drive's ':').
          const plan = compressor.videoPlan(o.input, out, settings, vinfo, (e) => names.has(e), 'pass', isWin ? 'NUL' : '/dev/null');
          job.status(`Compressing video · ${plan.encoder}${plan.kbps ? ` · ${plan.kbps} kbps` : ''}${plan.height ? ` · ${plan.height}p` : ''}${plan.fps ? ` · ${plan.fps} fps` : ''}${plan.denoise ? ' · denoise' : ''}${plan.runs.length > 1 ? ' · 2 passes' : ''}${t ? ` · try ${t + 1}` : ''}`);
          for (let i = 0; i < plan.runs.length; i++) {
            const span = [(i / plan.runs.length) * 100, ((i + 1) / plan.runs.length) * 100];
            await job.exec(ffmpeg, plan.runs[i], { duration: info.duration, range: span, cwd: tmp });
          }
        };
        let use = s;
        try {
          for (let t = 0; t < tries; t++) {
            try {
              await runPlan(use, t);
            } catch (e) {
              // NVIDIA / AMD encoders are listed even without the card: fall back to the CPU once.
              if (use.hw === 'cpu' || job.cancelled) throw e;
              job.log(`Hardware encoder failed (${e.message}); using the CPU instead.`);
              use = { ...use, hw: 'cpu' };
              await runPlan(use, t);
            }
            const got = fs.statSync(out).size;
            if (got <= limit) break;
            // Strict size: too big, so try again with the bitrate cut by how much it overshot (and a margin).
            job.log(`Came out at ${(got / 1e6).toFixed(2)} MB, over ${s.targetMB} MB; trying again smaller.`);
            vinfo.scale *= (limit * 0.94) / got;
            if (t === tries - 1) {
              fs.rmSync(out, { force: true });
              throw new Error(`Couldn't get it under ${s.targetMB} MB (came out at ${(got / 1e6).toFixed(1)} MB). Try a lower resolution, muting the audio, or trimming it.`);
            }
          }
        } finally {
          fs.rm(tmp, { recursive: true, force: true }, () => {});
        }
      } else {
        const args = kind === 'image' ? compressor.imageArgs(o.input, out, s)
          : kind === 'audio' ? compressor.audioArgs(o.input, out, s, { hasCover: info.tracks.some((t) => t.cover) })
          : compressor.gifArgs(o.input, out, s);
        job.status(`Compressing ${kind === 'gif' && s.toMp4 ? 'GIF → MP4' : kind}`);
        await job.exec(FFMPEG, args, { duration: info.duration || 0 });
      }
    }
    const after = fs.existsSync(out) ? fs.statSync(out).size : 0;
    if (!after) throw new Error('Compressing made no file.');
    // Bigger than before (already well compressed): keep the original instead.
    if (o.keepIfBigger !== false && after >= before) {
      fs.rmSync(out, { force: true });
      job.status('Already small: kept the original');
      job.log(`The result (${after} bytes) wasn't smaller than the original (${before} bytes), so it was deleted.`);
      return [o.input];
    }
    job.log(`${before} → ${after} bytes (−${Math.round((1 - after / before) * 100)}%)`);
    return [out];
  },
};

const DL_QUEUED = new Set(['download', 'playlist', 'album', 'slsk', 'slsk-auto']);
let dlChain = Promise.resolve();
const dlWaiting = []; // jobs waiting for their turn, in order
function dlWaitingPaint() {
  dlWaiting.forEach((j, i) => {
    j.status(i ? `Waiting: ${i} ahead of it in line` : 'Waiting: next in line');
    const info = jobInfo.get(j.id);
    if (info) info.status = 'Waiting';
  });
}
// Starts a job. fromBrowser: started from the browser extension's menu, so the main window is told
// about it (it didn't start it) and the jobs popup opens.
// onDone(ok, outputs): when it's over (YouTube follows: tried again if it failed).
function startJob(type, opts, title, { fromBrowser = false, onDone = null } = {}) {
  const tool = tools[type];
  if (!tool) throw new Error(`Unknown tool: ${type}`);
  const job = new Job(nextId++);
  jobs.set(job.id, job);
  // (a video download: shown on the Video section's home page while it runs)
  const video = (type === 'download' && opts && !opts.music) || (type === 'quick' && opts && opts.mode !== 'music');
  jobInfo.set(job.id, { id: job.id, type, title: String(title || 'Job').slice(0, 200), status: 'Starting', percent: 0, done: false, video });
  if (jobInfo.size > 200) { const old = [...jobInfo.values()].find((j) => j.done); jobInfo.delete(old ? old.id : jobInfo.keys().next().value); }
  updateTray();
  // Conversions: in the conversion window (File Converter's), from the Converter and from File Explorer.
  const conv = CONV_TYPES.has(type) && readSettings().convertWindow !== false;
  if (conv) {
    const j = jobInfo.get(job.id);
    Object.assign(j, { input: opts && typeof opts.input === 'string' ? opts.input : '', to: String((opts && (opts.preset || (opts.to && String(opts.to).toUpperCase()))) || '') });
    showConvWin();
    if (convWin && !convWin.isDestroyed()) convWin.webContents.send('conv-added', convView(j));
  }
  if (fromBrowser) {
    send('job-added', { id: job.id, title: jobInfo.get(job.id).title });
    if (!conv) showJobsPopup();
  }
  // Downloads (songs, albums, playlists, Soulseek) wait their turn: one at a time, in the order you
  // started them (Settings → Music downloader → One download at a time; on unless you turn it off), so
  // you can line up a pile and leave it.
  let run;
  if (DL_QUEUED.has(type) && readSettings().downloadOneAtATime !== false) {
    dlWaiting.push(job);
    dlWaitingPaint();
    // (Cancelled while it waits: out of the line at once.)
    const gaveUp = new Promise((_, reject) => { job.onCancelWait = () => { const i = dlWaiting.indexOf(job); if (i >= 0) { dlWaiting.splice(i, 1); dlWaitingPaint(); } reject(new Error('Cancelled')); }; });
    const turn = dlChain = dlChain.catch(() => {}).then(() => {
      job.onCancelWait = null;
      const i = dlWaiting.indexOf(job);
      if (i >= 0) dlWaiting.splice(i, 1);
      dlWaitingPaint();
      if (job.cancelled) throw new Error('Cancelled before it started');
      job.status('Starting');
      return tool(job, opts || {});
    });
    run = Promise.race([turn, gaveUp]);
  } else run = tool(job, opts || {});
  run
    .then(async (outputs) => {
      try { outputs = await musicArrange(job, type, opts, outputs); } catch (e) { job.log(`Couldn't file the songs into Artist\\Album folders: ${e.message}`); }
      recentAdd(outputs, { title: jobInfo.get(job.id) && jobInfo.get(job.id).title, type, url: opts && typeof opts.url === 'string' ? opts.url : null });
      // New music in a library folder: into Local Files now (not only when the folder watch sees it).
      try { if (lib && (outputs || []).some((f) => typeof f === 'string' && libCovers(lib.folders, f))) libWatchSoon(); } catch { /* later */ }
      send('job-done', { id: job.id, ok: true, output: outputs[0], outputs });
      xpEvent({ kind: 'tool', type, files: (outputs || []).length });
      if (onDone) { try { onDone(true, outputs); } catch { /* theirs */ } }
    })
    .catch((err) => {
      send('job-done', { id: job.id, ok: false, error: err.message === 'Cancelled' ? err.message : dagnabbit(err.message) });
      if (onDone) { try { onDone(false, []); } catch { /* theirs */ } }
    })
    .finally(() => { jobs.delete(job.id); if (!jobs.size) pathsTaken.clear(); updateTray(); dcUpdate(); });
  dcUpdate();
  return job.id;
}
ipcMain.handle('run-job', async (_e, type, opts, title) => ({ id: startJob(type, opts, title) }));

// ---------- Player mode: the music library ----------
// The folders you pick (default: Music and the download folder) are scanned for audio files; each
// file's tags are read with ffprobe once and kept in library.json with its size and date, so later
// scans only read new or changed files. Ratings and loved songs are Nabbit's own (not written to files).
const libFile = () => path.join(app.getPath('userData'), 'library.json');
let lib = null;
function libLoad() {
  if (lib) return lib;
  try { lib = JSON.parse(fs.readFileSync(libFile(), 'utf8')); } catch { lib = null; }
  if (!lib || typeof lib !== 'object') lib = {};
  if (!Array.isArray(lib.folders)) {
    // Nabbit's music folder (Music\\Nabbit\\Music): what you download and make. Windows' whole Music
    // folder only if you add it (Local Files → Add folder).
    const m = musicDownloadDir();
    lib.folders = [m];
    lib.autoMusic = m;
    lib.foldersV = 2;
  }
  // Before: Windows' Music folder was added by default. Swapped for Nabbit's music folder once (a Music
  // folder you added yourself, or any other folder, stays).
  if (lib.foldersV !== 2) {
    lib.foldersV = 2;
    const music = path.resolve(app.getPath('music')).toLowerCase();
    const i = lib.folders.findIndex((d) => typeof d === 'string' && path.resolve(d).toLowerCase() === music);
    if (i >= 0 && lib.autoMusic && libCovers([lib.folders[i]], lib.autoMusic)) {
      const m = musicDownloadDir();
      lib.folders.splice(i, 1);
      lib.off = (lib.off || []).filter((d) => path.resolve(d).toLowerCase() !== music);
      if (!libCovers(lib.folders, m)) lib.folders.push(m);
      lib.autoMusic = m;
      setTimeout(() => { libSave(); libScan(); }, 0);
    }
  }
  // The old "Save downloads to" folder (now replaced by Where results go) stays in your library.
  const old = readSettings().downloadDir;
  if (typeof old === 'string' && old) {
    if (isDir(old) && !libCovers(lib.folders, old)) lib.folders.push(old);
    writeSettings({ downloadDir: '' });
  }
  if (!lib.tracks || typeof lib.tracks !== 'object') lib.tracks = {};
  // v2: tracks record whether they have a video; read every file's tags again once.
  if (lib.v !== 2) { lib.tracks = {}; lib.v = 2; }
  if (!lib.user || typeof lib.user !== 'object') lib.user = {};
  return lib;
}
let libSaveTimer = null;
let libWriting = Promise.resolve();
function libSave() {
  clearTimeout(libSaveTimer);
  // (Written off the main thread's way: a big library took a moment to write, and the app paused with it.)
  // (Written beside it, then moved over it: a crash or power cut mid-write left a half-written file
  // before, and with it an empty library: your ratings, loved songs and folders gone.)
  libSaveTimer = setTimeout(() => {
    let j;
    try { j = JSON.stringify(lib); } catch { return; }
    const tmp = `${libFile()}.tmp`;
    // (one write at a time: a slow disk could still be writing the last one)
    libWriting = libWriting.then(() => fs.promises.writeFile(tmp, j)).then(() => moveFile(tmp, libFile())).catch(() => { /* read-only profile */ });
  }, 500);
}
// Folders you switched off (Local Files → Folders): their songs stay scanned but aren't shown in the
// library (or used for Discovery). A song belongs to the innermost library folder it's in, so a folder
// inside a switched-off one can still be on.
const libNorm = (d) => path.resolve(d).toLowerCase().replace(/[\\/]+$/, '');
function libOwner(L, p) {
  const f = libNorm(p);
  let best = null, len = -1;
  for (const d of L.folders) { const n = libNorm(d); if ((f === n || f.startsWith(n + path.sep.toLowerCase()) || f.startsWith(n + '/')) && n.length > len) { best = d; len = n.length; } }
  return best;
}
function libHiddenTest(L) {
  const off = new Set((L.off || []).filter((d) => L.folders.includes(d)));
  if (!off.size) return () => false;
  return (p) => off.has(libOwner(L, p));
}
const libView = () => {
  const L = libLoad();
  const hidden = libHiddenTest(L);
  const counts = new Map(L.folders.map((d) => [d, 0]));
  const tracks = [];
  const ix = lfPlays(); // your plays, from your Last.fm history (Player → Last.fm stats)
  for (const t of Object.values(L.tracks)) {
    const o = libOwner(L, t.path);
    if (o) counts.set(o, counts.get(o) + 1);
    if (hidden(t.path)) continue;
    const pl = ix ? ix.get(lfsync.songKey(t.artist || t.albumArtist, t.title)) : null;
    tracks.push({ ...t, ...(L.user[t.path] || {}), ...(pl ? { lfPlays: pl.n, lfLast: pl.last } : {}) });
  }
  // dlDir: Nabbit's own download folder (Music\Nabbit): its artist folders are artists too (not "Nabbit").
  let dlDir = '';
  try { dlDir = musicDownloadDir(); } catch { dlDir = ''; }
  return { folders: L.folders, off: (L.off || []).filter((d) => L.folders.includes(d)), counts: Object.fromEntries(counts), tracks, scanning: libScanning, dlDir };
};
function probeJson(file) {
  return new Promise((resolve) => {
    bgExecFile(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { windowsHide: true, maxBuffer: 8 << 20, timeout: 20000 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(out)); } catch { resolve(null); }
    });
  });
}
// Every audio file under a folder (skips hidden and system folders). Folder links and junctions are
// followed (OneDrive, a second drive linked in), each real folder once.
async function walkAudio(dir, out, depth = 0, seen = new Set()) {
  if (depth > 24 || out.length > 100000) return;
  let real = dir;
  try { real = await fs.promises.realpath(dir); } catch { /* as it is */ }
  const key = real.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  let ents;
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    const p = path.join(dir, e.name);
    let isDir = e.isDirectory(), isFile = e.isFile();
    if (e.isSymbolicLink() || (!isDir && !isFile)) { try { const st = await fs.promises.stat(p); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } }
    if (isDir) await walkAudio(p, out, depth + 1, seen);
    else if (isFile && libCore.isAudio(e.name) && !e.name.includes('.nabbit-')) out.push(p);
  }
}
// A file's tags. If ffprobe can't open it by its name (some characters in a name can be read as part of
// a pattern or an address), again as file:<path>; if that fails too it still goes in the library, by its
// file name, and is read again on the next scan.
async function probeTrack(f, st) {
  let j = await probeJson(f);
  if (!j) j = await probeJson(`file:${f}`);
  if (j) return libCore.trackFromProbe(f, j, st);
  const t = libCore.trackFromProbe(f, { streams: [{ codec_type: 'audio' }], format: {} }, st);
  // Not read: tried again when the file changes or on Rescan, not on every scan (each scan used to read
  // it again, showing "Reading tags" every time).
  if (t) t.unread = true;
  return t;
}
let libScanning = false, libScanAgain = false, libRetry = false;
async function libScan(retryUnread = false) {
  if (retryUnread) libRetry = true;
  if (libScanning) { libScanAgain = true; return; }
  libScanning = true;
  const retry = libRetry;
  libRetry = false;
  const L = libLoad();
  let changed = false;
  try {
    const files = [];
    for (const d of L.folders) await walkAudio(d, files);
    const seen = new Set(files);
    for (const p of Object.keys(L.tracks)) if (!seen.has(p)) { delete L.tracks[p]; changed = true; }
    // Each file looked at without holding up the app (a big library: thousands of looks), 64 at a time.
    const todo = [];
    for (let i = 0; i < files.length; i += 64) {
      const part = files.slice(i, i + 64);
      const sts = await Promise.all(part.map((f) => fs.promises.stat(f).catch(() => null)));
      part.forEach((f, k) => {
        const st = sts[k];
        if (!st) return;
        const old = L.tracks[f];
        // (also songs read before Nabbit noted whether they're explicit: read again once, in the background)
        if (!old || old.size !== st.size || Math.round(old.mtime) !== Math.round(st.mtimeMs) || old.mtime === -1 || (retry && old.unread) || (!old.unread && !('explicit' in old))) todo.push({ f, st });
      });
    }
    let done = 0, shownAt = Date.now();
    if (todo.length) send('lib-progress', { done, total: todo.length });
    const worker = async () => {
      while (todo.length) {
        const { f, st } = todo.shift();
        const t = await probeTrack(f, st);
        if (t) L.tracks[f] = t; else delete L.tracks[f];
        changed = true;
        done++;
        if (done % 25 === 0) send('lib-progress', { done, total: done + todo.length });
        // The list is sent again (all of it) at most every 20 s while reading: it was every 25 songs,
        // and each time the app stopped for a moment to take it in.
        if (Date.now() - shownAt > 20000) { shownAt = Date.now(); send('lib-changed'); }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (changed) libSave();
    if (done) send('lib-progress', { done, total: done });
  } finally {
    libScanning = false;
    if (changed) send('lib-changed'); // (nothing new: the list isn't sent again)
    if (libScanAgain) { libScanAgain = false; libScan(); }
  }
}
// Kept in step with your folders: a change in one (an album copied in, a download finished, a file
// renamed or deleted) scans again a couple of seconds after things go quiet.
const libWatchers = new Map(); // folder → FSWatcher
let libWatchTimer = null;
function libWatchSoon() { clearTimeout(libWatchTimer); libWatchTimer = setTimeout(() => libScan(), 2500); }
function libWatch() {
  const L = libLoad();
  for (const [d, w] of libWatchers) if (!L.folders.includes(d)) { try { w.close(); } catch { /* gone */ } libWatchers.delete(d); }
  for (const d of L.folders) {
    if (libWatchers.has(d) || !isDir(d)) continue;
    try {
      const w = fs.watch(d, { recursive: true, persistent: false }, (ev, name) => {
        const n = String(name || '');
        if (n.includes('.nabbit-') || /(^|[\\/])\./.test(n)) return; // our own part files, hidden files
        const ext = path.extname(n).slice(1).toLowerCase();
        // (Not for covers, lyrics and other side files written next to songs: no song changed.)
        if (/^(jpe?g|png|webp|gif|bmp|lrc|txt|nfo|log|cue|m3u8?|json|tmp|part|ini|db)$/.test(ext)) return;
        if (!n || !ext || libCore.isAudio(n) || ev === 'rename') libWatchSoon();
      });
      w.on('error', () => { try { w.close(); } catch { /* gone */ } libWatchers.delete(d); });
      libWatchers.set(d, w);
    } catch { /* a drive that can't be watched: scanned at start and on Rescan */ }
  }
}
ipcMain.handle('lib-get', () => {
  const first = !lib;
  const v = libView();
  if (first) { setTimeout(libScan, 300); setTimeout(libWatch, 1500); } // look for new files each time Nabbit starts
  return v;
});
// Is dir one of the library folders, or inside one?
function libCovers(list, dir) {
  const norm = (d) => path.resolve(d).toLowerCase().replace(/[\\/]+$/, '');
  const d = norm(dir);
  return list.some((f) => { const x = norm(f); return d === x || d.startsWith(x + path.sep.toLowerCase()) || d.startsWith(x + '/'); });
}
// Your music download folder is in Local Files by default, so downloads build your library. Added
// once per folder (when it changes): remove it in Local Files and it stays removed.
function libAddMusicFolder() {
  try {
    const L = libLoad();
    const dir = musicDownloadDir();
    if (L.autoMusic === dir) return;
    L.autoMusic = dir;
    if (!libCovers(L.folders, dir)) { L.folders.push(dir); libSave(); libScan(); if (libWatchers.size) libWatch(); } else libSave();
  } catch { /* the library loads later */ }
}
// "One Nabbit folder" (Where results go): its music (<your folder>\Nabbit\Music: downloads, converted,
// stems, masters…) is a Local Files folder while that's where results go, kept in step: choose another
// folder and it moves with it; go back to the Nabbit folders or next to the original and it goes.
// Removed by you in Local Files: it stays removed (until you pick another folder).
function libSyncNabbitFolder() {
  try {
    const L = libLoad();
    const want = saveLayout() === 'folder' && saveRoot() ? path.join(saveRoot(), 'Nabbit', 'Music') : '';
    let changed = false;
    if (L.autoOne && L.autoOne !== want) {
      L.folders = L.folders.filter((d) => d !== L.autoOne);
      L.off = (L.off || []).filter((d) => d !== L.autoOne);
      L.autoOne = '';
      changed = true;
    }
    // (Already in one of your folders, say the folder you chose itself: nothing to add.)
    if (want && L.autoOneRemoved !== want && !libCovers(L.folders, want)) {
      try { fs.mkdirSync(want, { recursive: true }); } catch { /* made when something's saved there */ }
      // Its Downloads folder, added on its own before: now part of this one.
      L.folders = L.folders.filter((d) => !(d === L.autoMusic && d !== want && libCovers([want], d)));
      L.folders.push(want);
      L.autoOne = want;
      changed = true;
    }
    if (changed) { libSave(); libScan(); if (libWatchers.size) libWatch(); send('lib-changed'); }
  } catch { /* the library loads later */ }
}
app.whenReady().then(() => setTimeout(libSyncNabbitFolder, 3000));
ipcMain.handle('lib-scan', () => { libScan(true); return true; }); // (Rescan: files that couldn't be read are tried again)
ipcMain.handle('lib-add-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Add a music folder', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const L = libLoad();
  if (!L.folders.includes(r.filePaths[0])) L.folders.push(r.filePaths[0]);
  libSave(); libScan(); libWatch();
  return L.folders;
});
// Switch a library folder on or off (its songs shown or hidden). → the library as lib-get gives it.
ipcMain.handle('lib-folder-on', (_e, dir, on) => {
  const L = libLoad();
  if (!L.folders.includes(dir)) return libView();
  const off = new Set(L.off || []);
  if (on) off.delete(dir); else off.add(dir);
  L.off = [...off].filter((d) => L.folders.includes(d));
  libSave();
  send('lib-changed');
  return libView();
});
ipcMain.handle('lib-remove-folder', (_e, dir) => {
  const L = libLoad();
  L.folders = L.folders.filter((d) => d !== dir);
  if (dir === L.autoOne) { L.autoOneRemoved = dir; L.autoOne = ''; } // you took it out: it stays out
  libSave(); libScan(); libWatch();
  return L.folders;
});
// Files you play from the Toolbox (Recent, the stem splitter, the compressor, ...) that aren't in the
// library: for this session the player treats them like library songs (covers, waveform, effects).
const extraTracks = new Map(); // path → track
const libKnown = (p) => typeof p === 'string' && (!!libLoad().tracks[p] || extraTracks.has(p));
const libTrack = (p) => libLoad().tracks[p] || extraTracks.get(p);
// → the tracks for these files (library entries, or read now), in order; files that can't be read are left out.
ipcMain.handle('play-files-info', async (_e, paths) => {
  const out = [];
  for (const raw of (Array.isArray(paths) ? paths : []).slice(0, 500)) {
    const f = typeof raw === 'string' ? path.resolve(raw) : '';
    if (!f || !isFile(f)) continue;
    let t = libLoad().tracks[f] || extraTracks.get(f);
    if (!t) {
      try { t = libCore.trackFromProbe(f, await probeJson(f), fs.statSync(f)); } catch { t = null; }
      if (t) extraTracks.set(f, t);
    }
    if (t) out.push(t);
  }
  return out;
});
ipcMain.handle('lib-rate', (_e, p, o = {}) => {
  if (!libKnown(p)) return false;
  const L = libLoad();
  const u = { ...(L.user[p] || {}) };
  if (o.rating != null) u.rating = Math.max(0, Math.min(5, Math.round(Number(o.rating) || 0)));
  if (o.loved != null) u.loved = !!o.loved;
  L.user[p] = u;
  libSave();
  return u;
});
// A song's lyrics, looked for in order: the file's tags; a .lrc file beside it (same name, or the
// title); LRCLIB (online, matched on artist, title, album and length; results cached so each song is
// looked up once; a miss is retried after a week). → { text, source: 'tags' | 'lrc' | 'lrclib' } | null
const lyricsMem = new Map();
ipcMain.handle('lib-lyrics', async (_e, p, { online = true } = {}) => {
  if (!libKnown(p)) return null;
  const t = libTrack(p);
  const j = await probeJson(p);
  if (j) {
    const all = { ...((j.streams || []).find((x) => x.codec_type === 'audio') || {}).tags, ...(j.format || {}).tags };
    for (const [k, v] of Object.entries(all)) if (/^(lyrics(-\w+)?|unsyncedlyrics|uslt|©lyr)$/i.test(k) && String(v).trim()) return { text: String(v), source: 'tags' };
  }
  const dir = path.dirname(p), stem = path.parse(p).name;
  const clean = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /\.lrc$/i.test(n)); } catch { /* none */ }
  const lrc = names.find((n) => path.parse(n).name === stem)
    || names.find((n) => clean(path.parse(n).name) === clean(stem))
    || (t.title ? names.find((n) => clean(path.parse(n).name).endsWith(clean(t.title))) : null);
  if (lrc) {
    try {
      const buf = fs.readFileSync(path.join(dir, lrc));
      const text = (buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8')).replace(/^﻿/, '');
      if (text.trim()) return { text, source: 'lrc' };
    } catch { /* unreadable */ }
  }
  if (!online || !t.title) return null;
  const key = crypto.createHash('sha1').update(`${(t.artist || '').toLowerCase()}|${t.title.toLowerCase()}|${Math.round(t.duration || 0)}`).digest('hex').slice(0, 20);
  const cacheDir = path.join(app.getPath('userData'), 'lyrics');
  const cache = path.join(cacheDir, `${key}.json`);
  try {
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (c.text) return { text: c.text, source: 'lrclib' };
    if (Date.now() - c.at < 7 * 86400000) return null;
  } catch { /* not cached */ }
  if (lyricsMem.has(key)) return lyricsMem.get(key);
  const job = (async () => {
    try {
      const found = await music.findLyrics((url, opts) => net.fetch(url, { ...opts, signal: AbortSignal.timeout(10000) }),
        { artist: t.artist || t.albumArtist, title: t.title, album: t.album, duration: t.duration }, LRCLIB_UA);
      const text = found && !found.instrumental ? found.synced || found.plain : null;
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(cache, JSON.stringify({ text, instrumental: !!(found && found.instrumental), at: Date.now() }));
      return text ? { text, source: 'lrclib' } : found && found.instrumental ? { text: '', source: 'lrclib', instrumental: true } : null;
    } catch { return null; } finally { setTimeout(() => lyricsMem.delete(key), 1000); }
  })();
  lyricsMem.set(key, job);
  return job;
});
// A song's music video from YouTube (Player mode's Video switch when there's no local one): found by
// artist and title (library.pickMusicVideo), remembered for the song, and downloaded at up to 720p
// into the temp folder (only the one showing is kept). next: "Not this one", try the next result.
let ytvChild = null, ytvFor = null;
// The official music video on YouTube for a song (library.pickMusicVideo), or null.
// In order:
//   1. YouTube Music's own link: the song (its URL when it came from YouTube Music, else found there by
//      artist and title, in its language) and the official music video it's paired with. Exact and fast.
//   2. A YouTube search, "<artist> <title> official music video", picked by library.pickMusicVideo (by
//      name in either writing: YouTube Music's title for the song counts too).
//   3. The same with "MV" (how many Japanese and Korean videos are named), then the YouTube Music title.
async function searchMusicVideo({ title, artist, duration, url }, skip = []) {
  title = music.searchTitle(title); // the song's name only (no "(feat. …)", "[prod. …]")
  const titles = [];
  const ok = (v) => v && v.id && !skip.includes(v.id);
  try {
    let vid = ytVideoId(url);
    if (!vid) {
      const row = await findOnYtm({ kind: 'track', title, artist: artist || null, duration: Number(duration) || null }).catch(() => null);
      vid = row ? ytVideoId(row.url) : null;
      if (row && row.title) titles.push(music.searchTitle(row.title));
    }
    if (vid) {
      const mv = ytcomments.officialVideoFor(await ytJson(ytmusic.nextRequest(vid)), vid);
      if (ok(mv)) return { ...mv, synced: !!(duration && mv.duration && Math.abs(mv.duration - duration) <= 10), via: 'ytm' };
    }
  } catch { /* YouTube Music didn't answer: search YouTube */ }
  const want = { title, artist, duration, titles };
  const queries = [`${artist} ${title} official music video`, `${artist} ${title} MV`];
  if (titles[0] && titles[0].toLowerCase() !== title.toLowerCase()) queries.push(`${artist} ${titles[0]} MV`);
  let answered = false, err = null;
  for (const q of queries) {
    const json = await ytDlpJson(`ytsearch8:${q.trim()}`, ['--flat-playlist'], 60000, { shared: false, bg: true }).catch((e) => { err = e; return null; });
    if (json) answered = true;
    const found = json && libCore.pickMusicVideo(json.entries || [], want, skip);
    if (found) return { ...found.pick, synced: found.synced };
  }
  if (!answered && err) throw err; // YouTube didn't answer at all: not remembered as "no video"
  return null;
}
const YT_PICK_V = 3; // raise when pickMusicVideo changes, so remembered picks are looked up again
// The song's music video on YouTube: remembered, else looked up. next: skip the one remembered.
const ytFinding = new Map();
async function findYtFor(p, next = false) {
  const L = libLoad();
  const t = L.tracks[p];
  const u = (L.user[p] = { ...(L.user[p] || {}) });
  if (next && u.yt) { u.ytSkip = [...new Set([...(u.ytSkip || []), u.yt.id])].slice(-20); delete u.yt; }
  if (u.yt && u.ytV !== YT_PICK_V) delete u.yt; // picked before the way of picking changed: looked up again
  if (!u.yt) {
    if (!next && ytFinding.has(p)) return ytFinding.get(p);
    const job = (async () => {
      const artist = libCore.splitArtists(t.artist || t.albumArtist)[0] || '';
      const yt = await searchMusicVideo({ title: t.title, artist, duration: t.duration }, u.ytSkip || []);
      if (!yt) { libSave(); throw new Error(next ? 'No other music video found.' : 'No music video found on YouTube.'); }
      u.yt = yt; u.ytV = YT_PICK_V;
      libSave();
      return u;
    })();
    ytFinding.set(p, job);
    try { return await job; } finally { ytFinding.delete(p); }
  }
  libSave();
  return u;
}
const ytTempDir = () => path.join(app.getPath('temp'), 'nabbit-mv');
const ytHave = (id) => { try { const f = fs.readdirSync(ytTempDir()).find((n) => n.startsWith(`${id}.`) && !/\.(part|ytdl|temp)/.test(n)); return f ? path.join(ytTempDir(), f) : null; } catch { return null; } };
// Why a music video didn't come (userData\video-log.txt, the newest 256 KB): the song, the error and
// yt-dlp's last lines, so a failure on someone else's PC can be read.
const videoLogFile = () => path.join(app.getPath('userData'), 'video-log.txt');
function videoLog(text) {
  try {
    const f = videoLogFile();
    if (isFile(f) && fs.statSync(f).size > 256e3) { const keep = fs.readFileSync(f, 'utf8').slice(-128e3); fs.writeFileSync(f, keep.slice(keep.indexOf('\n') + 1)); }
    const deno = bundled('bin', 'deno.exe');
    fs.appendFileSync(f, `[${new Date().toISOString()}] yt-dlp ${ytDlpPath()} · deno ${deno || 'not bundled'}\n${text}\n\n`);
  } catch { /* not kept */ }
}
ipcMain.handle('video-log', () => { const f = videoLogFile(); if (!isFile(f)) fs.writeFileSync(f, ''); shell.openPath(f); });
// Video turned off while one downloads: the download stops (no data spent on it).
ipcMain.handle('lib-yt-stop', () => { if (ytvChild) { try { ytvChild.kill(); } catch { /* gone */ } } return true; });
ipcMain.handle('lib-yt-video', async (_e, p, o = {}) => {
  if (ytBotHeld()) throw new Error('YouTube is checking this connection isn’t a bot: music videos wait a few minutes.');
  try { return await libYtVideo(p, o); } catch (e) {
    if (YT_BOT_RE.test(e.message)) ytBotUntil = Date.now() + 15 * 60e3;
    const t = (libLoad().tracks || {})[p] || {};
    videoLog(`${t.artist || '?'} - ${t.title || path.basename(p)}\n${e.message}${e.tail ? `\n${e.tail}` : ''}`);
    throw e;
  }
});
// ---------- A music video lined up with your file (av-align.js) ----------
// Your file's sound and the video's compared once (in a worker), the map kept in userData/av-align (by
// the file, its size and date, and the video): which part of the video goes with which part of the song.
const AV_VER = 1;
let avAlignSrc = null, avChain = Promise.resolve();
const avJobs = new Map();
function avDecode(file) {
  return new Promise((resolve, reject) => {
    const child = bgSpawn(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-t', '1200', '-map', '0:a:0', '-ac', '1', '-ar', '11025', '-f', 'f32le', '-'], { windowsHide: true });
    const parts = [];
    let size = 0;
    child.stdout.on('data', (d) => { parts.push(d); size += d.length; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !size) { reject(new Error("Couldn't read the sound.")); return; }
      const raw = Buffer.concat(parts, size), x = new Float32Array(raw.length >> 2);
      Buffer.from(x.buffer).set(raw.subarray(0, x.length * 4));
      resolve(x);
    });
  });
}
function avAlign(songFile, videoFile) {
  let st = null;
  try { st = fs.statSync(songFile); } catch { return Promise.reject(new Error('The song file is gone.')); }
  const key = crypto.createHash('sha1').update(`av${AV_VER}|${songFile}|${st.size}|${Math.round(st.mtimeMs)}|${path.basename(videoFile)}`).digest('hex').slice(0, 20);
  const out = path.join(app.getPath('userData'), 'av-align', `${key}.json`);
  try { return Promise.resolve(JSON.parse(fs.readFileSync(out, 'utf8'))); } catch { /* not yet */ }
  if (avJobs.has(out)) return avJobs.get(out);
  const job = (avChain = avChain.catch(() => {}).then(async () => {
    const [a, v] = await Promise.all([avDecode(songFile), avDecode(videoFile)]);
    if (a.length < 11025 * 5 || v.length < 11025 * 5) throw new Error('Too short to line up.');
    if (!avAlignSrc) avAlignSrc = fs.readFileSync(path.join(__dirname, 'av-align.js'), 'utf8');
    const { Worker } = require('worker_threads');
    const map = await new Promise((resolve, reject) => {
      const w = new Worker(`const A = (function () { const module = { exports: {} }; ${avAlignSrc}\n; return module.exports; })();
const { parentPort, workerData } = require('worker_threads');
parentPort.postMessage(A.align(new Float32Array(workerData.a), new Float32Array(workerData.v), 11025));`, { eval: true, workerData: { a: a.buffer, v: v.buffer }, transferList: [a.buffer, v.buffer] });
      w.once('message', (r) => { resolve(r); w.terminate(); });
      w.once('error', reject);
    });
    const res = { v: AV_VER, ...map };
    try { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(res)); } catch { /* not kept */ }
    return res;
  })).finally(() => avJobs.delete(out));
  avJobs.set(out, job);
  return job;
}
// A streamed song and its music video: the same, once the song is whole on this PC (it downloads as it
// plays: waited for, up to 5 minutes).
ipcMain.handle('stream-yt-align', async (_e, key, videoFile) => {
  if (typeof key !== 'string' || !isFile(videoFile) || path.dirname(path.resolve(videoFile)) !== path.resolve(ytTempDir())) throw new Error('Not a music video here.');
  let file = null;
  for (let i = 0; i < 300 && !(file = getStreamer().fileOf(key)); i++) await new Promise((ok) => setTimeout(ok, 1000));
  if (!file) throw new Error("The song didn't finish downloading.");
  return avAlign(file, videoFile);
});
ipcMain.handle('lib-yt-align', async (_e, p, videoFile) => {
  if (!libKnown(p) || !isFile(videoFile) || path.dirname(path.resolve(videoFile)) !== path.resolve(ytTempDir())) throw new Error('Not a music video here.');
  return avAlign(p, videoFile);
});
// A video YouTube won't play here (blocked in this country, age-restricted, private, removed): the next
// match is tried instead (and this one isn't picked again for the song).
const YT_GONE_RE = /not available|unavailable|private video|blocked|copyright|confirm your age|age-restricted|inappropriate|been removed|terminated|members[- ]only|join this channel/i;
const YT_GONE = { test: (m) => YT_GONE_RE.test(m) && !/format is not available/i.test(m) }; // a missing format is yt-dlp's problem, not the video's
async function libYtVideo(p, { next = false } = {}) {
  let tries = 0;
  for (;;) {
    try { return await libYtVideoOnce(p, { next: next || tries > 0 }); } catch (e) {
      if (!YT_GONE.test(e.message) || ++tries > 4) {
        if (YT_GONE.test(e.message)) throw Object.assign(new Error('No music video that plays here was found on YouTube.'), { tail: `${e.message}${e.tail ? `\n${e.tail}` : ''}` });
        throw e;
      }
      const t = (libLoad().tracks || {})[p] || {};
      videoLog(`${t.artist || '?'} - ${t.title || path.basename(p)}\nSkipped (trying the next match): ${e.message}`);
    }
  }
}
async function libYtVideoOnce(p, { next = false } = {}) {
  if (!libKnown(p)) throw new Error('Not in the library.');
  const u = await findYtFor(p, next);
  const id = u.yt.id, file = await ytVideoFile(id, p);
  videoMoves(file).then((m) => ytMovingSet(p, id, m)).catch(() => {});
  return { ...u.yt, file };
}
// A YouTube video (id) downloaded to the temp folder (720p at most, mp4), progress sent as
// lib-yt-progress { path: progKey }. Only the newest one is kept. → its file.
async function ytVideoFile(rawId, progKey) {
  const dir = ytTempDir();
  fs.mkdirSync(dir, { recursive: true });
  const id = String(rawId).replace(/[^\w-]/g, '');
  const p = progKey;
  const have = () => ytHave(id);
  // Only the video showing is kept: the others go.
  const tidy = () => { try { for (const n of fs.readdirSync(dir)) if (!n.startsWith(`${id}.`)) fs.rm(path.join(dir, n), { force: true }, () => {}); } catch { /* fine */ } };
  let file = have();
  if (!file) {
    if (ytvChild && ytvFor !== id) { try { ytvChild.kill(); } catch { /* gone */ } }
    ytvFor = id;
    await ytWithSignin((extra) => new Promise((resolve, reject) => {
      const child = bgSpawn(ytDlpPath(), ['--newline', '--no-playlist', '--ffmpeg-location', dlFfmpeg(), '-N', '4', '--http-chunk-size', '10M', ...extra,
        '-f', 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b',
        '--merge-output-format', 'mp4', '-P', dir, '-o', `${id}.%(ext)s`, '--', `https://www.youtube.com/watch?v=${id}`], { windowsHide: true });
      ytvChild = child;
      let err = '';
      const lines = [];
      const onLine = (d) => {
        for (const line of String(d).split(/\r?\n/)) {
          if (line.trim() && !/^\[download\]\s+[\d.]+%/.test(line)) { lines.push(line); if (lines.length > 40) lines.shift(); }
          const pct = ytPercent(line);
          if (pct != null) send('lib-yt-progress', { path: p, percent: pct });
          if (/ERROR/.test(line)) err = line.replace(/^ERROR:\s*/, '');
        }
      };
      child.stdout.on('data', onLine);
      child.stderr.on('data', onLine);
      child.on('error', reject);
      child.on('close', (code) => {
        if (ytvChild === child) ytvChild = null;
        if (code === 0) resolve();
        else reject(Object.assign(new Error(child.killed ? 'Stopped' : err || "Couldn't download the video."), { tail: lines.slice(-15).join('\n') }));
      });
    }));
    file = have();
    if (!file) throw new Error("Couldn't download the video.");
  }
  tidy();
  return file;
}

// The loop on the cover (Player mode, like a "canvas"): 8 seconds cut from the song's music video,
// silent, 480 × 640 from the middle, the last second faded into the first so it loops without a jump. Cut from a
// video beside the song (local) or from YouTube's, fetching just that part (a few seconds); kept in
// userData/loops (the newest 400).
const LOOP_S = 8;
const loopJobs = new Map();
function loopStart(d) {
  d = Number(d) || 0;
  if (!d) return 30;
  if (d < LOOP_S + 4) return 0;
  return Math.max(0, Math.min(d - LOOP_S - 2, Math.max(Math.min(15, d / 4), d * 0.4)));
}
function loopCut(input, ss, out) {
  const tmp = `${out}.part.mp4`;
  // Upright (3:4), from the middle: the panel shows it zoomed to fill the top of the panel.
  const scale = 'fps=30,scale=480:640:force_original_aspect_ratio=increase,crop=480:640,format=yuv420p';
  const blend = `[0:v]${scale},split[a][b];[a]trim=1:${LOOP_S + 1},setpts=PTS-STARTPTS[m];[b]trim=0:1,setpts=PTS-STARTPTS[h];[m][h]xfade=transition=fade:duration=1:offset=${LOOP_S - 1}[v]`;
  const run = (filter) => new Promise((resolve) => bgExecFile(FFMPEG, ['-v', 'error', '-y', ...(ss ? ['-ss', String(ss)] : []), '-i', input, '-t', String(LOOP_S + 1), '-an',
    '-filter_complex', filter, '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-threads', '2', '-movflags', '+faststart', '-f', 'mp4', tmp],
  { windowsHide: true, timeout: 60000 }, (err) => resolve(!err && fs.existsSync(tmp) && fs.statSync(tmp).size > 0)));
  return run(blend).then((ok) => ok || run(`[0:v]${scale},trim=0:${LOOP_S},setpts=PTS-STARTPTS[v]`)).then((ok) => {
    if (!ok) { fs.rm(tmp, { force: true }, () => {}); throw new Error("Couldn't make the loop."); }
    moveFile(tmp, out);
  });
}
const YT_HELD = 'YouTube is checking this connection isn’t a bot: loops wait a few minutes.';
function ytSection(id, from, to, dir) {
  return new Promise((resolve, reject) => {
    // YouTube's bot check: nothing fetched for a while (asking again only makes it last longer).
    if (ytBotHeld()) { reject(new Error(YT_HELD)); return; }
    // (480p at most: the loop is 480 × 640; held to the background speed limit)
    const lim = bgRate();
    const child = bgSpawn(ytDlpPath(), ['--no-playlist', '--no-part', '--ffmpeg-location', dlFfmpeg(), ...(lim ? ['--limit-rate', String(lim)] : []),
      '-f', 'bv*[height<=480][vcodec^=avc1]/bv*[height<=480]/bv*[height<=720]/b', '--download-sections', `*${from}-${to}`,
      '-P', dir, '-o', 'clip.%(ext)s', '--', `https://www.youtube.com/watch?v=${id}`], { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 90000);
    child.stderr.on('data', (d) => { const m = /ERROR:\s*(.*)/.exec(String(d)); if (m) err = m[1]; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const f = (() => { try { return fs.readdirSync(dir).find((n) => n.startsWith('clip.')); } catch { return null; } })();
      if (code === 0 && f) { resolve(path.join(dir, f)); return; }
      if (YT_BOT_RE.test(err)) { if (!ytBotHeld()) errLog(`YouTube's bot check: cover loops and music videos wait 15 minutes (${id}).`); ytBotUntil = Date.now() + 15 * 60e3; }
      reject(new Error(err || "Couldn't fetch the video."));
    });
  });
}
// A loop cut from a YouTube video: { key, make }.
function ytLoopJob(yt) {
  const id = yt.id.replace(/[^\w-]/g, '');
  const ss = Math.floor(loopStart(yt.duration));
  return {
    key: `p34|y|${id}|${ss}`,
    make: async (out) => {
      const full = ytHave(id);
      if (full) return loopCut(full, ss, out);
      const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-loop-'));
      try {
        // A couple of seconds either side: the cut starts on a keyframe near the start.
        const clip = await ytSection(id, Math.max(0, ss - 2), ss + LOOP_S + 3, tmp);
        await loopCut(clip, Math.min(2, ss), out);
      } finally { fs.rm(tmp, { recursive: true, force: true }, () => {}); }
    },
  };
}
// find: only look the music video up (and remember it), so a later loop needs just the clip.
// No music video for the song is an answer, not an error: { file: null } / { found: false } (an error
// thrown here gets printed in the console every time).
const NO_VIDEO = /^No (other )?music video found/;
ipcMain.handle('lib-yt-loop', async (_e, p, o = {}) => {
  try { return await libYtLoop(p, o || {}); } catch (e) {
    // YouTube's bot check: just no loop for now (the cover), tried again once it's over.
    if (e && (e.message === YT_HELD || YT_BOT_RE.test(e.message))) return { file: null, held: true };
    if (NO_VIDEO.test(String(e && e.message))) return (o && o.find) ? { found: false } : { file: null, none: true };
    throw e;
  }
});
async function libYtLoop(p, { local = null, find = false } = {}) {
  if (!libKnown(p)) throw new Error('Not in the library.');
  if (find) { if (local && libKnown(local)) return { found: true }; const u = await findYtFor(p); return { found: !!u.yt }; }
  const L = libLoad();
  let key, make;
  if (local && libKnown(local)) {
    const v = L.tracks[local];
    const ss = loopStart(v.duration);
    key = `p34|f|${local}|${v.size}|${v.mtime}|${ss}`;
    make = (out) => loopCut(local, ss, out);
    return await loopResult(await loopMade(key, make));
  }
  for (let tries = 0; ; tries++) {
    const yt = (await findYtFor(p, tries > 0)).yt;
    ({ key, make } = ytLoopJob(yt));
    try {
      const r = await loopResult(await loopMade(key, make));
      // The canvas moves or not: the music video's MV badge from it (until the whole video is checked).
      if (!(L.user[p] && L.user[p].yt && typeof L.user[p].yt.moving === 'boolean')) ytMovingSet(p, yt.id, !r.still);
      return r;
    } catch (e) { if (!YT_GONE.test(e.message) || tries >= 3) throw e; }
  }
}
// A song played from the Music Downloader: its music video is looked up by artist and title (the
// answer, found or not, is remembered in userData/loops/found.json), then cut the same way.
let loopFound = null;
const loopFoundFile = () => path.join(app.getPath('userData'), 'loops', 'found.json');
function loopFoundGet() {
  if (!loopFound) { try { loopFound = JSON.parse(fs.readFileSync(loopFoundFile(), 'utf8')); } catch { loopFound = {}; } }
  return loopFound;
}
// Saved a moment later, in the background (several songs looked up in a row write it once).
let loopFoundTimer = null;
function loopFoundSave() {
  clearTimeout(loopFoundTimer);
  loopFoundTimer = setTimeout(async () => {
    loopFoundTimer = null;
    try { await fs.promises.mkdir(path.dirname(loopFoundFile()), { recursive: true }); await fs.promises.writeFile(loopFoundFile(), JSON.stringify(loopFoundGet())); } catch { /* not saved */ }
  }, 1500);
}
app.on('will-quit', () => { if (loopFoundTimer && loopFound) { clearTimeout(loopFoundTimer); try { fs.mkdirSync(path.dirname(loopFoundFile()), { recursive: true }); fs.writeFileSync(loopFoundFile(), JSON.stringify(loopFound)); } catch { /* not saved */ } } });
const loopSearching = new Map();
ipcMain.handle('stream-loop', async (_e, meta) => {
  try { return await streamLoop(meta || {}); } catch (e) {
    if (e && (e.message === YT_HELD || YT_BOT_RE.test(e.message))) return { file: null, held: true };
    if (/^No (title|(other )?music video)/.test(String(e && e.message))) return (meta && meta.find) ? { found: false } : { file: null, none: true };
    throw e;
  }
});
async function streamLoop(meta = {}) {
  const title = music.searchTitle(String(meta.title || '').trim()); // the song's name only
  const artist = libCore.firstArtist(meta.artist);
  if (!title) throw new Error('No title.');
  const k = `${artist.toLowerCase()}|${title.toLowerCase()}`;
  const found = loopFoundGet();
  let yt = found[k] && found[k].yt;
  const fresh = found[k] && found[k].v === YT_PICK_V && (found[k].yt || Date.now() - found[k].at < 7 * 86400000); // a miss is tried again after a week
  if (!fresh) {
    if (!loopSearching.has(k)) {
      loopSearching.set(k, searchMusicVideo({ title, artist, duration: Number(meta.duration) || 0, url: meta.url }, (found[k] && found[k].skip) || []).finally(() => loopSearching.delete(k)));
    }
    yt = await loopSearching.get(k);
    found[k] = { yt, at: Date.now(), v: YT_PICK_V, skip: (found[k] && found[k].skip) || [] };
    loopFoundSave();
  }
  if (!yt) throw new Error('No music video found on YouTube.');
  if (meta.find) return { found: true };
  for (let tries = 0; ; tries++) {
    const { key, make } = ytLoopJob(yt);
    try { return await loopResult(await loopMade(key, make)); } catch (e) {
      if (!YT_GONE.test(e.message) || tries >= 3) throw e;
      // Not playable here: the next match, and this one remembered as skipped.
      const skip = [...new Set([...((found[k] && found[k].skip) || []), yt.id])].slice(-20);
      yt = await searchMusicVideo({ title, artist, duration: Number(meta.duration) || 0, url: meta.url }, skip);
      found[k] = { yt, at: Date.now(), skip, v: YT_PICK_V };
      loopFoundSave();
      if (!yt) throw new Error('No music video that plays here was found on YouTube.');
    }
  }
}
// A streamed song's music video (YouTube Music, SoundCloud): looked up by artist and title (remembered
// with the loops' finds), downloaded like a library song's, played muted in step with the song. next:
// skip the one found; one YouTube won't play here is skipped the same way.
async function streamYtPick(meta, next) {
  const title = music.searchTitle(String(meta.title || '').trim());
  const artist = libCore.firstArtist(meta.artist);
  if (!title) throw new Error('No title.');
  const k = `${artist.toLowerCase()}|${title.toLowerCase()}`;
  const found = loopFoundGet();
  let f = found[k] || {};
  let skip = f.skip || [];
  if (next && f.yt) { skip = [...new Set([...skip, f.yt.id])].slice(-20); f = {}; }
  let yt = f.v === YT_PICK_V ? f.yt : null;
  if (!yt) {
    yt = await searchMusicVideo({ title, artist, duration: Number(meta.duration) || 0, url: meta.url }, skip);
    found[k] = { yt, at: Date.now(), skip, v: YT_PICK_V };
    loopFoundSave();
  }
  if (!yt) throw new Error(next ? 'No other music video found.' : 'No music video found on YouTube.');
  return yt;
}
// No music video found (or the wrong one): one you picked from a YouTube search, kept for that song
// (your file: in the library; a streamed song: by artist and title), then fetched like a found one.
// o: { path } (your file) or { meta: { title, artist } } (streamed); v: { id, title, channel }.
ipcMain.handle('yt-video-pick', async (_e, o = {}, v = {}) => {
  const id = String(v.id || '');
  if (!/^[\w-]{6,20}$/.test(id)) throw new Error('Not a YouTube video.');
  const yt = { id, title: String(v.title || '').slice(0, 300), channel: String(v.channel || '').slice(0, 200), picked: true };
  if (o.path) {
    if (!libKnown(o.path)) throw new Error('Not in the library.');
    const L = libLoad();
    const u = (L.user[o.path] = { ...(L.user[o.path] || {}) });
    u.yt = yt; u.ytV = YT_PICK_V;
    if (u.ytSkip) u.ytSkip = u.ytSkip.filter((x) => x !== id);
    libSave();
    return { ...yt, file: await ytVideoFile(id, o.path) };
  }
  const meta = o.meta || {};
  const title = music.searchTitle(String(meta.title || '').trim());
  const artist = libCore.firstArtist(meta.artist);
  if (!title) throw new Error('No title.');
  const found = loopFoundGet();
  found[`${artist.toLowerCase()}|${title.toLowerCase()}`] = { yt, at: Date.now(), skip: [], v: YT_PICK_V };
  loopFoundSave();
  return { ...yt, file: await ytVideoFile(id, String(meta.key || '')) };
});
ipcMain.handle('stream-yt-video', async (_e, meta = {}) => {
  const who = `${meta.artist || '?'} - ${meta.title || '?'} (streamed)`;
  for (let tries = 0; ; tries++) {
    let yt;
    try {
      yt = await streamYtPick(meta, !!meta.next || tries > 0);
      return { ...yt, file: await ytVideoFile(yt.id, String(meta.key || '')) };
    } catch (e) {
      if (!yt || !YT_GONE.test(e.message) || tries >= 4) { videoLog(`${who}\n${e.message}${e.tail ? `\n${e.tail}` : ''}`); throw e; }
      videoLog(`${who}\nSkipped (trying the next match): ${e.message}`);
    }
  }
});
// The loops folder, down to the newest 400: off the main thread's way (async), at most once a minute.
let loopTidyAt = 0;
async function loopTidy(dir) {
  if (Date.now() - loopTidyAt < 60000) return;
  loopTidyAt = Date.now();
  try {
    const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.mp4'));
    if (names.length <= 400) return;
    const all = [];
    for (const n of names) { try { all.push({ n, t: (await fs.promises.stat(path.join(dir, n))).mtimeMs }); } catch { /* gone */ } }
    all.sort((a, b) => b.t - a.t);
    for (const x of all.slice(400)) fs.rm(path.join(dir, x.n), { force: true }, () => {});
  } catch { /* fine */ }
}
// Makes the loop (once, even when asked twice) and keeps the newest 400.
// A loop that doesn't move (its video was a still picture, often just the cover): { file, still }.
// Worked out once with ffmpeg's freezedetect and kept beside the loop (<loop>.still / .moving).
function loopStill(out) {
  if (fs.existsSync(`${out}.still`)) return Promise.resolve(true);
  if (fs.existsSync(`${out}.moving`)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let log = '';
    const child = bgSpawn(FFMPEG, ['-hide_banner', '-nostdin', '-i', out, '-vf', 'freezedetect=n=0.003:d=2', '-map', '0:v', '-f', 'null', '-'], { windowsHide: true });
    child.stderr.on('data', (d) => { log += d; if (log.length > 20000) log = log.slice(-10000); });
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 20000);
    child.on('error', () => { clearTimeout(t); resolve(false); });
    child.on('close', () => {
      clearTimeout(t);
      // Frozen for (nearly) the whole clip: a still.
      const frozen = [...log.matchAll(/freeze_duration:\s*([\d.]+)/g)].reduce((a, m) => a + Number(m[1]), 0);
      const openEnd = /freeze_start/.test(log) && !/freeze_end/.test(log.slice(log.lastIndexOf('freeze_start')));
      const start = openEnd ? Number((/freeze_start:\s*([\d.]+)(?![\s\S]*freeze_start)/.exec(log) || [])[1] || LOOP_S) : LOOP_S;
      const still = frozen + (openEnd ? Math.max(0, LOOP_S - start) : 0) >= LOOP_S - 1;
      fs.writeFile(`${out}.${still ? 'still' : 'moving'}`, '', () => {});
      resolve(still);
    });
  });
}
const loopResult = async (file) => ({ file, still: await loopStill(file).catch(() => false) });
async function loopMade(key, make) {
  const dir = path.join(app.getPath('userData'), 'loops');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}.mp4`);
  if (fs.existsSync(out)) { const now = new Date(); fs.utimes(out, now, now, () => {}); return out; }
  if (!loopJobs.has(out)) {
    loopJobs.set(out, make(out).finally(() => {
      loopJobs.delete(out);
      loopTidy(dir); // keep the newest 400
    }));
  }
  await loopJobs.get(out);
  return out;
}

// Cover art for a song: a cover image in its folder first ("cover", "front", "folder", "albumart" …,
// also in an Artwork / Covers / Scans subfolder), else the picture embedded in the file, else any
// other image in the folder. Made into a square JPEG and cached (a changed image is picked up).
const COVER_RE = /\.(jpe?g|png|webp|bmp|gif)$/i;
function folderCover(dir) {
  const rank = (n) => {
    const b = path.parse(n).name.toLowerCase();
    if (/^cover$|^\[?cover\]?$|^album ?cover$/.test(b)) return 0;
    if (/cover/.test(b) && !/back|inside|inlay|disc|cd\d?$/.test(b)) return 1;
    if (/^front$|front/.test(b)) return 2;
    if (/^folder$/.test(b)) return 3;
    if (/albumart|album art|artwork|^art$/.test(b) && !/small/.test(b)) return 4;
    if (/albumartsmall/.test(b)) return 6;
    return 9;
  };
  const look = (d) => { try { return fs.readdirSync(d).filter((n) => COVER_RE.test(n)).map((n) => ({ p: path.join(d, n), r: rank(n) })); } catch { return []; } };
  let found = look(dir);
  for (const sub of ['Artwork', 'artwork', 'Covers', 'covers', 'Cover', 'Scans', 'scans', 'Art']) {
    const d = path.join(dir, sub);
    if (fs.existsSync(d)) found = found.concat(look(d).map((x) => ({ ...x, r: x.r + 0.5 })));
  }
  found.sort((x, y) => x.r - y.r);
  return { named: found.find((x) => x.r < 6) || null, any: found[0] || null };
}
const coverJobs = new Map();
ipcMain.handle('lib-cover', async (_e, p, size = 360) => {
  if (!libKnown(p)) return null;
  const out = await coverFile(p, size);
  return out ? `data:image/jpeg;base64,${fs.readFileSync(out).toString('base64')}` : null;
});
// The cached JPEG of a library song's cover (made if needed), or null.
async function coverFile(p, size = 360) {
  // size 'full': the picture as it is (no scaling or cropping), for the full-size view.
  const full = size === 'full';
  const px = full ? 0 : Math.max(48, Math.min(600, Number(size) || 360));
  const { named, any } = folderCover(path.dirname(p));
  const embedded = libTrack(p).hasCover;
  // Where the picture comes from decides the cache name, so a new or changed cover image shows.
  const src = named ? named.p : embedded ? p : any ? any.p : null;
  if (!src) return null;
  let st;
  try { st = fs.statSync(src); } catch { return null; }
  const dir = path.join(app.getPath('userData'), 'covers');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${crypto.createHash('sha1').update(`${src}|${st.mtimeMs}|${st.size}|${px}`).digest('hex').slice(0, 20)}.jpg`);
  // Made into a file of its own, then moved into place: a cover asked for while it's being made waits
  // for it (it never finds a half-written file, which read as no cover and stayed that way).
  if (coverJobs.has(out)) await coverJobs.get(out);
  if (!fs.existsSync(out)) {
    if (!coverJobs.has(out)) {
      const tmp = `${out}.${process.pid}.${Date.now()}.part.jpg`;
      coverJobs.set(out, (async () => {
        const run = (from, args) => new Promise((resolve) => bgExecFile(FFMPEG, ['-v', 'error', '-y', '-i', from, ...args, ...(full ? [] : ['-vf', `scale=${px}:${px}:force_original_aspect_ratio=increase,crop=${px}:${px}`]), '-frames:v', '1', '-q:v', full ? '2' : '4', tmp],
          { windowsHide: true, timeout: 20000 }, (err) => {
            let ok = !err && isFile(tmp) && fs.statSync(tmp).size > 0;
            if (ok) { try { moveFile(tmp, out); } catch { ok = false; } }
            if (!ok) fs.rm(tmp, { force: true }, () => {});
            resolve(ok);
          }));
        if (src === p ? await run(p, ['-map', '0:v:0']) : await run(src, [])) return;
        // The chosen image wouldn't open: fall back to the embedded picture, then any image.
        if (src !== p && embedded && await run(p, ['-map', '0:v:0'])) return;
        if (any && any.p !== src) await run(any.p, []);
      })().finally(() => coverJobs.delete(out)));
    }
    await coverJobs.get(out);
  }
  return isFile(out) && fs.statSync(out).size > 0 ? out : null;
}

// ---------- All of a song's pictures (Player mode: the cover's ◂ ▸, and the gallery) ----------
// Every picture in the file (ID3 APIC, FLAC / Vorbis / Opus picture blocks: each with its type and
// description) and the album folder's other images (back, booklet, disc …). → [{ ref, type, desc }],
// the one shown as the cover first. ref: 'e:<stream>' (in the file) or 'f:<path>' (an image file).
const PIC_TYPES = [
  [/front/i, 'Front Cover'], [/back/i, 'Back Cover'], [/32x32|file icon(?!.*other)/i, 'Icon'], [/other file icon/i, 'Other Icon'], [/leaflet/i, 'Leaflet'],
  [/media|label side/i, 'Media'], [/lead artist|soloist/i, 'Lead Artist'], [/artist\/performer|^artist/i, 'Artist'], [/conductor/i, 'Conductor'],
  [/band\/orchestra|^band$/i, 'Band'], [/composer/i, 'Composer'], [/lyricist|text writer/i, 'Lyricist'], [/recording location/i, 'Recording Location'],
  [/during recording/i, 'During Recording'], [/during performance/i, 'During Performance'], [/screen capture|video capture/i, 'Video Capture'],
  [/fish/i, 'A Bright Coloured Fish'], [/illustration/i, 'Illustration'], [/band.*logo|artist logotype/i, 'Band Logotype'], [/publisher|studio logotype/i, 'Publisher Logotype'],
];
const PIC_ORDER = ['Front Cover', 'Back Cover', 'Leaflet', 'Media', 'Illustration', 'Lead Artist', 'Artist', 'Band', 'Band Logotype', 'Publisher Logotype'];
const picType = (s) => { for (const [re, n] of PIC_TYPES) if (re.test(String(s || ''))) return n; return 'Other'; };
// A folder image's kind from its name.
const fileType = (n) => { const b = path.parse(n).name.toLowerCase(); return /back|rear|tray/.test(b) ? 'Back Cover' : /book|leaflet|inlay|inside|insert|liner|page/.test(b) ? 'Leaflet' : /disc|cd\d*$|media|label|vinyl|side/.test(b) ? 'Media' : /front|cover|folder|albumart/.test(b) ? 'Front Cover' : /artist|band/.test(b) ? 'Artist' : /logo/.test(b) ? 'Band Logotype' : 'Other'; };
async function songPictures(p) {
  const out = [];
  const { named, any } = folderCover(path.dirname(p));
  const j = await probeJson(p).catch(() => null);
  const emb = ((j && j.streams) || []).filter((st) => st.disposition && st.disposition.attached_pic).map((st) => {
    const tg = Object.fromEntries(Object.entries(st.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { ref: `e:${st.index}`, type: picType(tg.comment || tg.picture_type || ''), desc: String(tg.title || tg.description || '').slice(0, 200) };
  });
  // What the cover shows now (coverFile's choice) first.
  if (named) out.push({ ref: `f:${named.p}`, type: fileType(named.p), desc: path.basename(named.p) });
  emb.sort((a, b) => (PIC_ORDER.indexOf(a.type) + 1 || 99) - (PIC_ORDER.indexOf(b.type) + 1 || 99));
  out.push(...emb);
  // The folder's other images (and its Artwork / Covers / Scans subfolders).
  const dir = path.dirname(p);
  const look = (d) => { try { return fs.readdirSync(d).filter((n) => COVER_RE.test(n)).map((n) => path.join(d, n)); } catch { return []; } };
  let files = look(dir);
  for (const sub of ['Artwork', 'artwork', 'Covers', 'covers', 'Cover', 'Scans', 'scans', 'Art']) { const d = path.join(dir, sub); if (fs.existsSync(d)) files = files.concat(look(d)); }
  for (const f of files.slice(0, 40)) if (!named || f !== named.p) out.push({ ref: `f:${f}`, type: fileType(f), desc: path.basename(f) });
  if (!named && !emb.length && any) { /* (any is in files already) */ }
  return out.slice(0, 40);
}
ipcMain.handle('lib-pictures', async (_e, p) => {
  if (!libKnown(p)) return [];
  try { return (await songPictures(p)).map(({ ref, type, desc }) => ({ ref, type, desc })); } catch { return []; }
});
// One of them as a JPEG: size px (fits inside, not cropped: a back cover or a booklet page isn't square),
// or 'full' (as it is). → a data: URL, or null.
ipcMain.handle('lib-picture', async (_e, p, ref, size = 600) => {
  if (!libKnown(p) || typeof ref !== 'string') return null;
  const full = size === 'full';
  const px = full ? 0 : Math.max(48, Math.min(1200, Number(size) || 600));
  let src, map = [];
  if (ref.startsWith('e:')) { const idx = Number(ref.slice(2)); if (!Number.isInteger(idx) || idx < 0) return null; src = p; map = ['-map', `0:${idx}`]; } else if (ref.startsWith('f:')) {
    src = ref.slice(2);
    // Only images in the song's folder (or its art subfolders), as songPictures lists them.
    if (!COVER_RE.test(src) || !path.resolve(src).toLowerCase().startsWith(path.resolve(path.dirname(p)).toLowerCase())) return null;
  } else return null;
  let st;
  try { st = fs.statSync(src); } catch { return null; }
  const dir = path.join(app.getPath('userData'), 'covers');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `p-${crypto.createHash('sha1').update(`${src}|${ref}|${st.mtimeMs}|${st.size}|${px}`).digest('hex').slice(0, 20)}.jpg`);
  if (!isFile(out)) {
    await new Promise((resolve) => bgExecFile(FFMPEG, ['-v', 'error', '-y', '-i', src, ...map, ...(full ? [] : ['-vf', `scale=${px}:${px}:force_original_aspect_ratio=decrease`]), '-frames:v', '1', '-q:v', full ? '2' : '3', out],
      { windowsHide: true, timeout: 20000 }, () => resolve()));
  }
  return isFile(out) && fs.statSync(out).size > 0 ? `data:image/jpeg;base64,${fs.readFileSync(out).toString('base64')}` : null;
});

// ---------- Recent downloads (the right-hand box) ----------
// Every file a job makes, newest first, kept in recent.json (at most 300). The box lists them, plays
// them, and lets you drag one out of the window onto the desktop or into another app.
const recentFile = () => path.join(app.getPath('userData'), 'recent.json');
let recentCache = null;
function recentLoad() {
  if (recentCache) return recentCache;
  try { recentCache = JSON.parse(fs.readFileSync(recentFile(), 'utf8')); } catch { recentCache = []; }
  if (!Array.isArray(recentCache)) recentCache = [];
  return recentCache;
}
function recentSave() {
  try { fs.writeFileSync(recentFile(), JSON.stringify(recentCache.slice(0, 300))); } catch { /* read-only profile */ }
}
function recentAdd(outputs, { title, type, url }) {
  const list = recentLoad();
  const files = (outputs || []).filter((f) => typeof f === 'string' && isFile(f));
  if (!files.length) return;
  for (const f of files.slice(0, 100).reverse()) {
    const i = list.findIndex((r) => r.path === f);
    if (i >= 0) list.splice(i, 1);
    let size = 0;
    try { size = fs.statSync(f).size; } catch { /* gone */ }
    list.unshift({ path: f, name: path.basename(f), size, at: Date.now(), type, title: title || path.basename(f), url: url && /^https?:\/\//i.test(url) ? url : null });
  }
  recentCache = list.slice(0, 300);
  recentSave();
  send('recent-changed');
}
const recentKnown = (p) => typeof p === 'string' && recentLoad().some((r) => r.path === p);

// ---------- The music folder, laid out <Artist>\<Album (Year)>\ (music-layout.js) ----------
// Every music download is filed there by its tags when it's done; Settings → Downloads → Tidy up
// does the same for what's already in the folder.
function musicTagsOf(file) {
  return new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:format_tags:stream_tags', '-of', 'json', file], { windowsHide: true, timeout: 20000, maxBuffer: 8 << 20 }, (err, out) => {
    const tags = {};
    let duration = 0;
    if (!err) {
      try {
        const j = JSON.parse(out);
        duration = Number(j.format && j.format.duration) || 0;
        // (Stream tags first, the file's own over them: Ogg/Opus keep theirs on the stream.)
        for (const t of [...((j.streams || []).map((x) => x.tags)), j.format && j.format.tags]) for (const [k, v] of Object.entries(t || {})) if (v !== '') tags[k.toLowerCase()] = String(v);
      } catch { /* no tags */ }
    }
    resolve({ tags, duration });
  }));
}
// A song into a folder (its lyrics file beside it goes too). → its new path.
function moveSongInto(file, dir) {
  if (path.dirname(file).toLowerCase() === dir.toLowerCase()) return file;
  fs.mkdirSync(dir, { recursive: true });
  const p = path.parse(file);
  let dest = path.join(dir, p.base);
  if (fs.existsSync(dest)) dest = uniquePath(dir, p.name, p.ext.slice(1));
  moveFile(file, dest);
  const lrc = path.join(p.dir, `${p.name}.lrc`);
  if (isFile(lrc)) { const d = path.join(dir, `${path.parse(dest).name}.lrc`); if (!fs.existsSync(d)) { try { moveFile(lrc, d); } catch { /* left */ } } }
  return dest;
}
// The folders songs left: their cover goes to where the songs went (when that has none), and a folder
// with no songs left in it goes (only its cover / Nabbit's notes / Windows' desktop.ini: nothing else).
const LEFTOVERS = /^(cover|folder|front|albumart[\w{}-]*)\.(jpe?g|png|webp)$|^desktop\.ini$|^thumbs\.db$|^\.nabbit-playlist\.json$/i;
function tidyLeftFolders(root, from) {
  const dirs = [...from.keys()].sort((a, b) => b.length - a.length);
  for (const dir of dirs) {
    if (!musicLayout.inside(root, dir) || !isDir(dir)) continue;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    // (Only when its songs all went to one album: a playlist's picture isn't any one album's cover.)
    const went = from.get(dir) || new Set();
    const listFolder = /^playlists?[\\/]/i.test(path.relative(root, dir));
    for (const n of names) {
      if (went.size !== 1 || listFolder || !/^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(n)) continue;
      for (const to of went) {
        try { if (!fs.readdirSync(to).some((x) => /^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(x))) fs.copyFileSync(path.join(dir, n), path.join(to, n)); } catch { /* not copied */ }
      }
    }
    if (names.some((n) => musicLayout.isAudio(n) || (!LEFTOVERS.test(n) && !isDir(path.join(dir, n))))) continue;
    if (names.some((n) => isDir(path.join(dir, n)))) continue;
    for (const n of names) fs.rmSync(path.join(dir, n), { force: true });
    try { fs.rmdirSync(dir); } catch { /* still in use */ }
    // (Its parent may be empty now too: an old "Playlist" folder.)
    const up = path.dirname(dir);
    if (up !== dir && musicLayout.inside(root, up) && !from.has(up)) { try { if (!fs.readdirSync(up).length) fs.rmdirSync(up); } catch { /* kept */ } }
  }
}
// Songs in the music folder filed by their tags. → { moved: Map(old → new), songs: [{ path, artist, title, duration }], left: [paths with no artist] }
async function fileSongs(files, root, onEach) {
  const moved = new Map(), from = new Map(), songs = [], left = [];
  // All read first: an album's songs share the album artist one of them has (musicLayout.sharedAlbumArtists).
  const read = [];
  for (const f of files) {
    if (typeof f !== 'string' || !isFile(f) || !musicLayout.isAudio(f) || !musicLayout.inside(root, f)) continue;
    read.push({ file: f, ...(await musicTagsOf(f)) });
  }
  const shared = musicLayout.sharedAlbumArtists(read);
  for (const { file: f, tags, duration } of read) {
    const dir = musicLayout.dirFor(root, tags, path.basename(f), shared.get(f));
    let to = f;
    if (!dir) left.push(f);
    else {
      try { to = moveSongInto(f, dir); } catch (e) { left.push(f); console.warn('File song:', f, e.message); }
    }
    if (to !== f) {
      moved.set(f, to);
      const old = path.dirname(f);
      if (!from.has(old)) from.set(old, new Set());
      from.get(old).add(path.dirname(to));
    }
    songs.push({ path: to, artist: tags.artist || '', title: tags.title || '', duration });
    if (onEach) onEach(f, to);
  }
  tidyLeftFolders(root, from);
  // An album folder with no cover: the one in its songs (the first that has one) saved as cover.jpg.
  const albums = new Set(songs.map((x) => path.dirname(x.path)).filter((d) => path.relative(root, d).split(/[\\/]/).length === 2));
  for (const d of albums) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    if (names.some((x) => /^(cover|folder|front)\.(jpe?g|png|webp)$/i.test(x))) continue;
    for (const n of names.filter((x) => musicLayout.isAudio(x))) {
      const ok = await new Promise((r) => execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', path.join(d, n), '-an', '-map', '0:v:0', '-frames:v', '1', '-q:v', '2', path.join(d, 'cover.jpg')], { windowsHide: true, timeout: 20000 }, (e) => r(!e)));
      if (ok && isFile(path.join(d, 'cover.jpg')) && fs.statSync(path.join(d, 'cover.jpg')).size > 0) break;
      fs.rmSync(path.join(d, 'cover.jpg'), { force: true });
    }
  }
  return { moved, songs, left };
}
// Songs that moved keep what Nabbit knows about them: library details, loves and ratings, playlists,
// Recent downloads (and, in the page, play counts: 'paths-moved').
function repointPaths(moved) {
  if (!moved.size) return;
  const L = libLoad();
  for (const [a, b] of moved) {
    if (L.user && L.user[a]) { L.user[b] = { ...(L.user[b] || {}), ...L.user[a] }; delete L.user[a]; }
    if (L.tracks && L.tracks[a]) { L.tracks[b] = { ...L.tracks[a], ...(L.tracks[a].path ? { path: b } : {}) }; delete L.tracks[a]; }
  }
  libSave();
  try {
    const pls = playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8')));
    const next = pls.map((pl) => (pl && Array.isArray(pl.items) && pl.items.some((x) => moved.has(x)) ? { ...pl, items: pl.items.map((x) => moved.get(x) || x) } : pl));
    fs.writeFileSync(`${plFile()}.tmp`, JSON.stringify(next));
    moveFile(`${plFile()}.tmp`, plFile());
  } catch { /* no playlists yet */ }
  const list = recentLoad();
  let changed = false;
  for (const r of list) if (moved.has(r.path)) { r.path = moved.get(r.path); r.name = path.basename(r.path); changed = true; }
  if (changed) { recentSave(); send('recent-changed'); }
  send('paths-moved', [...moved.entries()]);
  send('lib-changed');
}
// Settings → Downloads → Tidy up: what's in the music folder and where each song would go (read first,
// shown, then moved when you say so).
let tidyPlan = null;
// (Its own name: it was walkAudio too, and being declared later it replaced the library's everywhere,
// so the library scan ran this one: music videos and folders deeper than 8 left out, the app held up.)
function walkTidyAudio(dir, out, depth = 0) {
  if (depth > 8 || out.length >= 30000) return;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!(depth === 0 && /^playlists$/i.test(e.name)) && !e.name.startsWith('.')) walkTidyAudio(p, out, depth + 1); }
    else if (e.isFile() && musicLayout.isAudio(e.name)) out.push(p);
  }
}
ipcMain.handle('music-tidy-plan', async () => {
  const root = musicDownloadDir();
  const files = [];
  walkTidyAudio(root, files);
  const moves = [], left = [], read = [];
  let i = 0, inPlace = 0;
  const next = async () => {
    while (i < files.length) {
      const f = files[i++];
      read.push({ file: f, tags: (await musicTagsOf(f)).tags });
      if (i % 20 === 0) send('music-tidy-progress', { done: i, total: files.length });
    }
  };
  await Promise.all(Array.from({ length: 6 }, next));
  const shared = musicLayout.sharedAlbumArtists(read);
  for (const { file: f, tags } of read) {
    const dir = musicLayout.dirFor(root, tags, path.basename(f), shared.get(f));
    if (!dir) left.push(path.relative(root, f));
    else if (path.dirname(f).toLowerCase() === dir.toLowerCase()) inPlace++;
    else moves.push({ from: f, to: path.join(dir, path.basename(f)) });
  }
  moves.sort((a, b) => a.to.localeCompare(b.to));
  tidyPlan = { root, at: Date.now(), files: moves.map((m) => m.from) };
  return { root, total: files.length, inPlace, moves: moves.map((m) => ({ from: path.relative(root, m.from), to: path.relative(root, m.to) })), left };
});
ipcMain.handle('music-tidy-run', async () => {
  if (!tidyPlan || Date.now() - tidyPlan.at > 30 * 60e3) throw new Error('Look again first: the list is out of date.');
  if (jobs.size) throw new Error('Wait for the downloads and conversions running now to finish first.');
  const { root, files } = tidyPlan;
  tidyPlan = null;
  let n = 0;
  const { moved, left } = await fileSongs(files, root, () => { n++; if (n % 10 === 0) send('music-tidy-progress', { done: n, total: files.length, moving: true }); });
  repointPaths(moved);
  return { moved: moved.size, left: left.length, root };
});
ipcMain.handle('music-tidy-open', () => shell.openPath(musicDownloadDir()));

// A downloaded playlist's list: <music folder>\Playlists\<name>.m3u8 (written again when downloaded again).
function writePlaylistList(root, name, songs) {
  const n = musicLayout.folderName(name, 120);
  if (!n || !songs.length) return null;
  const file = path.join(root, 'Playlists', `${n}.m3u8`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, musicLayout.m3u8(file, songs), 'utf8');
    return file;
  } catch (e) { console.warn('Playlist list:', e.message); return null; }
}
// Settings → Downloads → "Put songs in Artist\Album folders" (on unless turned off).
const musicLayoutOn = () => readSettings().musicLayout !== 'flat';
const MUSIC_JOBS = new Set(['download', 'album', 'slsk', 'slsk-batch', 'slsk-auto', 'quick', 'playlist']);
// After a music download: its songs filed, its playlist listed. → the outputs with their new paths.
async function musicArrange(job, type, opts, outputs) {
  if (!MUSIC_JOBS.has(type) || !Array.isArray(outputs) || !musicLayoutOn()) return outputs;
  if (type === 'download' && !(opts && opts.music)) return outputs;
  if (type === 'quick' && !(opts && opts.mode === 'music')) return outputs;
  const root = musicDownloadDir();
  job.status('Filing into Artist\\Album folders');
  const { moved, songs } = await fileSongs(outputs, root);
  const listName = type === 'playlist' ? opts.name : type === 'album' && opts && typeof opts.playlist === 'string' ? opts.playlist : null;
  if (listName) writePlaylistList(root, listName, songs);
  if (type === 'playlist' && moved.size) playlistNotesRepoint(opts.name, moved);
  return outputs.map((f) => moved.get(f) || f).filter((f) => typeof f !== 'string' || isFile(f) || isDir(f));
}
// The Playlist Converter's notes (which songs of a playlist are saved, so a second run skips them).
const playlistNotesFile = (name) => path.join(app.getPath('userData'), 'playlist-notes', `${musicLayout.folderName(name, 120) || 'Playlist'}.json`);
function playlistNotesRepoint(name, moved) {
  const f = playlistNotesFile(name);
  try {
    const done = JSON.parse(fs.readFileSync(f, 'utf8')) || {};
    for (const k of Object.keys(done)) if (moved.has(done[k])) done[k] = moved.get(done[k]);
    fs.writeFileSync(f, JSON.stringify(done));
  } catch { /* none */ }
}
ipcMain.handle('recent-list', () => recentLoad().map((r) => ({ ...r, exists: isFile(r.path) })));
ipcMain.handle('recent-remove', (_e, p) => { recentCache = recentLoad().filter((r) => r.path !== p); recentSave(); return true; });
ipcMain.handle('recent-clear', () => { recentCache = []; recentSave(); return true; });
ipcMain.handle('recent-trash', async (_e, p) => {
  if (!recentKnown(p)) throw new Error('Not in the list.');
  if (isFile(p)) await shell.trashItem(p);
  recentCache = recentLoad().filter((r) => r.path !== p); recentSave();
  return true;
});
// (a video: into Nabbit's own Video section; anything else: its usual app)
ipcMain.handle('recent-open', (_e, p) => {
  if (!recentKnown(p) || !isFile(p)) return 'File not found.';
  if (vpLib.VIDEO_EXT.includes(path.extname(p).slice(1).toLowerCase()) && win && !win.isDestroyed()) { showWindow(); win.webContents.send('video-open', p); return ''; }
  return shell.openPath(p);
});
ipcMain.handle('recent-folder', () => shell.openPath(downloadDir()));
// A small JPEG of a frame (video) or the cover (audio), cached; null when there's no picture.
const thumbJobs = new Map();
function recentThumbPath(p) {
  let st;
  try { st = fs.statSync(p); } catch { return null; }
  const dir = path.join(app.getPath('userData'), 'thumbs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${crypto.createHash('sha1').update(`${p}|${st.mtimeMs}|${st.size}`).digest('hex').slice(0, 20)}.jpg`);
}
function recentThumb(p) {
  if (!recentKnown(p) || !isFile(p)) return Promise.resolve(null);
  const out = recentThumbPath(p);
  if (!out) return Promise.resolve(null);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (thumbJobs.has(out)) return thumbJobs.get(out);
  const ext = path.extname(p).slice(1).toLowerCase();
  const video = ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'ogv', 'flv', 'wmv', 'ts', 'gif'].includes(ext);
  const run = (args) => new Promise((resolve) => {
    bgExecFile(FFMPEG, args, { windowsHide: true, timeout: 20000 }, (err) => resolve(!err && fs.existsSync(out) && fs.statSync(out).size > 0));
  });
  const scale = 'scale=160:90:force_original_aspect_ratio=increase,crop=160:90';
  const job = (async () => {
    // A frame a little way in (skips black intros); short clips: the first frame. Audio: its cover.
    const ok = video
      ? (await run(['-v', 'error', '-y', '-ss', '3', '-i', p, '-frames:v', '1', '-vf', scale, '-q:v', '5', out]))
        || (await run(['-v', 'error', '-y', '-i', p, '-frames:v', '1', '-vf', scale, '-q:v', '5', out]))
      : await run(['-v', 'error', '-y', '-i', p, '-map', '0:v:0', '-frames:v', '1', '-vf', scale, '-q:v', '5', out]);
    thumbJobs.delete(out);
    return ok ? out : null;
  })();
  thumbJobs.set(out, job);
  return job;
}
ipcMain.handle('recent-thumb', async (_e, p) => {
  const f = await recentThumb(p);
  return f ? `data:image/jpeg;base64,${fs.readFileSync(f).toString('base64')}` : null;
});
// Drag a file out of the window (desktop, Explorer, Discord, an editor …), like a browser's downloads.
// ---------- VST3 plugins for the player's effects (vsthost/ → bin\nabbit-vsthost.exe) ----------
// The host is a separate program: plugins are native code, and a crash takes only the host down.
// Frames both ways: u32 "NBX1", u32 type (1 command / JSON, 2 audio), u32 length, payload.
const VST_MAGIC = 0x3158424E;
const vstHostPath = () => bundled('bin', 'nabbit-vsthost.exe') || [path.join(__dirname, 'vsthost', 'build', 'Release', 'nabbit-vsthost.exe')].find((p) => isFile(p)) || null;
const vstDefaultDir = () => path.join(process.env.CommonProgramFiles || 'C:\\Program Files\\Common Files', 'VST3');
let vst = null; // { child, owner, reqs, nextReq, initKey }
function vstFrame(type, payload) {
  const head = Buffer.alloc(12);
  head.writeUInt32LE(VST_MAGIC, 0); head.writeUInt32LE(type, 4); head.writeUInt32LE(payload.length, 8);
  return Buffer.concat([head, payload]);
}
function vstSend(text) { if (vst && vst.child.stdin.writable) vst.child.stdin.write(vstFrame(1, Buffer.from(text, 'utf8'))); }
function vstToOwner(ch, ...args) { if (vst && vst.owner && !vst.owner.isDestroyed()) vst.owner.send(ch, ...args); }
function vstStart(owner) {
  if (vst) { vst.owner = owner; return true; }
  const exe = vstHostPath();
  if (!exe) return false;
  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const me = { child, owner, reqs: new Map(), nextReq: 1, initKey: '' };
  vst = me;
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 12) {
      if (buf.readUInt32LE(0) !== VST_MAGIC) { try { child.kill(); } catch { /* gone */ } return; }
      const type = buf.readUInt32LE(4), len = buf.readUInt32LE(8);
      if (buf.length < 12 + len) break;
      const body = buf.subarray(12, 12 + len);
      buf = buf.subarray(12 + len);
      if (type === 2) { if (vst === me) vstToOwner('vst-audio', Buffer.from(body)); continue; }
      let m;
      try { m = JSON.parse(body.toString('utf8')); } catch { continue; }
      if (m.re != null && me.reqs.has(m.re)) { me.reqs.get(m.re)(m); me.reqs.delete(m.re); } else if (m.ev && vst === me) vstToOwner('vst-event', m);
    }
  });
  child.stdin.on('error', () => {});
  const gone = (code) => {
    for (const done of me.reqs.values()) done({ ok: false, error: 'The plugin host stopped.' });
    me.reqs.clear();
    if (vst === me) { vstToOwner('vst-event', { ev: 'exit', code }); vst = null; }
  };
  child.on('error', () => gone(-1));
  child.on('exit', (code) => gone(code));
  return true;
}
function vstAsk(text) {
  return new Promise((resolve) => {
    if (!vst) return resolve({ ok: false, error: 'The plugin host isn\'t running.' });
    const re = vst.nextReq++;
    vst.reqs.set(re, resolve);
    vstSend(text.replace('{re}', String(re)));
    setTimeout(() => { if (vst && vst.reqs.has(re)) { vst.reqs.delete(re); resolve({ ok: false, error: 'The plugin didn\'t answer.' }); } }, 30000);
  });
}
// Plugin files: *.vst3 (files or bundles) in the usual folder and the ones you added.
function vstScan() {
  const dirs = [vstDefaultDir(), ...(readSettings().vstDirs || [])];
  const found = new Map();
  const walk = (dir, depth) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (/\.vst3$/i.test(d.name)) { if (!found.has(p.toLowerCase())) found.set(p.toLowerCase(), { path: p, name: d.name.replace(/\.vst3$/i, '') }); continue; }
      if (d.isDirectory() && depth < 4) walk(p, depth + 1);
    }
  };
  for (const d of dirs) walk(d, 0);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
ipcMain.handle('vst-info', () => ({ host: !!vstHostPath(), dirs: [vstDefaultDir(), ...(readSettings().vstDirs || [])], plugins: vstScan() }));
ipcMain.handle('vst-add-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'A folder with VST3 plugins', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const dirs = [...new Set([...(readSettings().vstDirs || []), r.filePaths[0]])];
  writeSettings({ vstDirs: dirs });
  return { host: !!vstHostPath(), dirs: [vstDefaultDir(), ...dirs], plugins: vstScan() };
});
ipcMain.handle('vst-start', (e, sr, block) => {
  if (!vstStart(e.sender)) return { ok: false, error: 'The plugin host isn\'t built yet (see vsthost\\README.md).' };
  // Nabbit's window, so the plugins' windows belong to it (they stay above it and minimise with it).
  let owner = '0';
  try { const h = win.getNativeWindowHandle(); owner = (h.length >= 8 ? h.readBigUInt64LE(0) : BigInt(h.readUInt32LE(0))).toString(); } catch { /* none */ }
  const key = `${Math.round(Number(sr) || 48000)}\t${Math.max(64, Math.min(16384, Number(block) || 4096))}\t${owner}`;
  if (vst.initKey !== key) { vst.initKey = key; vstSend(`init\t${key}`); }
  return { ok: true };
});
ipcMain.handle('vst-load', (_e, id, p, comp = '', ctrl = '') => {
  if (!/\.vst3$/i.test(String(p)) || !fs.existsSync(p)) return { ok: false, error: 'Plugin not found.' };
  const clean = (s) => String(s || '').replace(/[^A-Za-z0-9+/=]/g, '');
  return vstAsk(`load\t{re}\t${Number(id) | 0}\t${p}\t${clean(comp)}\t${clean(ctrl)}`);
});
ipcMain.handle('vst-state', (_e, id) => vstAsk(`state\t{re}\t${Number(id) | 0}`));
ipcMain.on('vst-cmd', (_e, cmd, arg) => {
  if (cmd === 'unload' || cmd === 'editor') vstSend(`${cmd}\t${Number(arg) | 0}`);
  else if (cmd === 'order') vstSend(`order\t${(Array.isArray(arg) ? arg : []).map((x) => Number(x) | 0).join(',')}`);
});
// A block of audio from the player: u32 seq, u32 frames, left, right (floats). Dropped if the host is behind.
ipcMain.on('vst-audio', (_e, data) => {
  if (!vst || !vst.child.stdin.writable || vst.child.stdin.writableLength > 1 << 20) return;
  let b;
  try { b = Buffer.isBuffer(data) ? data : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(new Uint8Array(data)); } catch { return; }
  if (b.length < 8) return;
  vst.child.stdin.write(vstFrame(2, b));
});
app.on('will-quit', () => { if (vst) { try { vstSend('quit'); setTimeout(() => { try { vst && vst.child.kill(); } catch { /* gone */ } }, 1500); } catch { /* gone */ } } });

// The player's effects read audio through Web Audio, which gets only silence from file:// media; while
// they're on, your files play through the local stream server instead (library songs and the music
// videos in the temp folder only).
ipcMain.handle('media-url', async (_e, p) => {
  const inMv = typeof p === 'string' && path.resolve(p).toLowerCase().startsWith(path.resolve(ytTempDir()).toLowerCase() + path.sep);
  if (!(libKnown(p) || inMv) || !isFile(p)) throw new Error('Not a library file.');
  return getStreamer().localUrl(p);
});
// The play bar's waveform: the average loudness (RMS) of each of 1200 slices of the song, from ffmpeg
// decoding it (mono, 16-bit); kept in userData/waves. (RMS rather than the loudest point: a loud,
// compressed master peaks near full scale everywhere, which draws a solid block.)
const WAVE_N = 1200;
const waveJobs = new Map();
function wavePeaks(file, cacheKey) {
  const dir = path.join(app.getPath('userData'), 'waves');
  const out = path.join(dir, `${crypto.createHash('sha1').update(`rms|${cacheKey}`).digest('hex').slice(0, 20)}.json`);
  try { return Promise.resolve(JSON.parse(fs.readFileSync(out, 'utf8'))); } catch { /* not yet */ }
  if (waveJobs.has(out)) return waveJobs.get(out);
  const job = new Promise((resolve, reject) => {
    const child = bgSpawn(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 's16le', '-'], { windowsHide: true });
    const chunks = []; // the sum of squares of every 256 samples
    let cur = 0, n = 0, carry = null;
    child.stdout.on('data', (d) => {
      if (carry) { d = Buffer.concat([carry, d]); carry = null; }
      const end = d.length - (d.length % 2);
      if (end < d.length) carry = d.subarray(end);
      for (let i = 0; i < end; i += 2) {
        const v = d.readInt16LE(i) / 32768;
        cur += v * v;
        if (++n === 256) { chunks.push(cur); cur = 0; n = 0; }
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (n) chunks.push(cur);
      if (code !== 0 && !chunks.length) return reject(new Error("Couldn't read the audio."));
      const sum = new Array(WAVE_N).fill(0), cnt = new Array(WAVE_N).fill(0);
      for (let i = 0; i < chunks.length; i++) { const b = Math.min(WAVE_N - 1, Math.floor((i / chunks.length) * WAVE_N)); sum[b] += chunks[i]; cnt[b] += 256; }
      const res = sum.map((v, b) => Math.round(Math.sqrt(cnt[b] ? v / cnt[b] : 0) * 1000) / 1000);
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(out, JSON.stringify(res)); } catch { /* not kept */ }
      resolve(res);
    });
    setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 120000);
  }).finally(() => waveJobs.delete(out));
  waveJobs.set(out, job);
  return job;
}
ipcMain.handle('wave-peaks', async (_e, p) => {
  if (!libKnown(p) || !isFile(p)) throw new Error('Not a library file.');
  const st = fs.statSync(p);
  return wavePeaks(p, `${p}|${st.size}|${st.mtimeMs}`);
});
ipcMain.handle('wave-peaks-stream', async (_e, key) => {
  const f = stream ? stream.fileOf(String(key || '')) : null;
  if (!f) return null; // not whole yet: asked again once it's cached
  return wavePeaks(f, `stream|${key}`);
});
// ---------- Remote access: Nabbit's own Tailscale connection (net-helper/ → bin\nabbit-net.exe) ----------
// Tailscale inside Nabbit (Settings → Remote access): its own device on your tailnet, signed in once in
// your browser, with no Tailscale app needed. Share links go through it when it's on (Funnel); the
// Tailscale app's CLI is still used when the helper isn't there. Protocol: net-helper/main.go.
const netHelperPath = () => bundled('bin', 'nabbit-net.exe') || [path.join(__dirname, 'bin', process.platform === 'win32' ? 'nabbit-net.exe' : 'nabbit-net')].find((p) => isFile(p)) || null;
const tsNet = { child: null, state: 'off', dns: '', name: '', login: '', error: '', ips: [], buf: '', serves: new Map(), opened: '' };
function netStatus() {
  const st = readSettings();
  return { have: !!netHelperPath(), on: !!st.netOn, control: st.netControl || '', state: tsNet.state, dns: tsNet.dns, name: tsNet.name, login: tsNet.login, error: tsNet.error, ips: tsNet.ips };
}
function netNotify() { send('net-status', netStatus()); }
const netName = () => `nabbit-${String(require('os').hostname() || 'pc').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'pc'}`;
function netSend(o) { if (tsNet.child && tsNet.child.stdin.writable) tsNet.child.stdin.write(`${JSON.stringify(o)}\n`); }
function netStart() {
  if (tsNet.child) return true;
  const exe = netHelperPath();
  if (!exe) { Object.assign(tsNet, { state: 'missing', error: '' }); netNotify(); return false; }
  const st = readSettings();
  const args = ['--dir', path.join(app.getPath('userData'), 'tailscale'), '--hostname', netName()];
  if (st.netControl && /^https?:\/\/\S+$/i.test(st.netControl)) args.push('--control', st.netControl);
  const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  Object.assign(tsNet, { child, state: 'starting', error: '', login: '', buf: '' });
  netNotify();
  child.stdout.on('data', (d) => {
    tsNet.buf += String(d);
    let i;
    while ((i = tsNet.buf.indexOf('\n')) >= 0) {
      const line = tsNet.buf.slice(0, i).trim();
      tsNet.buf = tsNet.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      netEvent(m);
    }
  });
  child.stderr.on('data', (d) => { const t = String(d).trim(); if (t) console.warn('nabbit-net:', t.slice(0, 400)); });
  child.on('error', (e) => { if (tsNet.child === child) { tsNet.child = null; Object.assign(tsNet, { state: 'error', error: e.message }); netNotify(); } });
  child.on('close', (code) => {
    if (tsNet.child !== child) return;
    tsNet.child = null;
    for (const w of tsNet.serves.values()) w.reject(new Error('Remote access stopped.'));
    tsNet.serves.clear();
    if (tsNet.state !== 'off') Object.assign(tsNet, { state: 'error', error: tsNet.error || `It stopped (${code}).` });
    netNotify();
    if (share.via === 'net') setShare({ state: 'error', error: 'Remote access stopped.', via: '' });
    if (dcNet.on) { dcNet.on = false; dcUpdate(); }
  });
  return true;
}
function netEvent(m) {
  if (m.type === 'log') { if (m.text) console.log('nabbit-net:', String(m.text).slice(0, 300)); return; }
  if (m.type === 'state') {
    const was = tsNet.state;
    Object.assign(tsNet, { state: String(m.state || 'starting'), dns: m.dns || '', name: m.name || '', ips: Array.isArray(m.ips) ? m.ips : [], login: m.login || '', error: m.error || '' });
    // Asked to sign in (you turned it on): its page in your browser, once per link.
    if (tsNet.login && tsNet.state === 'NeedsLogin' && tsNet.opened !== tsNet.login && tsNet.wantLogin) { tsNet.opened = tsNet.login; tsNet.wantLogin = false; shell.openExternal(tsNet.login); }
    netNotify();
    // Just connected: share links come up through it when they're on.
    // (Also when they were on through the Tailscale app: Nabbit's own connection is used from then on.)
    if (tsNet.state === 'Running' && was !== 'Running' && readSettings().shareOn && share.via !== 'net') { shareStop(true); shareStart(); }
    // Discord's pictures come up on it too (or go back to the other ways when it drops).
    if ((tsNet.state === 'Running') !== (was === 'Running')) { if (tsNet.state !== 'Running') dcNet.on = false; dcNetSync(); }
    return;
  }
  if (m.type === 'serve') {
    const w = tsNet.serves.get(m.id);
    if (!w) return;
    tsNet.serves.delete(m.id);
    if (m.ok) w.resolve({ url: m.url || '' }); else w.reject(Object.assign(new Error(m.error || 'Couldn\'t serve.'), { enable: m.enable || '' }));
  }
}
function netStop() {
  const c = tsNet.child;
  tsNet.child = null;
  if (dcNet.on) { dcNet.on = false; setTimeout(dcUpdate, 0); }
  Object.assign(tsNet, { state: 'off', login: '', error: '' });
  if (c) { try { c.stdin.write('{"cmd":"quit"}\n'); } catch { /* gone */ } setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 3000); }
  netNotify();
}
// Serve one of Nabbit's own servers (127.0.0.1:port) at path, to your devices (and the internet: funnel).
function netServe(id, pathName, port, funnel) {
  return new Promise((resolve, reject) => {
    if (!tsNet.child) { reject(new Error('Remote access is off.')); return; }
    const t = setTimeout(() => { if (tsNet.serves.get(id)) { tsNet.serves.delete(id); reject(new Error("Remote access didn't answer.")); } }, 30000);
    tsNet.serves.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    netSend({ cmd: 'serve', id, path: pathName, port, funnel: !!funnel });
  });
}
const netReady = () => !!(tsNet.child && tsNet.state === 'Running' && tsNet.dns);
app.whenReady().then(() => { if (readSettings().netOn && netHelperPath()) netStart(); });
app.on('will-quit', () => { if (tsNet.child) { try { tsNet.child.stdin.write('{"cmd":"quit"}\n'); } catch { /* gone */ } } });
ipcMain.handle('net-status', () => netStatus());
ipcMain.handle('net-set', (_e, o = {}) => {
  if (o.control !== undefined) {
    const c = String(o.control || '').trim();
    writeSettings({ netControl: /^https?:\/\/\S+$/i.test(c) ? c : '' });
    if (tsNet.child) { netStop(); if (readSettings().netOn) netStart(); }
  }
  if (o.on !== undefined) {
    writeSettings({ netOn: !!o.on });
    if (o.on) { tsNet.wantLogin = true; netStart(); } else { netStop(); if (share.via === 'net') { shareStop(true); if (readSettings().shareOn) shareStart(); } }
  }
  return netStatus();
});
// Sign in: its page in your browser (asked for if there's no link yet).
ipcMain.handle('net-login', () => {
  if (!tsNet.child) { writeSettings({ netOn: true }); tsNet.wantLogin = true; netStart(); return netStatus(); }
  if (tsNet.login) { tsNet.opened = tsNet.login; shell.openExternal(tsNet.login); } else { tsNet.wantLogin = true; netSend({ cmd: 'login' }); }
  return netStatus();
});
ipcMain.handle('net-logout', () => { netSend({ cmd: 'logout' }); tsNet.dns = ''; netNotify(); return netStatus(); });

// ---------- Share links (Tailscale Funnel) ----------
// Your videos at an https address while Nabbit is open, through Tailscale Funnel (your IP stays
// hidden: viewers reach Tailscale's servers). A small server on 127.0.0.1 serves only the links in
// userData/shares.json (share.js); `tailscale funnel` runs in the foreground as a child process, so the
// address goes away when Nabbit closes.
const shareLib = require('./share');
const SHARE_MOUNT = '/nabbit';
const SHARE_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'gif', 'mp3', 'm4a', 'flac', 'wav', 'ogg', 'opus']);
const sharesFile = () => path.join(app.getPath('userData'), 'shares.json');
let shares = null;
function shareList() {
  if (!shares) { try { shares = shareLib.normalize(JSON.parse(fs.readFileSync(sharesFile(), 'utf8'))); } catch { shares = []; } }
  return shares;
}
let shareSaveTimer = 0;
function shareSave() {
  clearTimeout(shareSaveTimer);
  shareSaveTimer = setTimeout(() => { try { fs.mkdirSync(path.dirname(sharesFile()), { recursive: true }); fs.writeFileSync(sharesFile(), JSON.stringify(shares || [], null, 1)); } catch { /* not saved */ } }, 300);
}
// state: off | starting | needs-enable | on | error | missing (no Tailscale) | signed-out
const share = { server: null, port: 0, child: null, state: 'off', host: '', enableUrl: '', error: '', out: '' };
// How links are copied: 'clean' (straight to the video: just the player in Discord) or 'page'.
const shareStyle = () => (readSettings().shareStyle === 'page' ? 'page' : 'clean');
const shareBase = () => (share.state === 'on' && share.host ? `https://${share.host}${SHARE_MOUNT}` : '');
function tailscaleExe() {
  if (process.platform === 'win32') {
    for (const d of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      const f = d && path.join(d, 'Tailscale', 'tailscale.exe');
      if (f && isFile(f)) return f;
    }
  }
  if (process.platform === 'darwin' && isFile('/Applications/Tailscale.app/Contents/MacOS/Tailscale')) return '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return 'tailscale';
}
const tsRun = (args, timeout = 8000) => new Promise((resolve, reject) => {
  execFile(tailscaleExe(), args, { windowsHide: true, timeout, maxBuffer: 8 << 20 }, (err, out, errOut) => (err && !out ? reject(Object.assign(err, { out: String(errOut || '') })) : resolve(String(out))));
});
// Pictures for the embeds: a frame a second in (or the cover of an audio file), 640 wide.
const shareThumbs = new Map();
function shareThumb(s) {
  const out = path.join(app.getPath('userData'), 'share-thumbs', `${s.token}.jpg`);
  if (isFile(out)) return Promise.resolve(out);
  if (shareThumbs.has(out)) return shareThumbs.get(out);
  const job = new Promise((resolve) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const at = s.duration > 3 ? Math.min(5, s.duration / 3) : 0;
    bgExecFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...(at ? ['-ss', String(at)] : []), '-i', s.path, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', out],
      { windowsHide: true, timeout: 30000 }, () => resolve(isFile(out) ? out : null));
  }).finally(() => shareThumbs.delete(out));
  shareThumbs.set(out, job);
  return job;
}
function shareStatus() {
  const base = shareBase();
  return {
    state: share.state, host: share.host, enableUrl: share.enableUrl, error: share.error, on: !!readSettings().shareOn, hours: readSettings().shareHours ?? 24,
    embedOn: readSettings().shareEmbed !== false, style: shareStyle(), upBps: Number(readSettings().shareUpBps) || 0, embedTarget: shareLib.embedTarget(readSettings().shareUpBps),
    list: shareList().map((x) => ({ token: x.token, title: x.title, path: x.path, created: x.created, expires: x.expires, views: x.views,
      exists: isFile(x.path), embeds: shareLib.embeds(x.path), fixed: x.fixed, source: x.source, light: !!x.embed, url: base ? shareLib.linkOf(x, base, shareStyle()) : '' })),
  };
}
const shareLogFile = () => path.join(app.getPath('userData'), 'share-log.txt');
function shareLog(line) {
  try {
    const f = shareLogFile();
    if (isFile(f) && fs.statSync(f).size > 256e3) { const keep = fs.readFileSync(f, 'utf8').slice(-128e3); fs.writeFileSync(f, keep.slice(keep.indexOf('\n') + 1)); }
    fs.appendFileSync(f, `${line}\n`);
  } catch { /* not kept */ }
}
ipcMain.handle('share-log', () => { const f = shareLogFile(); if (!isFile(f)) fs.writeFileSync(f, ''); shell.openPath(f); });
// ---------- Discord Rich Presence (discord-rpc.js) ----------
// What you play in Player mode (and, if you like, what the Toolbox is doing) on your Discord profile,
// with your Nabbit as the picture: exactly as he looks (clothes, colour) when Share links are on, as a
// picture at your Share address; else the ready-made Nabbit nearest his colour, uploaded to Nabbit's
// Discord app (scripts/discord-assets). Through the Discord app on this PC; nothing else is sent.
const discord = require('./discord-rpc');
const DISCORD_APP_ID = '1575729957387116544'; // Nabbit's app on discord.com/developers (its Application ID); Settings can set one too
const NABBIT_PAGE = 'https://n0lses.github.io/Nabbit/'; // where to get Nabbit (Discord's "Get Nabbit" button)
const presence = new discord.Presence({ log: (l) => console.warn(l) });
let dcSong = null, dcToolsSince = 0, dcLook = { colour: '#ff2a1f', hash: '', grid: null, gridHash: '' };
// Nabbit's look server (workers/nabbit-look): your dressed-up Nabbit for Discord when you have no share
// link. Its address once it's deployed (Settings can set another: discordLookServer).
const NABBIT_LOOK_SERVER = 'https://nabbit-look.nabbit-look.workers.dev';
const lookServer = () => { const u = String(readSettings().discordLookServer || NABBIT_LOOK_SERVER || '').replace(/\/+$/, ''); return /^https:\/\/[\w.-]+(:\d+)?$/.test(u) ? u : ''; };
let lookSending = null;
// → the look server's address for your Nabbit as he looks now (sent once per look), or null.
function lookUrl() {
  const server = lookServer();
  if (!server || !dcLook.grid || !dcLook.gridHash) return null;
  const kept = readSettings().discordLookUrls || {};
  const k = `${server}|${dcLook.gridHash}`;
  if (kept[k]) return kept[k];
  if (!lookSending) {
    lookSending = (async () => {
      const r = await net.fetch(`${server}/n`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dcLook.grid), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !/^https:\/\//.test(j.url || '')) throw new Error(j.error || `The look server answered ${r.status}`);
      // Kept per look (the last few), so the same look isn't sent again.
      const all = Object.entries({ ...(readSettings().discordLookUrls || {}), [k]: j.url }).slice(-8);
      writeSettings({ discordLookUrls: Object.fromEntries(all) });
      dcUpdate();
    })().catch((e) => { console.warn('Discord look:', e.message); dcLog(`Couldn't put your Nabbit's picture online (${e.message})`); }).finally(() => { lookSending = null; });
  }
  return null;
}
const dcAvatarFile = () => path.join(app.getPath('userData'), 'discord-nabbit.png');
function dcToken() {
  let t = readSettings().discordToken;
  if (!/^[A-Za-z0-9_-]{22}$/.test(t || '')) { t = crypto.randomBytes(16).toString('base64url'); writeSettings({ discordToken: t }); }
  return t;
}
function dcOpts() {
  const s = readSettings();
  // On by default, showing the song you're listening to (not the tools); Off only once you choose it.
  return { mode: ['off', 'songs', 'tools'].includes(s.discordMode) ? s.discordMode : 'songs', picture: s.discordPicture === 'preset' ? 'preset' : 'mine',
    appId: /^\d{15,25}$/.test(s.discordAppId || '') ? s.discordAppId : DISCORD_APP_ID, album: s.discordAlbum !== false, time: s.discordTime !== false, play: s.discordPlay !== false };
}
function dcAvatarUrl() {
  if (dcOpts().picture !== 'mine') return null;
  const b = dcBase();
  // Dancing (or asleep): the animated badge, once it's online (badgeUrl).
  const anim = badgeUrl();
  if (anim) return anim;
  // No share link: from Nabbit's look server (it's sent there first; the ready-made one meanwhile).
  if (!b) return lookUrl();
  if (!dcLook.hash || !isFile(dcAvatarFile())) return null;
  return `${b}/n/${dcToken()}-${dcLook.hash}.png`;
}
function dcView() {
  const o = dcOpts();
  return { discordMode: o.mode, discordPicture: o.picture, discordAppId: readSettings().discordAppId || '', discordBuiltIn: !!DISCORD_APP_ID, discordAlbum: o.album,
    discordTime: o.time, discordPlay: o.play, discordConnected: presence.ready, discordHasApp: !!o.appId, discordExact: !!dcAvatarUrl() };
}
// Discord trouble, in video-log.txt (Ctrl+click the Video button), so it can be read on a friend's PC:
// each message at most once an hour.
const dcLogged = new Map();
function dcLog(msg) {
  const t = dcLogged.get(msg);
  if (t && Date.now() - t < 3600e3) return;
  dcLogged.set(msg, Date.now());
  videoLog(`Discord: ${msg}`);
}
// This PC's clock against the internet's (the look server's Date): Discord draws the song's time bar
// from when it started, so a clock that's off leaves it stuck (at the start, or full). Checked when
// Discord first shows a song, then every 6 hours; the song's times are told in the right time.
let dcSkew = 0, dcSkewAt = 0;
function dcCheckClock() {
  if (Date.now() - dcSkewAt < 6 * 3600e3) return;
  dcSkewAt = Date.now();
  const server = lookServer() || 'https://discord.com';
  const sent = Date.now();
  net.fetch(`${server}/`, { method: 'HEAD', signal: AbortSignal.timeout(10000) }).then((r) => {
    const at = Date.parse(r.headers.get('date') || '');
    if (!Number.isFinite(at)) return;
    const mid = (sent + Date.now()) / 2;
    const off = at - mid; // (the Date header is to the second)
    const was = dcSkew;
    dcSkew = Math.abs(off) > 3000 ? Math.round(off) : 0;
    if (Math.abs(off) > 30000) dcLog(`This PC's clock is ${Math.round(Math.abs(off) / 1000)} s ${off > 0 ? 'behind' : 'ahead'}; the song's time bar is corrected for it (setting the clock right fixes it everywhere)`);
    if (dcSkew !== was) dcUpdate();
  }).catch(() => { dcSkewAt = 0; });
}
let dcWasReady = false;
function dcUpdate() {
  const o = dcOpts();
  if (o.mode === 'off' || !o.appId) { presence.set(null); presence.setApp(''); return; }
  presence.setApp(o.appId);
  const tools = discord.toolsText([...jobs.keys()].map((id) => (jobInfo.get(id) || {}).type).filter(Boolean));
  if (tools) tools.since = dcToolsSince || (dcToolsSince = Date.now()); else dcToolsSince = 0;
  // Paused: the song stays a few minutes with him asleep (discord-rpc.js drops it after 5).
  const song = dcSong && dcSkew && dcSong.pausedAt ? { ...dcSong, pausedAt: dcSong.pausedAt + dcSkew } : dcSong;
  if (song) dcCheckClock();
  presence.set(discord.activity(song, tools, { ...o, avatar: dcAvatarUrl(), preset: discord.presetFor(dcLook.colour), getUrl: NABBIT_PAGE, now: Date.now() + dcSkew }));
}
// Settings shows whether Discord is connected.
setInterval(() => { if (presence.ready !== dcWasReady) { dcWasReady = presence.ready; settingsChanged(); } }, 3000).unref();
// The song in Player mode: { title, artist, album, year, duration, position, playing, rate, stream, url, art } or null.
let dcPauseTimer = 0;
ipcMain.on('discord-song', (_e, song) => {
  if (song && typeof song === 'object' && song.title) {
    const keep = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '');
    const was = dcSong;
    dcSong = { title: keep(song.title), artist: keep(song.artist), album: keep(song.album), year: Number(song.year) || 0, duration: Number(song.duration) || 0, position: Number(song.position) || 0,
      playing: !!song.playing, rate: Number(song.rate) || 1, speed: Number(song.speed) > 0 ? Number(song.speed) : 1, stream: !!song.stream, url: keep(song.url, 1000), art: /^https:/i.test(song.art || '') ? keep(song.art, 1000) : '' };
    dcSong.pausedAt = dcSong.playing ? 0 : (was && !was.playing && was.title === dcSong.title && was.pausedAt) || Date.now();
    // Paused: the song comes off Discord after 5 minutes (discord-rpc.js), so Discord's told again then.
    clearTimeout(dcPauseTimer);
    if (!dcSong.playing) dcPauseTimer = setTimeout(() => dcUpdate(), Math.max(1000, dcSong.pausedAt + 5 * 60e3 + 1000 - Date.now()));
    // Your own file: its cover, once found (below).
    const p = !dcSong.stream && typeof song.path === 'string' && libKnown(song.path) ? song.path : '';
    if (p) {
      dcSong.path = p;
      const known = dcArtOf(p);
      if (known != null) dcSong.art = known;
      else dcLocalArt(p, dcSong).then((u) => { if (dcSong && dcSong.path === p && u) { dcSong.art = u; dcUpdate(); } });
    }
  } else dcSong = null;
  dcUpdate();
});
// A cover for your own songs on Discord (it can only show a picture at a public https address):
//   1. with Share links on: the song's own cover (as in Nabbit), at your Share address;
//   2. else the album's cover from YouTube Music, when an album there matches the song's artist and
//      album (or, with no album tag, a song matching its artist and title);
//   3. else your Nabbit.
const dcArtCache = new Map(); // path → { url ('' = none found), shared (made with Share links on) }
const dcCovers = new Map();   // hash → cover file, served at /n/<token>-<hash>.jpg
function dcArtOf(p) {
  const c = dcArtCache.get(p);
  // A shared cover is only good while Share links are on; one found online is kept.
  if (!c || (c.shared && c.shared !== dcBase()) || (!c.shared && dcBase())) return null;
  return c.url;
}
const dcNorm = (x) => String(x || '').toLowerCase().replace(/\s*[([][^)\]]*(?:deluxe|edition|remaster|version|expanded|anniversary|bonus)[^)\]]*[)\]]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
async function dcLocalArt(p, song) {
  const base = dcBase();
  let url = '';
  if (base) {
    const f = await coverFile(p, 512).catch(() => null);
    if (f) {
      const hash = crypto.createHash('sha1').update(f).digest('hex').slice(0, 12);
      dcCovers.set(hash, f);
      if (dcCovers.size > 50) dcCovers.delete(dcCovers.keys().next().value);
      url = `${base}/n/${dcToken()}-${hash}.jpg`;
    }
  }
  // Data saver: no looking it up on YouTube Music (it shows without a cover).
  if (!url && readSettings().dataSaver) return '';
  if (!url) url = await dcFindCover(song).catch(() => '');
  dcArtCache.set(p, { url, shared: base });
  if (dcArtCache.size > 500) dcArtCache.delete(dcArtCache.keys().next().value);
  return url;
}
async function dcFindCover(song) {
  const artist = String(song.artist || '').split(/\s*(?:,|&|;| x | feat\.?| ft\.?)\s*/i)[0];
  if (!artist) return '';
  const search = async (q, type) => {
    const req = ytmusic.searchRequest(q, type);
    const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(10000) });
    return res.ok ? ytmusic.parseSearch(await res.json(), type) : [];
  };
  const byArtist = (r) => dcNorm(r.artist).includes(dcNorm(artist)) || (r.artistLinks || []).some((a) => dcNorm(a.name) === dcNorm(artist));
  // Names compared loosely: anything in brackets ("(U.S.)", "(feat. …)", "[Remastered]") and "feat. …"
  // left out, and one may be the start of the other ("Soft Machine (U.S.)" is "Soft Machine").
  const core = (x) => dcNorm(String(x || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+(?:feat\.?|ft\.?|featuring)\s.*$/i, ''));
  const same = (a, b) => { const x = core(a), y = core(b); return !!x && !!y && (x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x)))); };
  let hit = null;
  if (song.album) hit = (await search(`${artist} ${song.album}`, 'albums')).find((r) => same(r.title, song.album) && byArtist(r));
  if (!hit) {
    const songs = await search(`${artist} ${song.title}`, 'songs');
    hit = songs.find((r) => same(r.title, song.title) && byArtist(r))
      // The song not found by its name: one of the artist's songs from the same album will do.
      || (song.album ? songs.find((r) => byArtist(r) && r.album && same(r.album, song.album)) : null);
  }
  return hit && /^https:/i.test(hit.thumbnail || '') ? hit.thumbnail : '';
}
// Your Nabbit as he looks (a PNG drawn by nabbit-pet.js) and his colour.
ipcMain.on('discord-look', (_e, look = {}) => {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(look.png || ''));
  if (/^#[0-9a-f]{6}$/i.test(look.colour || '')) dcLook.colour = look.colour;
  // His pixel grid (for the look server): checked the way the server checks it.
  const gr = look.grid;
  if (gr && Number.isInteger(gr.w) && Number.isInteger(gr.h) && gr.w <= 48 && gr.h <= 48 && Array.isArray(gr.pal) && gr.pal.length <= 16 && gr.pal.every((c) => /^#[0-9a-f]{6}$/i.test(c)) && typeof gr.px === 'string' && gr.px.length < 4000) {
    dcLook.grid = { w: gr.w, h: gr.h, pal: gr.pal, px: gr.px };
    dcLook.gridHash = crypto.createHash('sha1').update(JSON.stringify(dcLook.grid)).digest('hex').slice(0, 16);
  }
  if (m && m[1].length < 2e6) {
    const buf = Buffer.from(m[1], 'base64');
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
    if (hash !== dcLook.hash) { try { fs.writeFileSync(dcAvatarFile(), buf); dcLook.hash = hash; } catch { /* the ready-made one */ } if (typeof dbotAvatarSync === 'function') setTimeout(dbotAvatarSync, 5000); }
  }
  dcUpdate();
});
// The share server's extra addresses: /n/<token>-<hash>.png, your Nabbit (the token is kept, the hash
// changes with his look, so Discord fetches the new one), and /n/<token>-<hash>.jpg, a song's cover.
function dcServe(req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return false; }
  const m = /^(?:\/nabbit|\/nabbit-dc)?\/n\/([A-Za-z0-9_-]{22})-([0-9a-f]{12})\.(png|jpg|gif)$/.exec(p);
  if (!m) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return true; }
  // .png: your Nabbit; .jpg: the cover of the song you're playing (only covers Nabbit gave Discord);
  // .gif: his badge, dancing or asleep (badge-gif.js).
  // (A GIF from an earlier run is still on disk: Discord may ask for it again.)
  const file = m[3] === 'png' ? dcAvatarFile() : m[3] === 'gif' ? (badgeGifs.get(m[2]) || path.join(app.getPath('userData'), 'badges', `${m[2]}.gif`)) : dcCovers.get(m[2]);
  if (m[1] !== dcToken() || !file || !isFile(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return true; }
  res.writeHead(200, { 'Content-Type': m[3] === 'png' ? 'image/png' : m[3] === 'gif' ? 'image/gif' : 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Length': fs.statSync(file).size });
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(file).pipe(res);
  return true;
}
app.whenReady().then(() => setTimeout(dcUpdate, 3000));

// Discord's pictures (your Nabbit, his dancing GIF, your songs' covers) on Nabbit's own Tailscale
// (Remote access): https://<this PC>.ts.net/nabbit-dc/n/…, through Funnel, whether Share links are on
// or not. A tiny server on 127.0.0.1 answers only those addresses. Without Remote access, Share links'
// address is used (when on), else the look server.
const DC_MOUNT = '/nabbit-dc';
const dcNet = { server: null, port: 0, on: false, starting: false, error: '' };
function dcBase() {
  if (dcNet.on && netReady()) return `https://${tsNet.dns}${DC_MOUNT}`;
  return shareBase();
}
function dcNetServer() {
  if (dcNet.server) return Promise.resolve(dcNet.port);
  return new Promise((resolve, reject) => {
    const srv = require('http').createServer((req, res) => {
      const t0 = Date.now();
      res.on('close', () => shareLog(`${new Date().toISOString()} ${req.method} ${String(req.url).replace(/\/n\/[A-Za-z0-9_-]{22}-/, '/n/…-')} → ${res.statusCode} ${res.writableFinished ? 'done' : 'cut off'} ${Date.now() - t0} ms · ${String(req.headers['user-agent'] || '-').slice(0, 120)}`));
      if (dcServe(req, res)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { dcNet.server = srv; dcNet.port = srv.address().port; resolve(dcNet.port); });
  });
}
// Called when Remote access connects or drops, and when the Discord settings change.
async function dcNetSync() {
  const o = dcOpts();
  const want = netReady() && o.mode !== 'off' && o.picture === 'mine';
  if (!want) {
    if (dcNet.on) { dcNet.on = false; if (tsNet.child) netSend({ cmd: 'unserve', id: 'discord' }); dcUpdate(); }
    return;
  }
  if (dcNet.on || dcNet.starting) return;
  dcNet.starting = true;
  try {
    const port = await dcNetServer();
    await netServe('discord', DC_MOUNT, port, true);
    dcNet.on = true; dcNet.error = '';
    dcUpdate();
  } catch (e) {
    dcNet.error = e.message;
    dcLog(`Couldn't put Discord's pictures on Remote access (${e.message})`);
  } finally { dcNet.starting = false; }
}

// ---------- His status badge: Discord and the stream widget (src/nabbit-badge.js, src/badge-dance.js) ----------
// Discord: an animated GIF of him dancing to the song (a loop at its tempo) or asleep (paused): at your
// Share address when Share links are on, else from Nabbit's look server (it makes the GIF from his
// little pixel grids: POST /a). The stream widget: a page for OBS on this PC only
// (http://127.0.0.1:<port>/widget), told live what he's doing and the beat.
const badgeGif = require('./badge-gif');
const badgeGifs = new Map(); // hash → GIF file (Share links), the last few
let dcBadge = null; // { hash, spec } or null (not playing anything)
let badgeSending = null;
function badgeCheck(o) {
  if (!o || typeof o !== 'object') return null;
  const w = Number(o.w), h = Number(o.h);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8 || w > 48 || h > 48) return null;
  if (!Array.isArray(o.pal) || !o.pal.length || o.pal.length > 16 || !o.pal.every((c) => /^#[0-9a-f]{6}$/i.test(c))) return null;
  if (!Array.isArray(o.frames) || !o.frames.length || o.frames.length > 24 || !Array.isArray(o.delays) || o.delays.length !== o.frames.length) return null;
  const frames = [];
  for (const f of o.frames) {
    if (typeof f !== 'string' || f.length > 4000) return null;
    const px = Buffer.from(f, 'base64');
    if (px.length !== w * h || px.some((k) => k > o.pal.length)) return null;
    frames.push(f);
  }
  const delays = o.delays.map((d) => Math.max(2, Math.min(500, Math.round(Number(d) || 10))));
  return { w, h, pal: o.pal.map((c) => c.toLowerCase()), frames, delays };
}
function badgeUrl() {
  if (!dcBadge) return null;
  const b = dcBase();
  if (b) {
    if (!badgeGifs.has(dcBadge.hash)) {
      try {
        const f = path.join(app.getPath('userData'), 'badges', `${dcBadge.hash}.gif`);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const sp = dcBadge.spec;
        if (!isFile(f)) fs.writeFileSync(f, badgeGif.encode({ w: sp.w, h: sp.h, pal: sp.pal, frames: sp.frames.map((x) => Buffer.from(x, 'base64')), delays: sp.delays, scale: 5 }));
        badgeGifs.set(dcBadge.hash, f);
        if (badgeGifs.size > 12) { const [k, old] = badgeGifs.entries().next().value; badgeGifs.delete(k); fs.promises.rm(old, { force: true }).catch(() => {}); }
      } catch (e) { console.warn('Badge GIF:', e.message); return null; }
    }
    return `${b}/n/${dcToken()}-${dcBadge.hash}.gif`;
  }
  const server = lookServer();
  if (!server) return null;
  const k = `${server}|${dcBadge.hash}`;
  const kept = readSettings().discordBadgeUrls || {};
  if (kept[k]) return kept[k];
  if (!badgeSending) {
    const want = dcBadge;
    badgeSending = (async () => {
      const r = await net.fetch(`${server}/a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(want.spec), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !/^https:\/\//.test(j.url || '')) throw new Error(j.error || `The look server answered ${r.status}`);
      const all = Object.entries({ ...(readSettings().discordBadgeUrls || {}), [`${server}|${want.hash}`]: j.url }).slice(-200);
      writeSettings({ discordBadgeUrls: Object.fromEntries(all) });
      dcUpdate();
    })().catch((e) => { console.warn('Discord badge:', e.message); dcLog(`Couldn't put your dancing Nabbit online, so Discord shows him still (${e.message})`); }).finally(() => { badgeSending = null; });
  }
  return null; // his still picture meanwhile
}
// What the window needs to make (nabbit-badge.js asks now and then): the Discord GIF only when Discord
// shows your Nabbit, the widget's live state only while a widget page is open.
ipcMain.handle('badge-wanted', () => ({ discord: dcOpts().mode !== 'off' && dcOpts().picture === 'mine', obs: obsOn() && obsClients.size > 0 }));
ipcMain.handle('badge-discord', (_e, o) => {
  const spec = o ? badgeCheck(o) : null;
  const hash = spec ? crypto.createHash('sha1').update(JSON.stringify(spec)).digest('hex').slice(0, 12) : '';
  if ((dcBadge && dcBadge.hash) === (hash || undefined)) return true;
  dcBadge = spec ? { hash, spec } : null;
  dcUpdate();
  return true;
});
// The stream widget.
let obsState = { kind: null, style: 'groove', poses: null, pet: null, beat: null, song: null };
const obsClients = new Set();
let obsServer = null;
const obsPort = () => { const p = Number(readSettings().obsPort); return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : 41337; };
const obsOn = () => readSettings().obsWidget === true;
function obsPush(full) {
  const data = `data: ${JSON.stringify(full ? obsState : { ...obsState, poses: undefined, pet: undefined })}\n\n`;
  for (const res of obsClients) { try { res.write(data); } catch { obsClients.delete(res); } }
}
ipcMain.handle('badge-obs', (_e, o = {}) => {
  if (!o || typeof o !== 'object') return false;
  const keep = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '');
  obsState.kind = ['dance', 'sleep'].includes(o.kind) ? o.kind : null;
  obsState.style = keep(o.style, 20) || 'groove';
  obsState.beat = o.beat && Number(o.beat.period) > 100 && Number(o.beat.period) < 3000 ? { at: Number(o.beat.at) || Date.now(), period: Number(o.beat.period) } : null;
  obsState.song = o.song && o.song.title ? { title: keep(o.song.title), artist: keep(o.song.artist) } : null;
  let full = false;
  if (o.poses && typeof o.poses === 'object') {
    const ok = Object.fromEntries(Object.entries(o.poses).filter(([k, v]) => /^[a-z]+$/.test(k) && typeof v === 'string' && /^data:image\/png;base64,/.test(v) && v.length < 200000).slice(0, 10));
    obsState.poses = ok;
    full = true;
  }
  if ('pet' in o) {
    const pt = o.pet;
    obsState.pet = pt && typeof pt.a === 'string' && typeof pt.b === 'string' && /^data:image\/png;base64,/.test(pt.a) && pt.a.length < 50000 && pt.b.length < 50000
      ? { a: pt.a, b: pt.b, move: keep(pt.move, 10), faces: Number(pt.faces) || 0 } : null;
    full = true;
  }
  obsPush(full);
  return true;
});
function obsWidgetHtml() { return fs.readFileSync(path.join(__dirname, 'src', 'stream-widget.html'), 'utf8'); }
function obsStart() {
  if (obsServer || !obsOn()) return;
  const http = require('http');
  obsServer = http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400); res.end(); return; }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    const sec = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    if (u.pathname === '/' || u.pathname === '/widget') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...sec, 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'" });
      res.end(obsWidgetHtml());
    } else if (u.pathname === '/badge-dance.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ...sec });
      res.end(fs.readFileSync(path.join(__dirname, 'src', 'badge-dance.js')));
    } else if (u.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...sec, Connection: 'keep-alive' });
      res.write(`retry: 2000\ndata: ${JSON.stringify(obsState)}\n\n`);
      obsClients.add(res);
      req.on('close', () => obsClients.delete(res));
    } else { res.writeHead(404, sec); res.end('Not found'); }
  });
  obsServer.on('error', (e) => { console.warn('Stream widget:', e.message); obsServer = null; obsError = e.code === 'EADDRINUSE' ? `Port ${obsPort()} is taken by another program: pick another.` : e.message; settingsChanged(); });
  obsError = '';
  obsServer.listen(obsPort(), '127.0.0.1');
}
let obsError = '';
function obsStop() { if (!obsServer) return; for (const r of obsClients) { try { r.end(); } catch { /* gone */ } } obsClients.clear(); obsServer.close(); obsServer = null; }
setInterval(() => { for (const r of obsClients) { try { r.write(': ping\n\n'); } catch { obsClients.delete(r); } } }, 20000).unref();
app.whenReady().then(() => obsStart());
// Nabbit's sound ahead of other programs when the PC is busy (fewer crackles and dropouts): the window's
// process (where the sound is worked out) and Chromium's audio service, one step above normal.
// Checked now and then (they can restart).
function audioPriority() {
  try {
    const os = require('os');
    const want = os.constants.priority.PRIORITY_ABOVE_NORMAL;
    const pids = [];
    if (win && !win.isDestroyed()) pids.push(win.webContents.getOSProcessId());
    for (const m of app.getAppMetrics()) if (m.type === 'Utility' && /audio/i.test(m.name || m.serviceName || '')) pids.push(m.pid);
    for (const pid of pids) { try { if (os.getPriority(pid) !== want) os.setPriority(pid, want); } catch { /* not allowed: as it is */ } }
  } catch { /* as it is */ }
}
app.whenReady().then(() => { setTimeout(audioPriority, 5000); setInterval(audioPriority, 60000).unref(); });

function shareNotify() { if (win && !win.isDestroyed()) win.webContents.send('share-status', shareStatus()); dcUpdate(); }
function shareServer() {
  if (share.server) return Promise.resolve(share.port);
  return new Promise((resolve, reject) => {
    const handle = shareLib.handler({
      getList: shareList, base: shareBase, fs, thumb: shareThumb, prefix: SHARE_MOUNT,
      onView: (t) => { const x = shareList().find((y) => y.token === t); if (x) { x.views++; shareSave(); shareNotify(); } },
    });
    // Every request in userData/share-log.txt (who asked for what, and the answer): shows what Discord
    // fetched when an embed doesn't appear. Kept short.
    const srv = require('http').createServer((req, res) => {
      const t0 = Date.now(), sock = req.socket, w0 = sock ? sock.bytesWritten : 0;
      res.on('close', () => {
        const ms = Date.now() - t0, bytes = sock ? Math.max(0, sock.bytesWritten - w0) : 0;
        const mb = bytes >= 1e6 ? ` ${(bytes / 1e6).toFixed(1)} MB${ms > 50 ? ` at ${((bytes / 1e6) / (ms / 1000)).toFixed(1)} MB/s` : ''}` : bytes ? ` ${Math.round(bytes / 1e3)} KB` : '';
        shareLog(`${new Date().toISOString()} ${req.method} ${String(req.url).replace(/\/v\/[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*/, (m) => `${m.slice(0, 11)}…`).replace(/\/n\/[A-Za-z0-9_-]{22}-/, '/n/…-')} ${req.headers.range || '-'} → ${res.statusCode} ${res.writableFinished ? 'done' : 'cut off'}${mb} ${ms} ms · ${String(req.headers['user-agent'] || '-').slice(0, 120)}`);
        // Discord's whole-file downloads show how fast your upload reaches it: kept (averaged) to size
        // the lighter copies.
        // A download Discord gave up on counts too: what got through in that time is the speed.
        // (The clean link's /v/<token>.mp4 counts too.) Kept as the last few; the copies are sized from
        // the slow end of them (shareLib.slowSpeed), as the speed swings a lot through the Funnel.
        if (shareLib.isDiscordBot(req.headers['user-agent']) && /\/v\/[A-Za-z0-9_-]+(?:\/video)?\.[a-z0-9]+(?:\?|$)/.test(req.url) && ((res.writableFinished && bytes > 2e6 && ms > 200) || (!res.writableFinished && bytes > 5e5 && ms > 1000))) {
          const bps = bytes / (ms / 1000);
          const samples = [...(readSettings().shareUpSamples || []), Math.round(bps)].slice(-8);
          writeSettings({ shareUpSamples: samples, shareUpBps: shareLib.slowSpeed(samples) });
          shareNotify();
        }
      });
      if (dcServe(req, res)) return; // your Nabbit and covers, for Discord (logged too)
      handle(req, res);
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { share.server = srv; share.port = srv.address().port; resolve(share.port); });
  });
}
function setShare(patch) { Object.assign(share, patch); shareNotify(); }
async function shareStart() {
  if (share.child || share.via || share.state === 'starting') return;
  setShare({ state: 'starting', error: '', enableUrl: '' });
  // Nabbit's own Tailscale (Remote access), when it's connected: no Tailscale app needed.
  if (netReady()) {
    let port;
    try { port = await shareServer(); } catch (e) { return setShare({ state: 'error', error: `Couldn't start the share server: ${e.message}` }); }
    try {
      await netServe('share', SHARE_MOUNT, port, true);
      share.host = tsNet.dns;
      return setShare({ state: 'on', via: 'net', enableUrl: '' });
    } catch (e) {
      if (e.enable) return setShare({ state: 'needs-enable', enableUrl: e.enable, error: e.message, via: '' });
      return setShare({ state: 'error', error: e.message, via: '' });
    }
  }
  // Turned on but still signing in / connecting: it comes up when that's done (netEvent).
  if (readSettings().netOn && tsNet.child && netHelperPath()) return setShare({ state: tsNet.state === 'NeedsLogin' ? 'signed-out' : 'starting' });
  let st;
  try { st = shareLib.tailscaleState(await tsRun(['status', '--json'])); }
  catch (e) {
    if (e.code === 'ENOENT') return setShare({ state: 'missing' });
    st = shareLib.tailscaleState(e.out || '');
  }
  if (st.state === 'NeedsLogin' || st.state === 'NoState' || st.state === 'Stopped') return setShare({ state: 'signed-out' });
  if (st.state !== 'Running' || !st.host) return setShare({ state: 'error', error: "Tailscale isn't running. Open Tailscale and sign in, then try again." });
  let port;
  try { port = await shareServer(); } catch (e) { return setShare({ state: 'error', error: `Couldn't start the share server: ${e.message}` }); }
  share.host = st.host;
  share.out = '';
  // In the foreground: the Funnel stays up while this runs and goes when it stops.
  const child = spawn(tailscaleExe(), ['funnel', '--https=443', `--set-path=${SHARE_MOUNT}`, `http://127.0.0.1:${port}`], { windowsHide: true });
  share.child = child;
  const onOut = (d) => {
    share.out = (share.out + d).slice(-6000);
    const u = shareLib.enableUrl(share.out);
    if (u && share.state !== 'on' && !/Available on the internet/i.test(share.out)) setShare({ state: 'needs-enable', enableUrl: u });
    if (/Available on the internet|Press Ctrl\+C/i.test(share.out) && share.state !== 'on') setShare({ state: 'on', enableUrl: '' });
  };
  child.stdout.on('data', onOut);
  child.stderr.on('data', onOut);
  child.on('error', (e) => { if (share.child === child) { share.child = null; setShare({ state: e.code === 'ENOENT' ? 'missing' : 'error', error: e.message }); } });
  child.on('close', () => {
    if (share.child !== child) return;
    share.child = null;
    const last = share.out.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
    setShare({ state: 'error', error: last || 'Tailscale Funnel stopped.' });
  });
  // Older CLIs print nothing in particular: still running after a few seconds counts as on.
  setTimeout(() => { if (share.child === child && share.state === 'starting') setShare({ state: 'on' }); }, 6000);
}
function shareStop() {
  const c = share.child;
  share.child = null;
  if (c) { try { c.kill(); } catch { /* gone */ } }
  if (share.via === 'net') netSend({ cmd: 'unserve', id: 'share' });
  share.via = '';
  setShare({ state: 'off', enableUrl: '', error: '' });
}
app.whenReady().then(() => {
  if (readSettings().shareOn) shareStart();
  // Discord copies whose links have gone (ended while Nabbit was closed).
  const keep = new Set(shareList().flatMap((x) => [`${x.token}.mp4`, `${x.token}.embed.mp4`]));
  fs.readdir(shareFilesDir(), (err, names) => { if (!err) for (const n of names) if (!keep.has(n)) fs.rm(path.join(shareFilesDir(), n), { force: true }, () => {}); });
});
app.on('will-quit', () => { if (share.child) { try { share.child.kill(); } catch { /* gone */ } } });
ipcMain.handle('share-status', () => shareStatus());
ipcMain.handle('share-set', async (_e, o = {}) => {
  if (o.hours !== undefined) writeSettings({ shareHours: Math.max(0, Math.min(24 * 30, Number(o.hours) || 0)) });
  if (o.embed !== undefined) writeSettings({ shareEmbed: !!o.embed });
  if (o.style !== undefined) writeSettings({ shareStyle: o.style === 'page' ? 'page' : 'clean' });
  if (o.on !== undefined) {
    writeSettings({ shareOn: !!o.on });
    if (o.on) await shareStart(); else shareStop();
  }
  if (o.retry) { shareStop(); writeSettings({ shareOn: true }); await shareStart(); }
  return shareStatus();
});
ipcMain.handle('share-enable', () => { if (share.enableUrl) shell.openExternal(share.enableUrl); });
// Get Tailscale: on Windows, the current installer straight away (its name from Tailscale's package
// list); else, or if that can't be read, the download page.
ipcMain.handle('share-get-tailscale', async () => {
  if (process.platform === 'win32') {
    try {
      const j = await (await net.fetch('https://pkgs.tailscale.com/stable/?mode=json', { signal: AbortSignal.timeout(8000) })).json();
      const exe = (j.Exes || []).find((x) => /^tailscale-setup-[\d.]+\.exe$/.test(x));
      if (exe) { shell.openExternal(`https://pkgs.tailscale.com/stable/${exe}`); return 'installer'; }
    } catch { /* the page instead */ }
  }
  shell.openExternal('https://tailscale.com/download');
  return 'page';
});
// Waiting for Tailscale to be installed or signed in: tried again every 10 seconds while sharing is on.
setInterval(() => { if (readSettings().shareOn && !share.child && ['missing', 'signed-out'].includes(share.state)) shareStart(); }, 10000);
// Resolves when the Funnel is up (true) or after ms (false).
function shareReady(ms = 20000) {
  if (share.state === 'on') return Promise.resolve(true);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (share.state === 'on' || Date.now() - t0 > ms || ['missing', 'signed-out', 'error', 'off'].includes(share.state)) { clearInterval(iv); resolve(share.state === 'on'); }
    }, 250);
  });
}
// Discord copies (share.js discordFix): userData/share-files/<token>.mp4, gone with their link.
const shareFilesDir = () => path.join(app.getPath('userData'), 'share-files');
function shareDropFiles(before, after) {
  const keep = new Set(after.map((x) => x.token));
  for (const x of before) {
    if (keep.has(x.token)) continue;
    if (x.fixed) fs.rm(path.join(shareFilesDir(), `${x.token}.mp4`), { force: true }, () => {});
    if (x.embed) fs.rm(path.join(shareFilesDir(), `${x.token}.embed.mp4`), { force: true }, () => {});
    if (x.player) fs.rm(path.join(shareFilesDir(), `${x.token}.player.mp4`), { force: true }, () => {});
    fs.rm(path.join(app.getPath('userData'), 'share-thumbs', `${x.token}.jpg`), { force: true }, () => {});
  }
}
function shareFix(file, out, kind, duration, onPct, plan) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const child = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', file, ...shareLib.fixArgs(kind, plan), '-progress', 'pipe:1', out], { windowsHide: true });
    let err = '';
    child.stdout.on('data', (d) => {
      const m = /out_time_(?:us|ms)=(\d+)/.exec(String(d).split('\n').reverse().join('\n'));
      if (m && duration) onPct(Math.min(99, Math.round((Number(m[1]) / 1e6 / duration) * 100)));
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 && (out === '-' || isFile(out)) ? resolve(out)
      : (out !== '-' && fs.rm(out, { force: true }, () => {}), reject(new Error(err.trim().split(/\r?\n/).pop() || `ffmpeg ${code}`)))));
  });
}
// Discord's lighter copy: two passes, then checked; over its size, done again at a lower bitrate (up to
// three tries). { file } or { tooLong } (even the lowest quality won't fit) or { tooBig }.
async function shareEmbedCopy(src, out, duration, srcHeight, target, say) {
  let plan = shareLib.embedPlan(duration, target, srcHeight);
  if (!plan) return { tooLong: true };
  const log = path.join(app.getPath('temp'), `nabbit-pass-${process.pid}-${Date.now()}`);
  const clean = () => { for (const ext of ['-0.log', '-0.log.mbtree', '-0.log.temp', '-0.log.mbtree.temp']) fs.rm(log + ext, { force: true }, () => {}); };
  try {
    for (let n = 0; n < 3 && plan; n++) {
      const span = (a, b) => (pct) => say(Math.round(a + ((b - a) * pct) / 100));
      const lo = n === 0 ? 0 : 50 + n * 15, mid = n === 0 ? 40 : lo + 6, hi = n === 0 ? 92 : lo + 14;
      await shareFix(src, '-', 'embed', duration, span(lo, mid), { ...plan, pass: 1, log });
      await shareFix(src, out, 'embed', duration, span(mid, hi), { ...plan, pass: 2, log });
      const size = fs.statSync(out).size;
      if (size <= target) return { file: out, size };
      plan = shareLib.embedRetry(plan, size, target);
    }
    fs.rm(out, { force: true }, () => {});
    return plan ? { tooBig: true } : { tooLong: true };
  } finally { clean(); }
}
// A new link for a file (Recent, Explorer, a drop or the picker): copied to the clipboard once the
// Funnel is up. Videos that wouldn't play inside Discord get an MP4 copy first (progress: 'share-progress').
async function shareCreate(file, hours) {
  if (typeof file !== 'string' || !isFile(file)) throw new Error('File not found.');
  if (!SHARE_EXTS.has(shareLib.extOf(file))) throw new Error('Only videos and audio files can be shared.');
  let info = {};
  try { info = await probeMedia(file); } catch { /* the page still works */ }
  if (!readSettings().shareOn) writeSettings({ shareOn: true });
  if (!share.child && share.state !== 'on') shareStart();
  const h = hours === undefined ? readSettings().shareHours ?? 24 : Number(hours) || 0;
  const token = shareLib.newToken(), name = path.basename(file);
  // MP4 / MOV with the index at the end: a quick copy with it first (Discord measures the video in 10 s).
  let moovLate = false;
  if (['mp4', 'm4v', 'mov'].includes(shareLib.extOf(file))) {
    try {
      const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size;
      try { moovLate = shareLib.moovAfterData((o, n) => { const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, o); return b.subarray(0, got); }, size); } finally { fs.closeSync(fd); }
    } catch { /* leave it */ }
  }
  const kind = shareLib.discordFix(file, info, { moovLate });
  let served = file, fixedNote = '';
  if (kind === 'remux' || kind === 'audio' || kind === 'encode') {
    const say = (pct) => { if (win && !win.isDestroyed()) win.webContents.send('share-progress', { name, pct, kind }); };
    say(0);
    try { served = await shareFix(file, path.join(shareFilesDir(), `${token}.mp4`), kind, info.duration || 0, say); fixedNote = kind; }
    catch (e) { fixedNote = `failed: ${e.message}`; }
    say(100);
  }
  // Too big to reach Discord in time at your upload speed: a lighter copy, for Discord's player only.
  let embed = '';
  const target = shareLib.embedTarget(readSettings().shareUpBps);
  let servedSize = 0;
  try { servedSize = fs.statSync(served).size; } catch { /* none */ }
  let embedNote = '';
  if (kind !== 'skip' && readSettings().shareEmbed !== false && servedSize > target && info.duration > 0) {
    const say = (pct) => { if (win && !win.isDestroyed()) win.webContents.send('share-progress', { name, pct: Math.min(99, pct), kind: 'embed' }); };
    say(0);
    try {
      const e = await shareEmbedCopy(served, path.join(shareFilesDir(), `${token}.embed.mp4`), info.duration, info.height || 1080, target, say);
      if (e.file) embed = e.file; else embedNote = e.tooLong ? 'too-long' : 'too-big';
    } catch (err) { embedNote = `failed: ${err.message}`; }
    say(100);
  }
  // Over what Discord's media proxy can cache (about 100 MB, so 80): a copy for the player in Discord
  // (75 MB, good quality), else it shows the player and then won't play.
  let player = '';
  if (kind !== 'skip' && readSettings().shareEmbed !== false && servedSize > shareLib.PROXY_LIMIT && info.duration > 0) {
    const say = (pct) => { if (win && !win.isDestroyed()) win.webContents.send('share-progress', { name, pct: Math.min(99, pct), kind: 'player' }); };
    say(0);
    try {
      const e = await shareEmbedCopy(served, path.join(shareFilesDir(), `${token}.player.mp4`), info.duration, info.height || 1080, shareLib.PLAYER_TARGET, say);
      if (e.file) player = e.file;
    } catch { /* Discord gets the lighter copy to play */ }
    say(100);
  }
  const r = shareLib.create(shareList(), served, { token, hours: h, width: info.width || 0, height: info.height || 0, duration: info.duration || 0, source: served === file ? '' : file });
  if (embed) r.share.embed = embed;
  if (player) r.share.player = player;
  shares = r.list;
  shareSave();
  shareThumb(r.share).catch(() => {});
  shareNotify();
  const ready = await shareReady();
  const url = ready ? shareLib.linkOf(r.share, shareBase(), shareStyle()) : '';
  if (url) clipCopy(url);
  shareNotify();
  return { token, url, copied: !!url, embeds: shareLib.embeds(served), fixed: fixedNote, embed: !!embed, embedNote, target, state: share.state, name };
}
ipcMain.handle('share-create', (_e, file, hours) => shareCreate(file, hours));
ipcMain.handle('share-pick', async (_e, hours) => {
  const r = await dialog.showOpenDialog(win, { title: 'Share a video', properties: ['openFile'], filters: [{ name: 'Videos and audio', extensions: [...SHARE_EXTS] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return shareCreate(r.filePaths[0], hours);
});
ipcMain.handle('share-copy', (_e, token, style) => {
  const base = shareBase(), x = shareList().find((y) => y.token === token);
  if (!base || !x) return false;
  clipCopy(shareLib.linkOf(x, base, style === 'page' || style === 'clean' ? style : shareStyle()));
  return true;
});
ipcMain.handle('share-revoke', (_e, token) => {
  const before = shareList();
  shares = shareLib.revoke(before, String(token));
  shareDropFiles(before, shares);
  shareSave();
  return shareStatus();
});
// Links that ran out drop off the list (checked every minute).
setInterval(() => {
  if (!shares) return;
  const before = shares;
  shares = shareLib.normalize(shares);
  if (shares.length !== before.length) { shareDropFiles(before, shares); shareSave(); shareNotify(); }
}, 60000);

// ---------- Last.fm (Player mode: now playing, scrobbles, ♥) ----------
// Your own Last.fm API account's key and shared secret, and the session from signing in; the secret and
// the session are encrypted with Windows' account protection (safeStorage).
// (Every saved secret, the same way: Last.fm, Soulseek, SoundCloud, Spotify, your own server.)
// Electron's encryption answers with promises now (the old instant calls go in Electron 46), so the
// saved secrets are opened once at startup (secretsWarm) and kept in memory; dec() reads from there.
const secretPlain = new Map(); // saved (base64) -> plain text
let secretAvail = null;
const secretOk = () => (secretAvail = secretAvail || Promise.resolve().then(() => safeStorage.isAsyncEncryptionAvailable()).catch(() => false));
async function secretOpen(b) {
  if (!b) return '';
  if (secretPlain.has(b)) return secretPlain.get(b);
  let s = '';
  try { s = (await secretOk()) ? String((await safeStorage.decryptStringAsync(Buffer.from(b, 'base64'))).result || '') : Buffer.from(b, 'base64').toString('utf8'); } catch { s = ''; }
  secretPlain.set(b, s);
  return s;
}
async function enc(s) {
  if (!s) return '';
  const b = ((await secretOk()) ? await safeStorage.encryptStringAsync(String(s)) : Buffer.from(String(s), 'utf8')).toString('base64');
  secretPlain.set(b, String(s));
  return b;
}
// (Not opened yet: opened now for next time.)
const dec = (b) => { if (!b) return ''; if (secretPlain.has(b)) return secretPlain.get(b); secretOpen(b); return ''; };
function secretsWarm() {
  try { return secretsWarm1(); } catch { return Promise.resolve(); } // (never holds the window back)
}
function secretsWarm1() {
  const s = readSettings(), a = accountsRead();
  const saved = [s.lastfmSecret, s.lastfmSk, s.slskPass, s.lyrTrKey, s.dbotToken, s.sidKey_audd, s.sidKey_acr, s.sidKey_audiotag, s.sidSecret, (a.soundcloud || {}).token, (a.server || {}).pass, (a.server || {}).key, (a.spotify || {}).refresh].filter(Boolean);
  return Promise.race([Promise.all(saved.map(secretOpen)), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
}
let lastfm = null;
function getLastfm() {
  if (lastfm) return lastfm;
  lastfm = require('./lastfm').createLastfm({
    fetch: (url, opts) => net.fetch(url, { ...opts, signal: AbortSignal.timeout(15000) }),
    getKeys: () => { const s = readSettings(); return { key: s.lastfmKey || '', secret: dec(s.lastfmSecret), sk: dec(s.lastfmSk), user: s.lastfmUser || '' }; },
    setSession: async (sk, user) => { writeSettings({ lastfmSk: await enc(sk), lastfmUser: user || '' }); lastfmNotify(); },
    queueFile: path.join(app.getPath('userData'), 'lastfm-queue.json'),
    openUrl: (u) => shell.openExternal(u),
  });
  return lastfm;
}
function lastfmStatus() {
  const s = readSettings();
  const lf = getLastfm();
  return { key: s.lastfmKey || '', hasSecret: !!s.lastfmSecret, user: dec(s.lastfmSk) ? s.lastfmUser || '' : '', on: s.lastfmOn !== false, love: s.lastfmLove !== false, pending: lf.pendingCount(), connecting: lf.connecting(),
    loveSync: s.lastfmLoveSync !== false, loveSyncInfo: lfLoveInfo };
}
function lastfmNotify() { if (win && !win.isDestroyed()) win.webContents.send('lastfm-status', lastfmStatus()); }
ipcMain.handle('lastfm-status', () => lastfmStatus());
ipcMain.handle('lastfm-keys', async (_e, key, secret) => {
  const k = String(key || '').trim(), sc = String(secret || '').trim();
  if (k && !/^[0-9a-f]{32}$/i.test(k)) throw new Error('The API key is 32 letters and digits.');
  if (sc && !/^[0-9a-f]{32}$/i.test(sc)) throw new Error('The shared secret is 32 letters and digits.');
  const patch = { lastfmKey: k };
  if (sc) patch.lastfmSecret = await enc(sc);
  if (!k) { patch.lastfmSecret = ''; patch.lastfmSk = ''; patch.lastfmUser = ''; }
  writeSettings(patch);
  return lastfmStatus();
});
ipcMain.handle('lastfm-connect', async () => {
  const p = getLastfm().connect();
  lastfmNotify();
  try { await p; } finally { lastfmNotify(); }
  setTimeout(() => lfLoveSync().catch(() => {}), 2000); // signed in: your loves, both ways
  return lastfmStatus();
});
ipcMain.handle('lastfm-cancel', () => { getLastfm().cancelConnect(); return lastfmStatus(); });
ipcMain.handle('lastfm-disconnect', () => { writeSettings({ lastfmSk: '', lastfmUser: '' }); return lastfmStatus(); });
ipcMain.handle('lastfm-set', (_e, o = {}) => {
  const patch = {};
  if ('on' in o) patch.lastfmOn = !!o.on;
  if ('love' in o) patch.lastfmLove = !!o.love;
  if ('loveSync' in o) patch.lastfmLoveSync = !!o.loveSync;
  writeSettings(patch);
  if (patch.lastfmLoveSync) setTimeout(() => lfLoveSync().catch(() => {}), 500);
  return lastfmStatus();
});
// From the player: only while scrobbling is on (and ♥ only with "Send loves").
const lfTrack = (t) => (t && typeof t === 'object' ? { title: String(t.title || ''), artist: String(t.artist || ''), albumArtist: String(t.albumArtist || ''), album: String(t.album || ''), duration: Number(t.duration) || 0 } : null);
ipcMain.handle('lastfm-now', (_e, t) => (readSettings().lastfmOn !== false ? getLastfm().nowPlaying(lfTrack(t) || {}) : false));
ipcMain.handle('lastfm-scrobble', (_e, t, ts) => {
  if (readSettings().lastfmOn === false) return false;
  const ok = getLastfm().scrobble(lfTrack(t) || {}, Number(ts));
  setTimeout(lastfmNotify, 3000);
  if (ok) lfsAddPlay(lfTrack(t), Number(ts)); // in your stats (and the plays in Local Files) right away
  return ok;
});
ipcMain.handle('lastfm-love', (_e, t, on) => (readSettings().lastfmOn !== false && readSettings().lastfmLove !== false ? getLastfm().love(lfTrack(t) || {}, !!on) : false));
app.whenReady().then(() => setTimeout(() => { try { getLastfm().flush(); } catch { /* later */ } }, 15000)); // plays waiting from last time

// yt-dlp keeps up with YouTube by updating often; the copy in an installer goes stale. Once a day, a
// minute after start, the bundled yt-dlp updates itself (quietly; a failure is tried again next day).
// A yt-dlp.pin file beside it holds it at the version it is (no updates) until the file is deleted.
// With a way back (ytdlp-guard.js): the copy in use is kept first (yt-dlp.prev.exe); song lookups are
// timed, and a new version clearly slower than the old (or failing where it worked) is swapped back
// out after its first few lookups — kept as yt-dlp-latest.exe — and updates wait a few days.
const ytGuard = require('./ytdlp-guard');
const ytGuardFile = () => path.join(app.getPath('userData'), 'yt-dlp-guard.json');
let ytGuardState = null;
const ytGuardGet = () => { if (!ytGuardState) { try { ytGuardState = ytGuard.clean(JSON.parse(fs.readFileSync(ytGuardFile(), 'utf8'))); } catch { ytGuardState = ytGuard.clean(null); } } return ytGuardState; };
const ytGuardSet = (st) => { ytGuardState = st; try { fs.writeFileSync(ytGuardFile(), JSON.stringify(st)); } catch { /* next time */ } };
const ytExeId = (exe) => { try { const st = fs.statSync(exe); return `${st.size}:${Math.round(st.mtimeMs)}`; } catch { return ''; } };
const ytPinned = (exe) => isFile(path.join(path.dirname(exe), 'yt-dlp.pin'));
function ytDlpSelfUpdate() {
  const exe = bundled('bin', isWin ? 'yt-dlp.exe' : 'yt-dlp');
  if (!exe) return;
  if (ytPinned(exe)) return;
  if (ytUnpackedOn()) { ytUnpackedUpdate(); return; } // (the unpacked build is the one in use: it's updated instead)
  if (!ytGuard.mayUpdate(ytGuardGet())) return; // judging a new one, or holding off after going back
  const stamp = path.join(app.getPath('userData'), 'yt-dlp-updated.txt');
  let last = 0;
  try { last = Number(fs.readFileSync(stamp, 'utf8')) || 0; } catch { /* never */ }
  if (Date.now() - last < 20 * 3600 * 1000) return;
  const prev = path.join(path.dirname(exe), isWin ? 'yt-dlp.prev.exe' : 'yt-dlp.prev');
  const before = ytExeId(exe);
  try { fs.copyFileSync(exe, prev); } catch { return; } // no way back: not now
  execFile(exe, ['-U'], { windowsHide: true, timeout: 120000 }, (err) => {
    if (err) return;
    try { fs.writeFileSync(stamp, String(Date.now())); } catch { /* next time */ }
    const after = ytExeId(exe);
    if (after && after !== before) {
      // Make sure the old one's times are noted under its own name, then judge the new one.
      const st = ytGuardGet();
      ytGuardSet(ytGuard.updated(st.id === before ? st : { ...st, id: before }, after));
    } else { try { fs.rmSync(prev, { force: true }); } catch { /* fine */ } } // already the newest
  });
}
// A song lookup's time (or failure), for judging a new yt-dlp; a clearly worse one is swapped back out.
let ytSwapTimer = null;
function ytDlpTimed(ms, ok) {
  const exe = bundled('bin', isWin ? 'yt-dlp.exe' : 'yt-dlp');
  if (!exe && !ytUnpackedExe()) return; // (timed while pinned too: the times to compare an update with later)
  const st = ytGuard.record(ytGuardGet(), ytCurrentId(), ms, ok);
  ytGuardSet(st);
  if (!st.trial) return;
  const verdict = ytGuard.judge(st);
  if (verdict === 'keep') ytGuardSet({ ...st, trial: false });
  else if (verdict === 'rollback') ytRollback(exe);
}
function ytRollback(exe) {
  clearTimeout(ytSwapTimer);
  if (ytUnpackedExe() || ytGuardGet().id.startsWith('u:') || String((ytGuardGet().prev || {}).id || '').startsWith('u:')) { ytUnpackedRollback(); return; }
  if (!exe) return;
  const dir = path.dirname(exe), prev = path.join(dir, isWin ? 'yt-dlp.prev.exe' : 'yt-dlp.prev');
  if (!isFile(prev)) { ytGuardSet({ ...ytGuardGet(), trial: false }); return; } // nothing to go back to
  try {
    fs.copyFileSync(exe, path.join(dir, isWin ? 'yt-dlp-latest.exe' : 'yt-dlp-latest'));
    fs.copyFileSync(prev, exe); // fails while a yt-dlp is running: tried again in a bit
  } catch { ytSwapTimer = setTimeout(() => ytRollback(exe), 20000); return; }
  const st = ytGuard.rolledBack(ytGuardGet());
  ytGuardSet({ ...st, id: ytExeId(exe) });
  const r = st.rolledBack || {};
  console.warn(`yt-dlp: the new version was slower (${Math.round(r.msNew)} ms vs ${Math.round(r.msOld)} ms a lookup) — back to the previous one for ${ytGuard.HOLD_DAYS} days.`);
  if (Notification.isSupported()) new Notification({ title: 'Nabbit went back to the previous yt-dlp', body: `The update was slower at looking songs up, so the version before it is back. Updates try again in ${ytGuard.HOLD_DAYS} days.`, silent: true }).show();
}
app.whenReady().then(() => setTimeout(ytDlpSelfUpdate, 60000));

// ---------- yt-dlp unpacked (Windows) ----------
// yt-dlp.exe is one file that unpacks itself into a temporary folder each time it runs, a second or more
// before it does anything: every song looked up pays it. yt-dlp's own unpacked build (yt-dlp_win.zip on
// its releases) starts straight away. Fetched from yt-dlp's GitHub releases (checked against the
// release's SHA2-256SUMS), unpacked into <userData>\yt-dlp\<version>\, tried (--version) and then
// used; a newer release fetched the same way once a day. Judged like an update (ytdlp-guard.js): clearly
// slower or failing → back to the one before (the previous version, or bin's yt-dlp.exe). Not with
// yt-dlp.pin in bin (a version kept on purpose), nor with Settings → ytUnpacked false.
const ytUnpackedRoot = () => path.join(app.getPath('userData'), 'yt-dlp');
const ytUnpackedFile = () => path.join(ytUnpackedRoot(), 'current.json');
let ytUnpackedState = null;
function ytUnpackedGet() {
  if (!ytUnpackedState) { try { ytUnpackedState = JSON.parse(fs.readFileSync(ytUnpackedFile(), 'utf8')) || {}; } catch { ytUnpackedState = {}; } }
  return ytUnpackedState;
}
function ytUnpackedSet(st) { ytUnpackedState = st; try { fs.mkdirSync(ytUnpackedRoot(), { recursive: true }); fs.writeFileSync(ytUnpackedFile(), JSON.stringify(st)); } catch { /* next time */ } }
const ytUnpackedOn = () => {
  if (!isWin || readSettings().ytUnpacked === false) return false;
  const exe = bundled('bin', 'yt-dlp.exe');
  return !(exe && ytPinned(exe));
};
const ytVerOk = (v) => /^[\w.@-]{4,40}$/.test(String(v || ''));
function ytUnpackedExe() {
  if (!ytUnpackedOn()) return null;
  const v = ytUnpackedGet().current;
  if (!ytVerOk(v)) return null;
  const exe = path.join(ytUnpackedRoot(), v, 'yt-dlp.exe');
  return isFile(exe) ? exe : null;
}
// The version in use, for the guard: the unpacked build's release, else bin's file.
function ytCurrentId() {
  const u = ytUnpackedExe();
  if (u) return `u:${ytUnpackedGet().current}`;
  const exe = bundled('bin', isWin ? 'yt-dlp.exe' : 'yt-dlp');
  return exe ? ytExeId(exe) : '';
}
let ytUnpackedBusy = false;
async function ytUnpackedUpdate(force = false) {
  if (ytUnpackedBusy || !ytUnpackedOn() || !ytGuard.mayUpdate(ytGuardGet())) return;
  const st0 = ytUnpackedGet();
  if (!force && st0.checkedAt && Date.now() - st0.checkedAt < 20 * 3600e3 && ytUnpackedExe()) return;
  ytUnpackedBusy = true;
  const dl = path.join(app.getPath('temp'), `nabbit-yt-dlp-${process.pid}-${Date.now()}.zip`);
  let part = null;
  try {
    const rel = await (await net.fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Nabbit' }, signal: AbortSignal.timeout(20000) })).json();
    const tag = String(rel && rel.tag_name || '');
    if (!ytVerOk(tag)) throw new Error('No release found');
    if (st0.current === tag && ytUnpackedExe()) { ytUnpackedSet({ ...ytUnpackedGet(), checkedAt: Date.now() }); return; }
    const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}`;
    const sums = await (await net.fetch(`${base}/SHA2-256SUMS`, { signal: AbortSignal.timeout(20000) })).text();
    const want = (/^([0-9a-f]{64})\s+\*?yt-dlp_win\.zip\s*$/mi.exec(sums) || [])[1];
    if (!want) throw new Error('No checksum for yt-dlp_win.zip');
    const res = await net.fetch(`${base}/yt-dlp_win.zip`, { signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (crypto.createHash('sha256').update(buf).digest('hex') !== want.toLowerCase()) throw new Error("The download didn't match its checksum");
    fs.writeFileSync(dl, buf);
    const dest = path.join(ytUnpackedRoot(), tag);
    part = `${dest}.part`;
    fs.rmSync(part, { recursive: true, force: true });
    fs.mkdirSync(part, { recursive: true });
    // Windows' own tar unpacks zips (Windows 10 and later).
    await new Promise((ok, no) => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', dl, '-C', part], { windowsHide: true, timeout: 120000 }, (e) => (e ? no(e) : ok())));
    // (the zip may hold the files in a folder of their own)
    let exeDir = part;
    if (!isFile(path.join(exeDir, 'yt-dlp.exe'))) { const sub = fs.readdirSync(part).map((n) => path.join(part, n)).find((d) => isFile(path.join(d, 'yt-dlp.exe'))); if (sub) exeDir = sub; }
    if (!isFile(path.join(exeDir, 'yt-dlp.exe'))) throw new Error('No yt-dlp.exe in the download');
    const ver = await new Promise((ok) => execFile(path.join(exeDir, 'yt-dlp.exe'), ['--version'], { windowsHide: true, timeout: 60000 }, (e, out) => ok(e ? '' : String(out || '').trim())));
    if (!ver) throw new Error("The unpacked yt-dlp didn't start");
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(exeDir, dest);
    if (exeDir !== part) fs.rmSync(part, { recursive: true, force: true });
    part = null;
    const beforeId = ytCurrentId();
    const was = ytUnpackedExe() ? st0.current : 'bundled';
    ytUnpackedSet({ current: tag, prev: was, checkedAt: Date.now() });
    // Judged against the one before (its lookups' times kept under its own name).
    const g = ytGuardGet();
    ytGuardSet(ytGuard.updated(g.id === beforeId ? g : { ...g, id: beforeId }, `u:${tag}`));
    // Older unpacked versions than the one before: gone.
    for (const n of fs.readdirSync(ytUnpackedRoot())) {
      const full = path.join(ytUnpackedRoot(), n);
      if (n === tag || n === was || n === 'current.json') continue;
      fs.rm(full, { recursive: true, force: true }, () => {});
    }
    console.log(`yt-dlp: using the unpacked build ${tag}`);
  } catch (e) {
    console.warn('yt-dlp unpacked:', e.message);
    ytUnpackedSet({ ...ytUnpackedGet(), checkedAt: Date.now() - 18 * 3600e3 }); // tried again in a couple of hours
  } finally {
    ytUnpackedBusy = false;
    fs.rm(dl, { force: true }, () => {});
    if (part) fs.rm(part, { recursive: true, force: true }, () => {});
  }
}
// Back to the one before (the update was slower or failing): the previous unpacked version, or bin's.
function ytUnpackedRollback() {
  const st = ytUnpackedGet();
  const prev = st.prev && st.prev !== 'bundled' && isFile(path.join(ytUnpackedRoot(), st.prev, 'yt-dlp.exe')) ? st.prev : null;
  ytUnpackedSet({ current: prev, prev: null, checkedAt: Date.now(), dropped: st.current });
  const g = ytGuard.rolledBack(ytGuardGet());
  ytGuardSet({ ...g, id: ytCurrentId() });
  const r = g.rolledBack || {};
  console.warn(`yt-dlp: ${st.current} was slower (${Math.round(r.msNew)} ms vs ${Math.round(r.msOld)} ms a lookup) — back to ${prev || "bin's yt-dlp.exe"} for ${ytGuard.HOLD_DAYS} days.`);
  if (Notification.isSupported()) new Notification({ title: 'Nabbit went back to the previous yt-dlp', body: `The new one was slower at looking songs up, so the one before it is back. It tries again in ${ytGuard.HOLD_DAYS} days.`, silent: true }).show();
}
// First run: fetched soon after start (not waiting for the daily check), unless that just failed.
app.whenReady().then(() => setTimeout(() => { if (ytUnpackedOn() && !ytUnpackedExe()) ytUnpackedUpdate(true); }, 15000));
// A sign-in copy an earlier version kept for yt-dlp (its "not a bot" retries, since taken out): removed.
app.whenReady().then(() => { try { fs.rmSync(path.join(app.getPath('userData'), 'yt-cookies.txt'), { force: true }); } catch { /* not there */ } });

// ---------- Game playlists (Settings → Game playlists; game-watch.js) ----------
// Every 5 s while you have a game set up: which programs are running (tasklist) and which game Steam
// says is running (its registry). A game of yours starting → the window is told (src/game-playlists.js
// plays its playlist); quitting → told again. Off when you have none, or on other systems.
const gameWatch = require('./game-watch');
const gameRules = () => (Array.isArray(readSettings().gameRules) ? readSettings().gameRules : []).map(gameWatch.cleanRule).filter(Boolean);
let gameTimer = null, gameNow = null, gameBusy = false;
const runCmd = (exe, args, ms = 8000) => new Promise((resolve) => {
  bgExecFile(exe, args, { windowsHide: true, timeout: ms, maxBuffer: 8 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out || '')));
});
// What's running (tasklist), shared by the game playlists and Performance mode's game check for a few seconds.
let tasklistLast = null;
function tasklistNow() {
  if (tasklistLast && Date.now() - tasklistLast.at < 4000) return tasklistLast.p;
  const p = runCmd('tasklist', ['/fo', 'csv', '/nh']);
  tasklistLast = { at: Date.now(), p };
  return p;
}
async function steamRunning() {
  const id = gameWatch.parseRegDword(await runCmd('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'], 4000), 'RunningAppID');
  if (!id) return { id: 0, name: '' };
  const name = gameWatch.parseRegString(await runCmd('reg', ['query', `HKCU\\Software\\Valve\\Steam\\Apps\\${id}`, '/v', 'Name'], 4000), 'Name');
  return { id, name };
}
async function gameTick() {
  if (gameBusy) return;
  gameBusy = true;
  try {
    const rules = gameRules();
    if (!rules.some((r) => r.on && r.playlist)) { if (gameNow) gameStopped(); return; }
    const procs = gameWatch.parseTasklist(await tasklistNow());
    const steam = rules.some((r) => r.steam) ? (await steamRunning()).id : 0;
    const hit = gameWatch.matchRule(rules, procs.map((p) => p.exe), steam);
    if (hit && (!gameNow || gameNow.id !== hit.id)) {
      if (gameNow) gameStopped();
      gameNow = hit;
      if (win && !win.isDestroyed()) win.webContents.send('game-event', { type: 'start', rule: hit });
    } else if (!hit && gameNow) gameStopped();
  } catch { /* next time */ } finally { gameBusy = false; }
}
function gameStopped() {
  const was = gameNow;
  gameNow = null;
  if (was && win && !win.isDestroyed()) win.webContents.send('game-event', { type: 'stop', rule: was });
}
// Performance mode's "while a game runs" (src/perf.js): every 10 s, what's running: a Steam game (any
// of them), a game from your game playlists, any game installed where game stores put them (Steam, Epic,
// Riot, Xbox, GOG, EA, Ubisoft, Battle.net…) or a well-known one, or an app you added (Settings →
// Appearance). Where each program lives is asked of Windows once per program (PowerShell), then kept.
const procPaths = new Map(); // exe → its path ('' when Windows won't say)
async function procsWithPaths() {
  const procs = gameWatch.parseTasklist(await tasklistNow());
  const want = [...new Set(procs.map((p) => p.exe))].filter((e) => e.endsWith('.exe') && !gameWatch.NOT_GAMES.has(e) && !procPaths.has(e));
  const names = want.map((e) => e.replace(/\.exe$/, '')).filter((n) => /^[\w .()+!&-]{1,80}$/.test(n)).slice(0, 80);
  if (names.length) {
    const ps = `Get-Process -Name ${names.map((n) => `'${n.replace(/'/g, "''")}'`).join(',')} -ErrorAction SilentlyContinue | Select-Object Name,Path | ConvertTo-Csv -NoTypeInformation`;
    const m = gameWatch.parseProcPaths(await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 10000));
    for (const e of want) procPaths.set(e, m.get(e) || '');
    if (procPaths.size > 3000) procPaths.clear();
  }
  return procs.map((p) => ({ ...p, path: procPaths.get(p.exe) || '' }));
}
const perfLists = () => { const s = readSettings(); const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()).filter((x) => /\.exe$/.test(x)).slice(0, 100) : []); return { apps: arr(s.perfApps), ignore: arr(s.perfIgnore) }; };
let perfTimer = null, perfGame = null;
async function perfTick() {
  let name = '', exe = '', why = '';
  try { const st = await steamRunning(); if (st.id) { name = st.name || 'A Steam game'; why = 'steam'; } } catch { /* no Steam */ }
  if (!name && gameNow) { name = gameNow.name || gameNow.exe || 'Your game'; exe = gameNow.exe || ''; why = 'playlist'; }
  if (!name) {
    try {
      const { apps, ignore } = perfLists();
      const hit = gameWatch.perfHit(await procsWithPaths(), apps, ignore);
      if (hit) { name = gameWatch.prettyExe(hit.exe); exe = hit.exe; why = hit.why; }
    } catch { /* next time */ }
  }
  const now = name ? `${name}|${exe}|${why}` : null;
  if (now !== perfGame) { perfGame = now; if (win && !win.isDestroyed()) win.webContents.send('perf-game', { on: !!name, name, exe, why }); }
}
// The apps that turn it on too, and the programs it took for games that aren't.
ipcMain.handle('perf-lists', (_e, patch) => {
  if (patch && typeof patch === 'object') {
    const clean = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).trim().toLowerCase().replace(/^.*[\\/]/, '')).filter((x) => /^[^<>:"|?*]{1,120}\.exe$/.test(x)))].slice(0, 100);
    const w = {};
    if ('apps' in patch) w.perfApps = clean(patch.apps);
    if ('ignore' in patch) w.perfIgnore = clean(patch.ignore);
    writeSettings(w);
    perfGame = undefined; // told again on the next look
    if (perfTimer) setTimeout(perfTick, 300);
  }
  return perfLists();
});
ipcMain.handle('perf-watch', (_e, on) => {
  if (!isWin) return false;
  if (on && !perfTimer) { perfTimer = setInterval(perfTick, 10000); setTimeout(perfTick, 1500); }
  else if (!on && perfTimer) { clearInterval(perfTimer); perfTimer = null; perfGame = null; }
  return true;
});
function gameWatchStart() {
  if (!isWin || gameTimer) return;
  gameTimer = setInterval(gameTick, 5000);
  setTimeout(gameTick, 3000);
}
app.whenReady().then(gameWatchStart);

// ---------- Lights & screens (Settings → Lights & screens; lights.js, src/lights-sync.js) ----------
// SignalRGB: events to Nabbit's effect (it does nothing unless SignalRGB runs it). SteelSeries GG: the
// song on OLED screens. Both on this PC only (127.0.0.1); when one isn't running, Nabbit stops trying
// for a minute at a time.
const lights = require('./lights');
const http = require('http');
// When one isn't answering: how long to leave it (a refused connection: not running, 20 s; three
// slow answers in a row: busy, 5 s). One slow answer alone doesn't stop anything (it used to stop the
// lights for a whole minute).
const lightsOff = { signal: 0, gs: 0 }, lightsFails = { signal: 0, gs: 0 };
function lightsFailed(k, e) {
  lightsFails[k]++;
  if (e && e.code === 'ECONNREFUSED') lightsOff[k] = Date.now() + 20000;
  else if (lightsFails[k] >= 3) { lightsOff[k] = Date.now() + 5000; lightsFails[k] = 0; }
}
function postOnce(host, u, data, ms) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: ms }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode < 400 ? resolve(res.statusCode) : reject(Object.assign(new Error(String(res.statusCode)), { status: res.statusCode }))));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(data);
  });
}
// To an app on this PC: 127.0.0.1, then ::1 (some listen on one, some on the other: "localhost" can
// pick the wrong one).
async function postLocal(url, body, ms = 800) {
  const u = new URL(url);
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('not local');
  const data = body == null ? '' : JSON.stringify(body);
  try { return await postOnce('127.0.0.1', u, data, ms); } catch (e) {
    if (u.hostname !== 'localhost' || e.code !== 'ECONNREFUSED') throw e;
    return postOnce('::1', u, data, ms);
  }
}
async function signalSend(event) {
  if (!event || Date.now() < lightsOff.signal) return false;
  try { await postLocal(lights.signalUrl(event), null, 1000); lightsFails.signal = 0; return true; } catch (e) { lightsFailed('signal', e); return false; }
}
let gsBase = null, gsReady = false, gsTick = 0;
function gsFind() {
  const pd = process.env.PROGRAMDATA || 'C:\\ProgramData';
  for (const f of [path.join(pd, 'SteelSeries', 'SteelSeries Engine 3', 'coreProps.json'), path.join(pd, 'SteelSeries', 'GG', 'coreProps.json')]) {
    try { const a = lights.gsAddress(fs.readFileSync(f, 'utf8')); if (a) return a; } catch { /* not there */ }
  }
  return null;
}
async function gsSend(now) {
  if (!isWin || Date.now() < lightsOff.gs) return false;
  try {
    const base = gsFind();
    if (!base) { lightsOff.gs = Date.now() + 20000; return false; }
    if (base !== gsBase || !gsReady) {
      gsBase = base; gsReady = false;
      await postLocal(`${base}/game_metadata`, lights.gsMetadata(), 2000);
      await postLocal(`${base}/bind_game_event`, lights.gsBind(), 2000);
      gsReady = true;
    }
    await postLocal(`${base}/game_event`, lights.gsNowPlaying(now, ++gsTick), 1500);
    lightsFails.gs = 0;
    return true;
  } catch (e) {
    // GG restarted (it forgets Nabbit): registered again next time.
    if (e.status === 400 || e.code === 'ECONNREFUSED') gsReady = false;
    lightsFailed('gs', e);
    return false;
  }
}
async function gsStop() { if (gsBase && gsReady) { try { await postLocal(`${gsBase}/stop_game`, { game: lights.GAME }, 1500); } catch { /* it times out by itself */ } } }
// ---------- OpenRGB (openrgb.js): Nabbit lights the devices itself, through OpenRGB's SDK server ----------
// Settings → Lights & screens → OpenRGB: an effect for all devices (Nabbit's music effects), and per
// device: that, another of them, the device's own built-in effect, or left alone. Keyboards light up
// where you type (while Nabbit is in front, or everywhere with bin\nabbit-keys.exe: keyhook/).
const openrgb = require('./openrgb');
const orgb = { on: false, client: null, opening: null, retryAt: 0, state: openrgb.newState(), timer: null, last: 0, error: '', cfg: {}, keys: null };
const ORGB_DEFAULT = { effect: 'flow', colors: 'cover', color1: '#ff2a6d', color2: '#05d9e8', brightness: 1, speed: 0.35, pulse: 0.6, idleColor: '#e2231a',
  typing: 'off', typingColor: 'cover', typingCustom: '#ffffff', typingFade: 0.6, typingEverywhere: false, devices: {} };
const orgbCfg = () => ({ ...ORGB_DEFAULT, ...orgb.cfg });
// A device's key in the settings: its name (and which one, for two the same).
function orgbKeys(devs) {
  const seen = new Map();
  for (const d of devs) { const n = (seen.get(d.name) || 0) + 1; seen.set(d.name, n); d.key = n > 1 ? `${d.name} #${n}` : d.name; }
}
async function orgbOpen() {
  if (orgb.opening || Date.now() < orgb.retryAt) return;
  const c = new openrgb.Client({ name: 'Nabbit' });
  orgb.opening = c.open().then((devs) => {
    if (!orgb.on) { c.close(); return; }
    orgbKeys(devs);
    orgb.client = c; orgb.error = devs.length ? '' : 'OpenRGB has no devices it can light.';
    c.sock.on('close', () => { if (orgb.client === c) { orgb.client = null; orgb.retryAt = Date.now() + 3000; settingsChanged(); } });
    settingsChanged();
  }).catch((e) => {
    c.close();
    orgb.retryAt = Date.now() + 10000;
    orgb.error = e.code === 'ECONNREFUSED' ? 'OpenRGB isn\'t running its SDK server (OpenRGB → SDK Server → Start Server).' : `OpenRGB: ${e.message}`;
  }).finally(() => { orgb.opening = null; });
}
const hexOf = (h, d) => { const v = parseInt(String(h || '').replace('#', ''), 16); return Number.isNaN(v) ? d : [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
function orgbTick() {
  const now = Date.now(), dt = Math.min(0.1, (now - (orgb.last || now)) / 1000);
  orgb.last = now;
  if (!orgb.client) { orgbOpen(); return; }
  const cfg = orgbCfg();
  const f = openrgb.step(orgb.state, now, dt, { pulse: cfg.pulse, speed: cfg.speed, idle: hexOf(cfg.idleColor, [226, 35, 26]) });
  const pal = openrgb.palette(orgb.state, cfg);
  for (const d of orgb.client.devices) {
    const dc = { use: 'nabbit', effect: '', brightness: 1, ...(cfg.devices[d.key] || {}) };
    if (dc.use === 'off') { if (d.lit) orgb.client.release(d); continue; }
    if (dc.use === 'device') {
      // Its own effect: set when chosen, and again when its colours should follow a new cover.
      const m = d.modes.find((x) => x.name === dc.mode) || d.modes[d.activeMode];
      if (!m) continue;
      const cols = dc.modeCover !== false ? [pal(1), pal(0)] : null;
      const want = `mode:${m.index}:${dc.modeSpeed}:${cols ? cols.map((c) => c.map((v) => Math.round(v / 24)).join(',')).join(';') : ''}`;
      if (d.want !== want && (!d.modeAt || now - d.modeAt > 400)) { orgb.client.setMode(d, m, { speed: dc.modeSpeed != null ? dc.modeSpeed : null, colors: cols }); d.want = want; d.modeAt = now; }
      continue;
    }
    d.want = null;
    const eff = openrgb.EFFECTS[dc.effect] || openrgb.EFFECTS[cfg.effect] || openrgb.EFFECTS.flow;
    let out = eff.paint(orgb.state, f, d.pos, cfg);
    out = openrgb.typing(orgb.state, d, d.pos, out, cfg, now);
    const k = Math.max(0, Math.min(1, (cfg.brightness != null ? cfg.brightness : 1) * (dc.brightness != null ? dc.brightness : 1)));
    if (k < 1) out = out.map((c) => c.map((v) => Math.round(v * k)));
    orgb.client.setLeds(d, out);
  }
  openrgb.forgetKeys(orgb.state, now, cfg);
}
// Typing everywhere (not only while Nabbit is in front): bin\nabbit-keys.exe tells which keys go down
// (only that: no text, nothing kept), for the lights.
const VK_CODE = (() => {
  const m = { 0x1b: 'Escape', 0x08: 'Backspace', 0x09: 'Tab', 0x0d: 'Enter', 0x10: 'ShiftLeft', 0xa0: 'ShiftLeft', 0xa1: 'ShiftRight', 0x11: 'ControlLeft', 0xa2: 'ControlLeft', 0xa3: 'ControlRight',
    0x12: 'AltLeft', 0xa4: 'AltLeft', 0xa5: 'AltRight', 0x5b: 'MetaLeft', 0x5c: 'MetaRight', 0x5d: 'ContextMenu', 0x20: 'Space', 0x14: 'CapsLock', 0x90: 'NumLock', 0x91: 'ScrollLock',
    0x13: 'Pause', 0x2c: 'PrintScreen', 0x2d: 'Insert', 0x2e: 'Delete', 0x24: 'Home', 0x23: 'End', 0x21: 'PageUp', 0x22: 'PageDown', 0x25: 'ArrowLeft', 0x26: 'ArrowUp',
    0x27: 'ArrowRight', 0x28: 'ArrowDown', 0x6a: 'NumpadMultiply', 0x6b: 'NumpadAdd', 0x6d: 'NumpadSubtract', 0x6e: 'NumpadDecimal', 0x6f: 'NumpadDivide', 0xba: 'Semicolon',
    0xbb: 'Equal', 0xbc: 'Comma', 0xbd: 'Minus', 0xbe: 'Period', 0xbf: 'Slash', 0xc0: 'Backquote', 0xdb: 'BracketLeft', 0xdc: 'Backslash', 0xdd: 'BracketRight', 0xde: 'Quote', 0xe2: 'IntlBackslash' };
  for (let i = 0; i < 26; i++) m[0x41 + i] = `Key${String.fromCharCode(65 + i)}`;
  for (let i = 0; i < 10; i++) { m[0x30 + i] = `Digit${i}`; m[0x60 + i] = `Numpad${i}`; }
  for (let i = 0; i < 24; i++) m[0x70 + i] = `F${i + 1}`;
  return m;
})();
const keysHelper = () => bundled('bin', 'nabbit-keys.exe') || [path.join(__dirname, 'keyhook', 'build', 'Release', 'nabbit-keys.exe')].find((p) => isFile(p)) || null;
function orgbKeysEverywhere(on) {
  if (!on || !isWin) { if (orgb.keys) { try { orgb.keys.kill(); } catch { /* gone */ } orgb.keys = null; } return; }
  if (orgb.keys) return;
  const exe = keysHelper();
  if (!exe) return;
  const p = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  orgb.keys = p;
  let rest = '';
  p.stdout.on('data', (d) => {
    rest += d.toString('ascii');
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const ln of lines) {
      const m = /^d (\d+) (\d)/.exec(ln.trim());
      if (!m || !orgb.client) continue;
      let code = VK_CODE[Number(m[1])];
      if (code === 'Enter' && m[2] === '1') code = 'NumpadEnter';
      if (code) openrgb.keyHit(orgb.state, orgb.client.devices, code, Date.now());
    }
  });
  p.on('exit', () => { if (orgb.keys === p) orgb.keys = null; });
}
function orgbSet(on) {
  orgb.on = !!on;
  if (orgb.on && !orgb.timer) { orgb.retryAt = 0; orgb.timer = setInterval(orgbTick, 33); }
  const c = orgbCfg();
  orgbKeysEverywhere(orgb.on && c.typing !== 'off' && c.typingEverywhere);
  if (!orgb.on) {
    clearInterval(orgb.timer); orgb.timer = null;
    // Each device back in its own effect.
    if (orgb.client) { orgb.client.release(); const cl = orgb.client; setTimeout(() => cl.close(), 300); orgb.client = null; }
  }
}
app.on('before-quit', () => { if (orgb.client) orgb.client.release(); orgbKeysEverywhere(false); });
const lightsCfg = { signal: true, orgb: false };
// One lighting event (c:…, bpm:…, e:…, play / pause / stop) to whichever is on.
function rgbEvent(ev) {
  if (!ev) return false;
  if (orgb.on) openrgb.event(orgb.state, ev, Date.now());
  return lightsCfg.signal ? signalSend(ev) : true;
}
// Settings: what's connected, each device's built-in effects, Nabbit's effects, and whether typing can
// be seen everywhere (the helper's there).
ipcMain.handle('lights-orgb-status', () => ({
  on: orgb.on, connected: !!orgb.client, error: orgb.error, keysHelper: !!keysHelper(), keysRunning: !!orgb.keys,
  effects: Object.entries(openrgb.EFFECTS).map(([id, e]) => ({ id, name: e.name, about: e.about })),
  typing: Object.entries(openrgb.TYPING).map(([id, e]) => ({ id, name: e.name, about: e.about || '' })),
  devices: orgb.client ? orgb.client.devices.map((d) => ({ key: d.key, name: d.name, type: d.typeName, leds: d.leds, keyboard: d.type === 5 || d.ledNames.some((n) => /^key:/i.test(n)),
    modes: d.modes.filter((m) => !/^direct$|^custom$/i.test(m.name)).map((m) => ({ name: m.name, speed: !!(m.flags & openrgb.MODE.HAS_SPEED), colors: m.colorMode === openrgb.COLOR_MODE.MODE_SPECIFIC })) })) : [],
}));
// The settings (Settings → Lights & screens → OpenRGB), and keys pressed while Nabbit is in front.
ipcMain.handle('lights-orgb-cfg', (_e, c = {}) => {
  const o = c && typeof c === 'object' ? c : {};
  orgb.cfg = { ...ORGB_DEFAULT, ...o, devices: o.devices && typeof o.devices === 'object' ? o.devices : {} };
  for (const d of (orgb.client ? orgb.client.devices : [])) d.want = null; // their own effects set again
  orgbKeysEverywhere(orgb.on && orgb.cfg.typing !== 'off' && orgb.cfg.typingEverywhere);
  return true;
});
ipcMain.handle('lights', async (_e, kind, arg) => {
  if (kind === 'cfg') { lightsCfg.signal = !!(arg && arg.signal); lightsCfg.orgb = !!(arg && arg.orgb); orgbSet(lightsCfg.orgb); return true; }
  if (kind === 'signal') return rgbEvent(String(arg || '').slice(0, 64));
  if (kind === 'bands') { if (orgb.on) openrgb.bands(orgb.state, arg); return true; }
  if (kind === 'key') { if (orgb.client && !orgb.keys) openrgb.keyHit(orgb.state, orgb.client.devices, String(arg || '').slice(0, 30), Date.now()); return true; }
  if (kind === 'cover') {
    const px = Array.isArray(arg) ? arg.slice(0, 64 * 64 * 4) : [];
    const [a, b] = lights.coverColors(px);
    return rgbEvent(lights.colorEvent(a, b));
  }
  // A cover at a web address (YouTube Music's, SoundCloud's…): fetched here, where it can be read
  // (the page can't read another site's picture's pixels).
  if (kind === 'cover-url') {
    try {
      const u = String(arg || '');
      if (!/^https:\/\//.test(u)) return false;
      const r = await net.fetch(u, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return false;
      const img = nativeImage.createFromBuffer(Buffer.from(await r.arrayBuffer()));
      if (img.isEmpty()) return false;
      const small = img.resize({ width: 32, height: 32 });
      const bgra = small.toBitmap();
      const px = new Array(bgra.length);
      for (let i = 0; i < bgra.length; i += 4) { px[i] = bgra[i + 2]; px[i + 1] = bgra[i + 1]; px[i + 2] = bgra[i]; px[i + 3] = bgra[i + 3]; }
      const [a, b] = lights.coverColors(px);
      return rgbEvent(lights.colorEvent(a, b));
    } catch { return false; }
  }
  if (kind === 'beat') { const ev = lights.bpmEvent(arg); return ev ? rgbEvent(ev) : false; }
  if (kind === 'energy') return rgbEvent(lights.energyEvent(arg));
  if (kind === 'gs-now') return gsSend({ title: String((arg && arg.title) || ''), artist: String((arg && arg.artist) || ''), position: Number(arg && arg.position) || 0, duration: Number(arg && arg.duration) || 0, playing: !!(arg && arg.playing) });
  if (kind === 'gs-stop') return gsStop();
  if (kind === 'retry') { lightsOff.signal = 0; lightsOff.gs = 0; lightsFails.signal = lightsFails.gs = 0; gsReady = false; return true; }
  return false;
});
// Settings → Lights & screens → Add Nabbit's effect to SignalRGB: the effect into
// Documents\WhirlwindFX\Effects (where SignalRGB finds its custom effects; it's shown after a restart).
ipcMain.handle('lights-signal-install', async () => {
  const src = path.join(__dirname, 'src', 'assets', 'signalrgb', 'Nabbit.html');
  const dir = path.join(app.getPath('documents'), 'WhirlwindFX', 'Effects');
  const had = fs.existsSync(path.join(app.getPath('documents'), 'WhirlwindFX'));
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, 'Nabbit.html');
  fs.copyFileSync(src, dest);
  lightsOff.signal = 0;
  return { path: dest, signalrgbFound: had };
});
ipcMain.handle('lights-signal-apply', () => shell.openExternal('signalrgb://effect/apply/Nabbit?-silentlaunch-').then(() => true).catch(() => false));
ipcMain.handle('games-get', () => ({ rules: gameRules(), now: gameNow ? gameNow.id : null, supported: isWin }));
ipcMain.handle('games-set', (_e, rules) => {
  const clean = (Array.isArray(rules) ? rules : []).slice(0, 100).map(gameWatch.cleanRule).filter(Boolean);
  writeSettings({ gameRules: clean });
  if (gameNow && !clean.some((r) => r.id === gameNow.id && r.on)) gameStopped();
  setTimeout(gameTick, 200);
  return clean;
});
// "Pick a running program": what's running now (with window titles), and the Steam game if one is.
ipcMain.handle('games-running', async (_e, o = {}) => {
  if (!isWin) return { procs: [], steam: null };
  const all = gameWatch.parseTasklist(await runCmd('tasklist', ['/v', '/fo', 'csv', '/nh'], 15000));
  const procs = o && o.apps ? gameWatch.pickableApps(all) : gameWatch.pickable(all); // (apps: Performance mode's list)
  const st = await steamRunning();
  return { procs: procs.slice(0, 80), steam: st.id ? st : null };
});
ipcMain.handle('games-browse', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Pick the game', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  // A preview (the page can't show file: pictures); none for ones nativeImage can't read (WebP).
  const img = nativeImage.createFromPath(r.filePaths[0]);
  if (img.isEmpty()) return { file: r.filePaths[0], preview: '' };
  const { width: w, height: hh } = img.getSize();
  const k = Math.min(1, 600 / Math.max(w, hh));
  return { file: r.filePaths[0], preview: (k < 1 ? img.resize({ width: Math.round(w * k), height: Math.round(hh * k) }) : img).toDataURL(), w, h: hh };
});

// Playlists (Player mode): [{ id, name, items: [library paths], created, changed }] in
// userData/playlists.json, checked with player-core.js on the way in and out.
const playerCore = require('./player-core');
const plFile = () => path.join(app.getPath('userData'), 'playlists.json');
// ---------- Library cleanup (Player → Local Files → Clean up; cleanup.js) ----------
const cleanup = require('./cleanup');
ipcMain.handle('lib-cleanup', () => {
  const L = libLoad();
  const tracks = Object.values(L.tracks);
  const dupes = cleanup.findDupes(tracks, L.user).slice(0, 500);
  for (const g of dupes) for (const f of g.files) Object.assign(f, L.user[f.path] || {});
  return { dupes, missing: cleanup.missing(tracks), scanning: libScanning, total: tracks.length };
});
// Copies recycled: [{ keep, remove: [paths] }]. Asks first; they go to the Recycle Bin (not deleted).
// Your playlists, ratings and loves move to the copy kept.
ipcMain.handle('lib-recycle-copies', async (_e, groups) => {
  const L = libLoad();
  const list = (Array.isArray(groups) ? groups : []).map((g) => ({ keep: g && g.keep, remove: (g && Array.isArray(g.remove) ? g.remove : []).filter((p) => p !== g.keep && L.tracks[p]) }))
    .filter((g) => L.tracks[g.keep] && g.remove.length);
  const n = list.reduce((a, g) => a + g.remove.length, 0);
  if (!n) return { done: 0, failed: [] };
  const { response } = await dialog.showMessageBox(win, { type: 'question', buttons: [`Recycle ${n} file${n === 1 ? '' : 's'}`, 'Cancel'], defaultId: 0, cancelId: 1,
    message: `Move ${n} copied song${n === 1 ? '' : 's'} to the Recycle Bin?`, detail: 'The best copy of each song is kept. Your playlists, ratings and loves move to it. You can restore the files from the Recycle Bin.' });
  if (response !== 0) return null;
  let pls = [];
  try { pls = playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8'))); } catch { pls = []; }
  let done = 0;
  const failed = [];
  for (const g of list) {
    const gone = [];
    for (const p of g.remove) {
      try { await shell.trashItem(p); gone.push(p); done++; } catch (e) { failed.push({ path: p, error: e.message }); }
    }
    if (!gone.length) continue;
    const keepU = { ...(L.user[g.keep] || {}) };
    for (const p of gone) {
      const u = L.user[p] || {};
      if (u.loved) keepU.loved = true;
      if ((u.rating || 0) > (keepU.rating || 0)) keepU.rating = u.rating;
      delete L.user[p];
      delete L.tracks[p];
    }
    if (Object.keys(keepU).length) L.user[g.keep] = keepU;
    pls = cleanup.repointPlaylists(pls, gone, g.keep);
  }
  libSave();
  try { fs.writeFileSync(`${plFile()}.tmp`, JSON.stringify(pls)); moveFile(`${plFile()}.tmp`, plFile()); } catch { /* not kept */ }
  send('lib-changed');
  return { done, failed };
});
// A song's details written into its file (copied with ffmpeg, everything else kept, then swapped in).
// tags: { title, artist, albumArtist, album, year, genre, track, disc } (only those given change).
ipcMain.handle('lib-tags', async (_e, p, tags = {}) => {
  const L = libLoad();
  if (!L.tracks[p] || !isFile(p)) throw new Error('That song isn’t in your library.');
  const ext = path.extname(p);
  const tmp = path.join(path.dirname(p), `.nabbit-tags-${process.pid}-${Date.now()}${ext}`);
  try {
    await new Promise((ok, fail) => execFile(FFMPEG, cleanup.tagArgs(p, tmp, tags || {}), { windowsHide: true, timeout: 120000 }, (e, _o, err) => (e ? fail(new Error(String(err || e.message).trim().split('\n').pop())) : ok())));
    const st0 = fs.statSync(p);
    try { moveFile(tmp, p); } catch (e) {
      if (/EBUSY|EPERM|EACCES/.test(e.code || e.message)) throw new Error('The file is in use (playing, or open in another program). Stop it and try again.');
      throw e;
    }
    try { fs.utimesSync(p, st0.atime, new Date()); } catch { /* fine */ }
  } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } }
  const t = libCore.trackFromProbe(p, await probeJson(p), fs.statSync(p));
  if (t) { L.tracks[p] = t; libSave(); }
  send('lib-changed');
  return t;
});
// ---------- Find a new cover (Player → right-click the cover → Find a new cover…; cover-find.js, src/cover-finder.js) ----------
const coverFind = require('./cover-find');
const cfJson = async (url) => { const r = await net.fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error(String(r.status)); return r.json(); };
ipcMain.handle('cover-search', async (_e, want = {}) => {
  const custom = String((want && want.q) || '').trim();
  want = { artist: String(want.artist || ''), album: String(want.album || ''), title: String(want.title || '') };
  const q = (custom || coverFind.query(want)).slice(0, 200);
  if (!q) return { q, covers: [] };
  const jobs = [
    cfJson(coverFind.itunesUrl(q)).then(coverFind.fromItunes),
    cfJson(coverFind.deezerUrl(q)).then(coverFind.fromDeezer),
    mbGet(custom ? coverFind.mbTextUrl(q) : coverFind.mbUrl(want)).then(coverFind.fromMusicBrainz),
    (async () => { const r = ytmusic.searchRequest(q, 'albums'); const res = await net.fetch(r.url, { ...r.init, signal: AbortSignal.timeout(12000) }); return res.ok ? coverFind.fromYtm(ytmusic.parseSearch(await res.json(), 'albums')) : []; })(),
    // SoundCloud: its albums, then its songs (many artists there put out singles only).
    (async () => {
      const [al, so] = await Promise.allSettled([soundcloudSearch(q, 'albums'), soundcloudSearch(q, 'songs')]);
      return coverFind.fromSoundcloud([...(al.status === 'fulfilled' ? al.value.slice(0, 8) : []), ...(so.status === 'fulfilled' ? so.value.slice(0, 8) : [])]);
    })(),
    // Google Images (its page, read as a browser would; nothing if Google asks for a check instead).
    (async () => {
      const res = await net.fetch(coverFind.googleUrl(`${q} album cover`), { headers: { 'User-Agent': chromeUA(), 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(12000) });
      return res.ok ? coverFind.fromGoogle(await res.text()) : [];
    })(),
  ];
  const got = await Promise.allSettled(jobs);
  // Interleaved (one from each place in turn) before ranking, so no one place fills the top.
  const lists = got.map((g) => (g.status === 'fulfilled' && Array.isArray(g.value) ? g.value : []));
  const mixed = [];
  for (let i = 0; lists.some((l) => l[i]); i++) for (const l of lists) if (l[i]) mixed.push(l[i]);
  const rankWant = custom ? { album: custom, artist: '' } : want;
  return { q, covers: coverFind.rank(mixed, rankWant).slice(0, 40), failed: got.filter((g) => g.status === 'rejected').length };
});
ipcMain.handle('cover-pick-file', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a cover', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: COVER_EXTS }] });
  if (r.canceled || !r.filePaths[0]) return null;
  // A preview (the page can't show file: pictures); none for ones nativeImage can't read (WebP).
  const img = nativeImage.createFromPath(r.filePaths[0]);
  if (img.isEmpty()) return { file: r.filePaths[0], preview: '' };
  const { width: w, height: hh } = img.getSize();
  const k = Math.min(1, 600 / Math.max(w, hh));
  return { file: r.filePaths[0], preview: (k < 1 ? img.resize({ width: Math.round(w * k), height: Math.round(hh * k) }) : img).toDataURL(), w, h: hh };
});
// The picture → a JPEG file (2000 px at most), in temp. src: { url } (https) or { file }.
async function coverToJpeg(src) {
  const tmpDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-cover-'));
  let raw;
  const get = async (url) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('That isn’t a web address.');
    const r = await net.fetch(url, { headers: { 'User-Agent': chromeUA() }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`The picture didn’t download (${r.status}).`);
    if (!/^image\//i.test(r.headers.get('content-type') || 'image/')) throw new Error('That address isn’t a picture.');
    return Buffer.from(await r.arrayBuffer());
  };
  if (src && typeof src.url === 'string') {
    let buf;
    // SoundCloud's original may not be there: its 500 px one then.
    try { buf = await get(src.url); } catch (e) { if (typeof src.alt !== 'string') throw e; buf = await get(src.alt); }
    if (buf.length > 25 * 1024 * 1024) throw new Error('That picture is too big.');
    raw = path.join(tmpDir, 'in.img');
    fs.writeFileSync(raw, buf);
  } else if (src && typeof src.data === 'string') {
    // Pasted or dropped: a data: URL.
    const m = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(src.data);
    if (!m) throw new Error('That isn’t a picture.');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 25 * 1024 * 1024) throw new Error('That picture is too big.');
    raw = path.join(tmpDir, 'in.img');
    fs.writeFileSync(raw, buf);
  } else if (src && typeof src.file === 'string' && isFile(src.file) && COVER_EXTS.includes(path.extname(src.file).slice(1).toLowerCase())) {
    raw = src.file;
  } else throw new Error('No picture.');
  let img = nativeImage.createFromPath(raw);
  if (img.isEmpty()) {
    const png = path.join(tmpDir, 'in.png');
    await new Promise((resolve) => execFile(FFMPEG, ['-v', 'error', '-y', '-i', raw, '-frames:v', '1', png], { windowsHide: true, timeout: 20000 }, () => resolve()));
    if (isFile(png)) img = nativeImage.createFromPath(png);
  }
  if (img.isEmpty()) throw new Error('That picture couldn’t be read.');
  const { width: w, height: h } = img.getSize();
  if (w < 50 || h < 50) throw new Error('That picture is too small.');
  const k = Math.min(1, 2000 / Math.max(w, h));
  if (k < 1) img = img.resize({ width: Math.round(w * k), height: Math.round(h * k), quality: 'best' });
  const out = path.join(tmpDir, 'cover.jpg');
  fs.writeFileSync(out, img.toJPEG(92));
  return { file: out, dir: tmpDir, size: img.getSize() };
}
// Into one song's file (formats that can hold a picture). → true, or false for the ones that can't.
async function coverEmbed(p, jpg) {
  const j = await probeJson(p).catch(() => null);
  const pics = ((j && j.streams) || []).filter((st) => st.disposition && st.disposition.attached_pic);
  const front = pics.filter((st) => /front|^cover$/i.test(String((st.tags || {}).comment || (st.tags || {}).COMMENT || '')) || /front cover/i.test(String((st.tags || {}).title || '')));
  const drop = (front.length ? front : pics.slice(0, 1)).map((st) => st.index);
  const ext = path.extname(p);
  const tmp = path.join(path.dirname(p), `.nabbit-cover-${process.pid}-${Date.now()}${ext}`);
  const args = coverFind.embedArgs(p, jpg, tmp, { keptPictures: pics.length - drop.length, drop });
  if (!args) return false;
  try {
    await new Promise((ok, fail) => execFile(FFMPEG, args, { windowsHide: true, timeout: 120000 }, (e, _o, err) => (e ? fail(new Error(String(err || e.message).trim().split('\n').pop())) : ok())));
    const st0 = fs.statSync(p);
    try { moveFile(tmp, p); } catch (e) {
      if (/EBUSY|EPERM|EACCES/.test(e.code || e.message)) throw new Error('A song is in use (playing, or open in another program). Stop it and try again.');
      throw e;
    }
    try { fs.utimesSync(p, st0.atime, new Date()); } catch { /* fine */ }
  } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } }
  return true;
}
// The folder's cover.jpg (a named cover already there is replaced: a JPEG overwritten, others kept as .old).
function coverToFolder(dir, jpg) {
  const { named } = folderCover(dir);
  const target = path.join(dir, 'cover.jpg');
  if (named && path.dirname(named.p) === dir && named.p !== target) {
    if (/\.jpe?g$/i.test(named.p)) { fs.copyFileSync(jpg, named.p); return named.p; }
    try { fs.renameSync(named.p, `${named.p}.old`); } catch { /* left */ }
  }
  fs.copyFileSync(jpg, target);
  return target;
}
// Put the chosen cover on a song, or on every song of its album (in its folder) and the folder.
ipcMain.handle('cover-apply', async (_e, p, src, scope = 'song') => {
  const L = libLoad();
  if (!L.tracks[p] || !isFile(p)) throw new Error('That song isn’t in your library.');
  const me = L.tracks[p], dir = path.dirname(p);
  const n = (s) => String(s || '').trim().toLowerCase();
  const targets = scope === 'album' && me.album
    ? Object.keys(L.tracks).filter((q) => path.dirname(q) === dir && n(L.tracks[q].album) === n(me.album)
      && n(L.tracks[q].albumArtist || L.tracks[q].artist) === n(me.albumArtist || me.artist))
    : [p];
  const pic = await coverToJpeg(src);
  const done = [], skipped = [], failed = [];
  let folder = null;
  try {
    for (const q of targets) {
      try { (await coverEmbed(q, pic.file)) ? done.push(q) : skipped.push(q); } catch (e) { failed.push({ path: q, error: e.message }); }
    }
    if (scope === 'album' || skipped.length) folder = coverToFolder(dir, pic.file);
    for (const q of done) {
      const t = libCore.trackFromProbe(q, await probeJson(q).catch(() => null), fs.statSync(q));
      if (t) L.tracks[q] = t;
    }
    libSave();
  } finally { fs.rm(pic.dir, { recursive: true, force: true }, () => {}); }
  // A cover image in the folder is shown before the one in the file: say so.
  const { named } = folderCover(dir);
  const shadowed = scope !== 'album' && !!named && named.p !== folder;
  const changed = [...done, ...skipped];
  send('lib-changed');
  send('cover-changed', changed);
  if (!changed.length && failed.length) throw new Error(failed[0].error);
  return { done: done.length, folder: folder ? path.basename(folder) : null, failed, shadowed, shadowedBy: shadowed ? path.basename(named.p) : null, size: pic.size };
});
// ---------- MilkDrop presets for the visualizer (src/visualizers/milkdrop.js) ----------
// Butterchurn (MilkDrop in WebGL, MIT) and its preset packs, from node_modules (npm install brings
// them). Their code goes to a sealed frame (src/milkdrop.html), never into the app's own page.
// Every pack (a preset in more than one is kept once, by name).
const MILKDROP_PACKS = ['butterchurnPresets.min.js', 'butterchurnPresetsExtra.min.js', 'butterchurnPresetsExtra2.min.js', 'butterchurnPresetsMD1.min.js', 'butterchurnPresetsMinimal.min.js', 'butterchurnPresetsNonMinimal.min.js'];
const milkdropCache = new Map();
// ---------- The person in a music video, for MilkDrop (src/person-mask.js, src/visualizers/milkdrop.js) ----------
// Google's MediaPipe (Apache-2.0: @mediapipe/tasks-vision) finds which pixels of a frame are a person;
// its selfie segmenter model (Apache-2.0) is fetched once from Google into <userData>\models\ and kept.
// The window gets the library, its WebAssembly and the model as data (its page loads nothing itself).
// Based on VisualizerMask, made for Nabbit by a friend of the project.
const PERSON_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
let personModelJob = null;
async function personModel() {
  const file = path.join(app.getPath('userData'), 'models', 'selfie_segmenter.tflite');
  if (isFile(file) && fs.statSync(file).size > 50000) return fs.readFileSync(file);
  if (!personModelJob) {
    personModelJob = (async () => {
      const res = await net.fetch(PERSON_MODEL_URL, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Google answered ${res.status} for the model`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 50000 || buf.length > 50e6) throw new Error("The model didn't download properly");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.part`, buf);
      fs.renameSync(`${file}.part`, file);
      return buf;
    })().finally(() => { personModelJob = null; });
  }
  return personModelJob;
}
ipcMain.handle('person-lib', async () => {
  let dir;
  // (its package.json isn't one of the files it lets be looked up: its main file, beside the others)
  try { dir = path.dirname(require.resolve('@mediapipe/tasks-vision')); } catch { return { ok: false, missing: '@mediapipe/tasks-vision' }; }
  try {
    const read = (f, enc) => fs.readFileSync(path.join(dir, f), enc);
    return {
      ok: true,
      bundle: read('vision_bundle.mjs', 'utf8'),
      loader: read(path.join('wasm', 'vision_wasm_internal.js'), 'utf8'),
      wasm: read(path.join('wasm', 'vision_wasm_internal.wasm')),
      model: await personModel(),
    };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('milkdrop-lib', () => {
  const files = MILKDROP_PACKS;
  const read = (mod, rel) => {
    const k = `${mod}/${rel}`;
    if (!milkdropCache.has(k)) {
      let dir;
      try { dir = path.dirname(require.resolve(`${mod}/package.json`)); } catch { return null; }
      try { milkdropCache.set(k, fs.readFileSync(path.join(dir, rel), 'utf8')); } catch { return null; }
    }
    return milkdropCache.get(k);
  };
  let main = read('butterchurn', 'lib/butterchurn.min.js') || read('butterchurn', 'lib/butterchurn.js');
  if (!main) return { ok: false, missing: 'butterchurn' };
  const code = [main];
  for (const f of files) { const c = read('butterchurn-presets', `lib/${f}`); if (c) code.push(c); }
  if (code.length < 2) return { ok: false, missing: 'butterchurn-presets' };
  return { ok: true, code };
});
// ---------- Pictures for the visualizers (a logo, a backdrop: src/visualizer.js image parameters) ----------
// Copied into userData/vis-images (2400 px at most; PNG kept as PNG for see-through logos), named by
// their content; the visualizer keeps the name.
const visImgDir = () => path.join(app.getPath('userData'), 'vis-images');
ipcMain.handle('vis-image-pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: COVER_EXTS }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const src = r.filePaths[0];
  let img = nativeImage.createFromPath(src);
  if (img.isEmpty()) {
    const tmp = path.join(app.getPath('temp'), `nabbit-vis-${Date.now()}.png`);
    await new Promise((resolve) => execFile(FFMPEG, ['-v', 'error', '-y', '-i', src, '-frames:v', '1', tmp], { windowsHide: true, timeout: 20000 }, () => resolve()));
    if (isFile(tmp)) { img = nativeImage.createFromPath(tmp); fs.rm(tmp, { force: true }, () => {}); }
  }
  if (img.isEmpty()) throw new Error('That picture couldn’t be read.');
  const { width: w, height: hh } = img.getSize();
  const k = Math.min(1, 2400 / Math.max(w, hh));
  if (k < 1) img = img.resize({ width: Math.round(w * k), height: Math.round(hh * k), quality: 'best' });
  const png = /\.(png|webp|gif)$/i.test(src);
  const buf = png ? img.toPNG() : img.toJPEG(90);
  const id = `${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}.${png ? 'png' : 'jpg'}`;
  fs.mkdirSync(visImgDir(), { recursive: true });
  const out = path.join(visImgDir(), id);
  if (!isFile(out)) fs.writeFileSync(out, buf);
  return { id };
});
ipcMain.handle('vis-image-get', (_e, id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{16}\.(png|jpg)$/.test(id)) return null;
  const f = path.join(visImgDir(), id);
  return isFile(f) ? `data:image/${id.endsWith('.png') ? 'png' : 'jpeg'};base64,${fs.readFileSync(f).toString('base64')}` : null;
});
// A playlist saved as an M3U8 file (for other players).
ipcMain.handle('pl-export-m3u', async (_e, id) => {
  let pls = [];
  try { pls = playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8'))); } catch { pls = []; }
  const pl = pls.find((x) => x.id === id);
  if (!pl) throw new Error('That playlist is gone.');
  const safe = String(pl.name || 'Playlist').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim() || 'Playlist';
  const r = await dialog.showSaveDialog(win, { title: 'Export playlist', defaultPath: path.join(app.getPath('music'), `${safe}.m3u8`), filters: [{ name: 'M3U8 playlist', extensions: ['m3u8'] }] });
  if (r.canceled || !r.filePath) return null;
  const rows = pl.items.map((p) => {
    if (playerCore.isStreamItem(p)) { const m = pl.songs[p] || {}; return { url: p, title: m.title || p, artist: m.artist || '', duration: m.duration || 0 }; }
    const t = libTrack(p) || {}; return { path: p, title: t.title || path.parse(p).name, artist: t.artist || '', duration: t.duration || 0 };
  });
  fs.writeFileSync(r.filePath, require('./downloader/playlist-convert').toM3U(pl.name, rows), 'utf8');
  return { file: r.filePath, count: rows.length };
});

// Your own playlist covers: a picture you choose, cut square from the middle, 600 × 600, kept as
// userData\playlist-covers\<playlist id>.jpg. The playlist records when (its cover stamp), so the
// new one shows.
const plCoverDir = () => path.join(app.getPath('userData'), 'playlist-covers');
const plCoverFile = (id) => (/^[\w-]{1,60}$/.test(String(id || '')) ? path.join(plCoverDir(), `${id}.jpg`) : null);
const COVER_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'];
async function plCoverFrom(id, src) {
  const out = plCoverFile(id);
  if (!out || typeof src !== 'string' || !isFile(src) || !COVER_EXTS.includes(path.extname(src).slice(1).toLowerCase())) return null;
  let img = nativeImage.createFromPath(src);
  if (img.isEmpty()) {
    // WebP and others nativeImage can't read: ffmpeg makes it a PNG first.
    const tmp = path.join(app.getPath('temp'), `nabbit-cover-${id}.png`);
    await new Promise((resolve) => execFile(FFMPEG, ['-v', 'error', '-y', '-i', src, '-frames:v', '1', tmp], { windowsHide: true, timeout: 20000 }, () => resolve()));
    img = isFile(tmp) ? nativeImage.createFromPath(tmp) : img;
    fs.rm(tmp, { force: true }, () => {});
  }
  if (img.isEmpty()) return null;
  const { width: w, height: h } = img.getSize();
  const side = Math.min(w, h);
  const sq = img.crop({ x: Math.floor((w - side) / 2), y: Math.floor((h - side) / 2), width: side, height: side }).resize({ width: Math.min(600, side), height: Math.min(600, side), quality: 'best' });
  fs.mkdirSync(plCoverDir(), { recursive: true });
  fs.writeFileSync(out, sq.toJPEG(90));
  return `c${Date.now().toString(36)}`;
}
// An album's / playlist's own picture (a web address, or a data: one) as a playlist's cover (Add to
// Nabbit). → its stamp, or null.
ipcMain.handle('pl-cover-url', async (_e, id, url) => {
  if (!plCoverFile(id) || typeof url !== 'string') return null;
  let buf = null, ext = 'jpg';
  try {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(url);
    if (m) { buf = Buffer.from(m[2], 'base64'); ext = m[1].toLowerCase().replace('jpeg', 'jpg'); }
    else if (/^https:\/\//i.test(url) && url.length < 4096) {
      const r = await net.fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) return null;
      const type = String(r.headers.get('content-type') || '');
      if (!/^image\//i.test(type)) return null;
      ext = /png/i.test(type) ? 'png' : /webp/i.test(type) ? 'webp' : /gif/i.test(type) ? 'gif' : 'jpg';
      buf = Buffer.from(await r.arrayBuffer());
    }
  } catch { return null; }
  if (!buf || !buf.length || buf.length > 15 * 1024 * 1024) return null;
  const tmp = path.join(app.getPath('temp'), `nabbit-plcover-${id}.${ext}`);
  try { fs.writeFileSync(tmp, buf); return await plCoverFrom(id, tmp); } catch { return null; } finally { fs.rm(tmp, { force: true }, () => {}); }
});
// Choose a picture → its stamp (the renderer saves it on the playlist), or null.
ipcMain.handle('pl-cover-pick', async (_e, id) => {
  if (!plCoverFile(id)) return null;
  const r = await dialog.showOpenDialog(win, { title: 'Choose a playlist cover', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: COVER_EXTS }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return plCoverFrom(id, r.filePaths[0]);
});
// A picture dropped on the cover.
ipcMain.handle('pl-cover-file', (_e, id, file) => plCoverFrom(id, file));
ipcMain.handle('pl-cover-get', (_e, id) => {
  const f = plCoverFile(id);
  return f && isFile(f) ? `data:image/jpeg;base64,${fs.readFileSync(f).toString('base64')}` : null;
});
ipcMain.handle('pl-cover-clear', (_e, id) => { const f = plCoverFile(id); if (f) fs.rm(f, { force: true }, () => {}); return true; });
ipcMain.handle('pl-get', () => { try { return playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8'))); } catch { return []; } });
ipcMain.handle('pl-set', (_e, list) => {
  const clean = playerCore.normalizePlaylists(list);
  fs.mkdirSync(path.dirname(plFile()), { recursive: true });
  const tmp = `${plFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 1));
  moveFile(tmp, plFile());
  return clean;
});
// The effects' AudioWorklet is built from these (mastering.js's stages, player-core.js's plugin delay).
ipcMain.handle('fx-source', () => {
  if (!masteringSrc) masteringSrc = fs.readFileSync(path.join(__dirname, 'mastering.js'), 'utf8');
  return `${masteringSrc}\n${fs.readFileSync(path.join(__dirname, 'player-core.js'), 'utf8')}\n${fs.readFileSync(path.join(__dirname, 'pitch.js'), 'utf8')}`;
});
// Dragging the playing song out of the play bar: the file itself (its cover as the drag picture).
ipcMain.on('lib-drag', (e, p, cover) => {
  if (!libKnown(p) || !isFile(p)) return;
  let icon = null;
  try { if (typeof cover === 'string' && cover.startsWith('data:image/') && cover.length < 2e6) icon = nativeImage.createFromDataURL(cover).resize({ width: 96 }); } catch { /* none */ }
  if (!icon || icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'src', 'assets', 'icon.png')).resize({ width: 48 });
  e.sender.startDrag({ file: p, icon });
});
ipcMain.on('recent-drag', async (e, p) => {
  if (!recentKnown(p) || !isFile(p)) return;
  const thumb = thumbJobs.size < 20 ? recentThumbPath(p) : null;
  let icon = thumb && fs.existsSync(thumb) ? nativeImage.createFromPath(thumb).resize({ width: 96 }) : null;
  if (!icon || icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'src', 'assets', 'icon.png')).resize({ width: 48 });
  e.sender.startDrag({ file: p, icon });
});
// Batch: what a link holds: a playlist's videos, or the one video (title, length, thumbnail).
ipcMain.handle('batch-resolve', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Not a link.');
  // A video in a playlist: just the video, or the whole playlist (Settings → Video Downloader).
  const one = videoOpts.videoInPlaylist(url) && videoOpts.normalize(readSettings().videoDl).preferVideo;
  const json = await ytDlpJson(url, one ? ['--no-playlist'] : ['--flat-playlist', '--yes-playlist'], 90000, { shared: false });
  const pick = (j, fallback) => ({
    url: j.webpage_url || j.url || fallback,
    title: j.title || fallback,
    duration: Number(j.duration) || 0,
    thumbnail: (Array.isArray(j.thumbnails) && j.thumbnails.length ? j.thumbnails[j.thumbnails.length - 1].url : j.thumbnail) || null,
    site: j.extractor_key || j.ie_key || '',
  });
  if (json._type === 'playlist') {
    return { playlist: json.title || 'Playlist', items: (json.entries || []).filter((x) => x && (x.url || x.webpage_url)).slice(0, 500).map((x) => {
      const it = pick(x, x.url);
      if (!/^https?:/i.test(it.url) && x.ie_key === 'Youtube') it.url = `https://www.youtube.com/watch?v=${x.id}`;
      return it;
    }) };
  }
  return { playlist: null, items: [pick(json, url)] };
});

// ---------- Soulseek ----------
// Soulseek: an album (or song) from the best source, moving on to the next source that has it when a
// user declines, can't be reached, stalls for 30 s, or keeps us queued (while other sources are left).
// g: an entry of a search view; o.user / o.folder / o.files pick the source and files to start with.
// report(fraction, text) replaces the job's own progress / status (batches).
async function slskDownloadGroup(job, sess, g, o = {}, report = null) {
  const client = await slskConnect();
  const say = (text) => (report ? report(null, text) : job.status(text));
  const prog = (f) => (report ? report(f, null) : job.progress(f * 100));
  const isAlbum = sess.mode === 'albums';
  let sources = g.sources.slice(0, o.maxSources || g.sources.length);
  if (o.user) sources.sort((x, y) => (y.user === o.user && (!o.folder || y.folder === o.folder)) - (x.user === o.user && (!o.folder || x.folder === o.folder)));
  // Song sources are single files; give them the album shape.
  sources = sources.map((src) => (isAlbum ? src : { ...src, files: [{ file: src.file, name: src.name, size: src.size, ext: src.ext }] }));
  const first = sources[0];
  const pickFiles = Array.isArray(o.files) && o.files.length ? first.files.filter((f) => o.files.includes(f.file)) : first.files;
  if (!pickFiles.length) throw new Error('Nothing to download.');
  // What we still need, by track name and position (to match other sources' copies).
  let missing = pickFiles.map((f) => ({ name: f.name, index: first.files.indexOf(f), total: first.files.length }));
  // A row per file (Recent downloads → Tracks), when this job is just this download (not a batch).
  const rows = !report;
  const rk = (m) => `sl${m.index}`;
  if (rows) job.tracks(missing.map((m) => ({ key: rk(m), name: slskSearch.trackName(m.name) || m.name })));
  const clean = (n) => String(n).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 150) || 'file';
  // Music\Nabbit\Music (or your download folder's Soulseek folder), an album in its own folder.
  const slskRoot = musicDownloadDir();
  const dir = isAlbum ? path.join(slskRoot, clean(first.name || g.name)) : slskRoot;
  const outs = [];
  const totalFiles = missing.length;
  for (const [si, src] of sources.entries()) {
    if (!missing.length) break;
    if (job.cancelled) throw new Error('Cancelled');
    if (si && (slskFails.get(src.user) || 0) >= 2) continue;
    const pairs = si === 0 ? missing.map((m) => ({ m, f: first.files[m.index] })).filter((x) => x.f) : slskSearch.matchRemaining(missing, src);
    if (!pairs.length) continue;
    const more = sources.slice(si + 1).some((x) => (slskFails.get(x.user) || 0) < 2);
    job.log(`Source ${si + 1}: ${src.user} · ${src.folder || src.name} (${pairs.length} file${pairs.length === 1 ? '' : 's'})`);
    let failedHere = false;
    for (const { m, f } of pairs) {
      if (job.cancelled) throw new Error('Cancelled');
      const dest = uniquePathKeep(path.join(dir, clean(slskLib.baseName(f.file))));
      const done = outs.length;
      const tag = `${totalFiles > 1 ? `${done + 1}/${totalFiles} · ` : ''}${si ? `source ${si + 1} (${src.user}) · ` : ''}`;
      let lastMove = Date.now();
      let queuedAt = null;
      const from = si ? `from ${src.user}` : '';
      if (rows) job.track(rk(m), { state: 'waiting', note: from || 'connecting' });
      const d = client.download(src.user, f.file, f.size, dest, (u) => {
        lastMove = Date.now();
        if (u.state === 'queued' && !queuedAt) queuedAt = Date.now();
        if (u.state !== 'queued') queuedAt = null;
        if (u.text) say(`${tag}${u.text}`);
        if (u.received != null && u.size) prog((done + u.received / u.size) / totalFiles);
        if (rows) {
          if (u.state === 'downloading') job.track(rk(m), { state: 'downloading', pct: u.size ? (u.received / u.size) * 100 : 0, note: from });
          else if (u.state === 'queued') job.track(rk(m), { state: 'queued', note: u.place != null ? `place ${u.place} in ${src.user}'s queue` : `in ${src.user}'s queue` });
        }
      });
      // Stalled mid-file, or queued too long while another source is left: try the next source.
      const watch = setInterval(() => {
        if (d.state === 'downloading' && Date.now() - lastMove > 30000) d.fail(new Error('Stalled for 30 s'));
        else if (more && queuedAt && Date.now() - queuedAt > 120000) d.fail(new Error('Still queued after 2 min'));
      }, 5000);
      const handle = { kill: () => d.cancel() };
      job.children.add(handle);
      try {
        outs.push(await d.promise);
        missing = missing.filter((x) => x !== m);
        if (o.meta) {
          if (rows) job.track(rk(m), { state: 'tagging' });
          say(`${tag}Tagging`);
          await slskTag(job, dest, o.meta, m).catch((e) => job.log(`Tagging skipped: ${e.message}`));
        }
        job.log(`Saved ${dest}`);
        if (rows) job.track(rk(m), { state: 'done', note: from });
      } catch (e) {
        if (job.cancelled || /^Cancelled$/.test(e.message)) throw new Error('Cancelled');
        job.log(`${src.user}: ${slskLib.baseName(f.file)}: ${e.message}`);
        if (rows) job.track(rk(m), { state: 'retry', note: `${src.user}: ${String(e.message).slice(0, 60)}` });
        slskFails.set(src.user, (slskFails.get(src.user) || 0) + 1);
        failedHere = true;
      } finally { clearInterval(watch); job.children.delete(handle); }
      if (failedHere) break; // the rest from the next source
    }
  }
  if (rows) for (const m of missing) job.track(rk(m), { state: 'failed', note: 'no source could send it' });
  if (!outs.length) throw new Error(`No source could send ${totalFiles === 1 ? 'it' : 'these files'} (see the log).`);
  if (missing.length) say(`Done · ${missing.length} of ${totalFiles} files not found on any source (see the log)`);
  outs.missing = missing; // (for slsk-auto: the rest from YouTube Music)
  outs.dir = dir;
  return outs;
}

// One client for the app; it logs in on first use with the account from Settings.
let slsk = null;
// A file name that doesn't overwrite one already there ("name (2).flac").
function uniquePathKeep(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p), base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) if (!fs.existsSync(`${base} (${i})${ext}`)) return `${base} (${i})${ext}`;
}
function slskPassword() {
  return dec(readSettings().slskPass);
}
function slskReset() {
  if (slsk) { slsk.removeAllListeners(); slsk.close(); }
  slsk = null;
}
async function slskConnect() {
  if (!slsk) {
    const s = readSettings();
    slsk = new slskLib.SlskClient({ username: s.slskUser, password: slskPassword(), port: Number(s.slskPort) || 2234 });
    slsk.on('status', (st) => send('slsk-status', st));
    slsk.on('results', (res) => {
      const sess = slskByToken.get(res.token);
      if (!sess) return;
      sess.heard = (sess.heard || 0) + 1; // (answers at all: see slskQuiet)
      // One user may answer each fallback query: keep their files together, without repeats.
      const prev = sess.answers.get(res.user);
      if (prev) {
        const seen = new Set(prev.files.map((f) => f.file));
        prev.files.push(...res.files.filter((f) => !seen.has(f.file)));
        Object.assign(prev, { slotFree: res.slotFree, speed: res.speed, queue: res.queue });
      } else sess.answers.set(res.user, { user: res.user, slotFree: res.slotFree, speed: res.speed, queue: res.queue, files: [...res.files] });
      slskQueueView(sess);
    });
  }
  await slsk.connect();
  return slsk;
}
ipcMain.handle('slsk-account', async (_e, a = {}) => {
  const user = String(a.username || '').trim().slice(0, 30);
  const port = Math.min(65535, Math.max(1024, Number(a.port) || 2234));
  const patch = { slskUser: user, slskPort: port };
  if (typeof a.password === 'string' && a.password) {
    patch.slskPass = await enc(a.password);
  }
  writeSettings(patch);
  slskReset();
  if (!user || !(patch.slskPass || readSettings().slskPass)) return { online: false };
  try {
    const info = await slskConnect();
    return { online: true, message: `Logged in as ${user}`, ip: info && info.ip, port: slsk.port };
  } catch (e) {
    slskReset();
    throw e;
  }
});
// ---------- Your Nabbit account (account.js) ----------
// A username and password on this PC, made once: your Soulseek login too (Soulseek makes the account the
// first time a new name logs in), and the list of what's connected. An optional lock asks for the
// password when Nabbit starts.
const acctFile = () => path.join(app.getPath('userData'), 'nabbit-account.json');
function acctRead() { try { return acctLib.normalize(JSON.parse(fs.readFileSync(acctFile(), 'utf8'))); } catch { return null; } }
function acctWrite(a) { fs.writeFileSync(acctFile(), JSON.stringify(a, null, 2)); }
let acctUnlocked = false, acctFails = 0, acctWaitUntil = 0;
async function acctSoulseek(user, pass) {
  // Signs in to Soulseek with these (saved as Nabbit's Soulseek login when it works).
  const s = readSettings();
  const was = { slskUser: s.slskUser, slskPass: s.slskPass };
  writeSettings({ slskUser: user, slskPass: await enc(pass) });
  slskReset();
  try { await slskConnect(); return { ok: true }; } catch (e) {
    slskReset();
    const out = acctLib.soulseekOutcome(e);
    // Not taken, just not reachable now: kept (it logs in later). Taken / refused: put back as it was.
    if (!out.offline) { writeSettings(was); if (was.slskUser && was.slskPass) slskConnect().catch(() => slskReset()); }
    return out;
  }
}
ipcMain.handle('account-get', () => {
  const a = acctRead();
  const s = readSettings();
  return {
    exists: !!a, user: a ? a.user : null, lock: !!(a && a.lock), locked: !!(a && a.lock && a.pass && !acctUnlocked),
    skipped: s.acctSkipped === true,
    slsk: { user: s.slskUser || null, online: !!(slsk && slsk.loggedIn), same: !!(a && s.slskUser && s.slskUser === (a.slskUser || a.user)) },
  };
});
// Make the account. soulseekUser: a different name just for Soulseek (when yours is taken there).
ipcMain.handle('account-create', async (_e, o = {}) => {
  const u = acctLib.cleanUser(o.user);
  if (u.error) return { error: u.error };
  const bad = acctLib.checkPass(o.pass);
  if (bad) return { error: bad };
  let slskUser = u.user;
  if (o.soulseekUser) { const su = acctLib.cleanUser(o.soulseekUser); if (su.error) return { error: su.error }; slskUser = su.user; }
  const sl = o.skipSoulseek ? { ok: false, skipped: true } : await acctSoulseek(slskUser, String(o.pass));
  if (sl.taken || sl.bad) return { soulseek: sl };
  const a = { user: u.user, created: Date.now(), lock: false, pass: await new Promise((res) => setImmediate(() => res(acctLib.hashPass(String(o.pass))))), ...(slskUser !== u.user ? { slskUser } : {}) };
  acctWrite(a);
  acctUnlocked = true;
  writeSettings({ acctSkipped: false });
  send('slsk-status', { online: !!(slsk && slsk.loggedIn) });
  return { ok: true, soulseek: sl };
});
ipcMain.handle('account-skip', () => { writeSettings({ acctSkipped: true }); return true; });
ipcMain.handle('account-lock', (_e, on) => { const a = acctRead(); if (!a) return false; a.lock = !!on; acctWrite(a); acctUnlocked = true; return a.lock; });
ipcMain.handle('account-unlock', async (_e, pass) => {
  const a = acctRead();
  if (!a || !a.lock) { acctUnlocked = true; return { ok: true }; }
  if (Date.now() < acctWaitUntil) return { wait: Math.ceil((acctWaitUntil - Date.now()) / 1000) };
  if (acctLib.verifyPass(pass, a.pass)) { acctUnlocked = true; acctFails = 0; return { ok: true }; }
  acctFails++;
  const d = acctLib.lockDelay(acctFails);
  acctWaitUntil = Date.now() + d;
  return { wrong: true, wait: Math.ceil(d / 1000) };
});
// A new password (the old one asked for only while the lock is on). Soulseek's too, when it's the same login.
ipcMain.handle('account-password', async (_e, o = {}) => {
  const a = acctRead();
  if (!a) return { error: 'No account yet.' };
  if (a.lock && !acctLib.verifyPass(o.old, a.pass)) return { error: "That's not your current password." };
  const bad = acctLib.checkPass(o.pass);
  if (bad) return { error: bad };
  const s = readSettings();
  let soulseek = null;
  if (s.slskUser && s.slskUser === (a.slskUser || a.user)) {
    try {
      await slskConnect();
      await slsk.changePassword(String(o.pass));
      writeSettings({ slskPass: await enc(String(o.pass)) });
      soulseek = { ok: true };
    } catch (e) { soulseek = { error: e.message }; }
  }
  a.pass = acctLib.hashPass(String(o.pass));
  acctWrite(a);
  return { ok: true, soulseek };
});
// Start over: the account goes (your sign-ins to each service stay as they are).
ipcMain.handle('account-reset', () => { try { fs.rmSync(acctFile(), { force: true }); } catch { /* gone */ } acctUnlocked = false; writeSettings({ acctSkipped: false }); return true; });
ipcMain.handle('slsk-status', () => ({ configured: !!(readSettings().slskUser && readSettings().slskPass), online: !!(slsk && slsk.loggedIn), port: slsk && slsk.port }));
// Searches. One search is a session: the query (or a song / album's details), then fallback queries while
// too little matches (see slsk-search.js), with every answer collected, filtered, ranked and grouped, and
// the view sent to the window a few times a second.
// Soulseek's server penalises clients that search too often. Kept well under it: 30 searches per 220 s
// (sockseek's default is 34), and the times are kept across restarts, so quitting and starting Nabbit
// again can't make a burst.
const slskLimiter = new slskSearch.RateLimiter(30, 220000);
const slskLimitFile = () => path.join(app.getPath('userData'), 'slsk-searches.json');
try { slskLimiter.times = (JSON.parse(fs.readFileSync(slskLimitFile(), 'utf8')) || []).filter((t) => typeof t === 'number' && Date.now() - t < 220000); } catch { /* none yet */ }
{
  const wait = slskLimiter.wait.bind(slskLimiter);
  slskLimiter.wait = async (onWait) => { await wait(onWait); fs.promises.writeFile(slskLimitFile(), JSON.stringify(slskLimiter.times)).catch(() => {}); };
}
// Searches in a row that nobody answered: a sign the server is holding searches back. After 6, a
// 3-minute break before the next (said in the status).
let slskQuiet = 0;
const slskFails = new Map();      // user → failed downloads this run (downranked at 1, hidden at 2)
const slskSessions = new Map();   // id → session (the last few, so their downloads can still find sources)
const slskByToken = new Map();    // search token → session
let slskSessionN = 0;
function slskPrefs() {
  const p = { ...slskSearch.DEFAULT_PREFS, ...(readSettings().slskPrefs || {}) };
  if (!Array.isArray(p.formats) || !p.formats.length) p.formats = slskSearch.AUDIO;
  if (!Array.isArray(p.bannedUsers)) p.bannedUsers = [];
  return p;
}
function slskBuildView(sess) {
  const prefs = sess.prefs ? { ...slskPrefs(), ...sess.prefs } : slskPrefs();
  const answers = [...sess.answers.values()];
  sess.view = sess.mode === 'albums' ? slskSearch.albumView(answers, prefs, sess.target, slskFails) : slskSearch.songView(answers, prefs, sess.target, slskFails);
  return sess.view;
}
// What the window gets: the top entries, with files only for each entry's best source (more on request).
function slskSlimView(sess) {
  const strip = (x) => { const { files, ...rest } = x; return { ...rest, fileCount: files ? files.length : undefined }; };
  return sess.view.slice(0, 60).map((g) => ({ ...g, sources: g.sources.slice(0, 12).map((src, i) => (i === 0 && src.files ? { ...src, files: src.files.slice(0, 200) } : strip(src))) }));
}
function slskSendView(sess) {
  if (sess.silent) return; // batch searches aren't shown
  if (!sess.view) slskBuildView(sess);
  send('slsk-view', { id: sess.id, mode: sess.mode, items: slskSlimView(sess), total: sess.view.length, users: sess.answers.size, status: sess.status, done: sess.done });
}
function slskQueueView(sess) {
  if (sess.viewTimer) return;
  sess.viewTimer = setTimeout(() => { sess.viewTimer = null; slskBuildView(sess); slskSendView(sess); }, 350);
}
function slskStopSession(sess) {
  sess.stopped = true;
  for (const t of sess.tokens) { slskByToken.delete(t); if (slsk) slsk.stopSearch(t); }
}
async function slskRunSession(sess) {
  const status = (text) => { sess.status = text; if (sess.onStatus) sess.onStatus(text); slskSendView(sess); };
  try {
    const c = await slskConnect();
    for (const [i, q] of sess.queries.entries()) {
      if (sess.stopped) return;
      await slskLimiter.wait((ms) => status(`Waiting ${Math.ceil(ms / 1000)} s: Soulseek limits how often you can search…`));
      if (sess.stopped) return;
      status(i ? `Few matches; also searching “${q}” (${i + 1}/${sess.queries.length})…` : `Searching “${q}”…`);
      if (slskQuiet >= 6) {
        for (let left = 180; left > 0 && !sess.stopped; left--) { if (left % 5 === 0) status(`Soulseek's gone quiet: a ${Math.ceil(left / 60)}-minute break so it doesn't hold back searches…`); await new Promise((r) => setTimeout(r, 1000)); }
        slskQuiet = 0;
        if (sess.stopped) return;
      }
      const before = sess.heard || 0;
      const token = await c.search(q);
      sess.tokens.add(token);
      slskByToken.set(token, sess);
      await new Promise((r) => setTimeout(r, i ? 5000 : 7000));
      slskQuiet = (sess.heard || 0) > before ? 0 : slskQuiet + 1;
      const good = slskBuildView(sess).filter((g) => g.matches).length;
      if (good >= (sess.enough || (sess.mode === 'albums' ? 3 : 5))) break;
    }
    sess.done = true;
    const n = (sess.view || []).length;
    status(n ? '' : 'Nothing matched. Try fewer words, or loosen the filters.');
  } catch (e) {
    sess.done = true;
    status(e.message);
  }
}
ipcMain.handle('slsk-search', async (_e, req = {}) => {
  const mode = req.mode === 'songs' ? 'songs' : 'albums';
  let target;
  if (req.target && typeof req.target === 'object') {
    const t = req.target;
    const str = (x) => (typeof x === 'string' ? x.slice(0, 200) : '');
    target = { artist: str(t.artist), title: str(t.title), album: str(t.album), length: Number(t.length) || null, tracks: Number(t.tracks) || null };
  } else {
    const q = String(req.query || '').trim().slice(0, 200);
    if (!q) throw new Error('Type something to search for.');
    const { artist, title } = slskSearch.parseQuery(q);
    target = mode === 'albums' ? { artist, title, album: title } : { artist, title };
  }
  await slskConnect(); // sign-in errors show straight away
  for (const old of slskSessions.values()) if (!old.stopped) slskStopSession(old);
  const sess = { id: ++slskSessionN, mode, target, queries: slskSearch.buildQueries(target, mode, slskPrefs().fallbackLevel),
    answers: new Map(), tokens: new Set(), view: null, status: '', done: false, stopped: false };
  if (!sess.queries.length) throw new Error('Type something to search for.');
  slskSessions.set(sess.id, sess);
  while (slskSessions.size > 5) slskSessions.delete(slskSessions.keys().next().value);
  slskRunSession(sess);
  return { id: sess.id, queries: sess.queries, target };
});
// Tags a downloaded file with YouTube Music's album: cover (also saved as cover.jpg), album, artist,
// year, track number and that track's title (by position when the counts agree, else by name).
const SLSK_TAGGABLE = ['flac', 'mp3', 'm4a', 'ogg', 'opus', 'wv', 'ape', 'aiff', 'aif', 'wav'];
async function slskTag(job, file, meta, m) {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (!SLSK_TAGGABLE.includes(ext)) return;
  const tracks = meta.tracks || [];
  let n = null;
  if (m && tracks.length && m.total === tracks.length) n = m.index + 1;
  else if (tracks.length) {
    const want = slskSearch.norm(slskSearch.trackName(path.basename(file)));
    const i = tracks.findIndex((t) => { const x = slskSearch.norm(t); return x && (want === x || want.endsWith(` ${x}`)); });
    if (i >= 0) n = i + 1;
  }
  // The cover: fetched once per job, squared to 1000 px.
  if (meta.cover && meta._cover === undefined) {
    meta._cover = null;
    try {
      const big = meta.cover.replace(/=w\d+-h\d+[^/]*$/, '=w1200-h1200-l90-rj');
      const r = await net.fetch(big, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`cover answered ${r.status}`);
      const raw = path.join(app.getPath('temp'), `nabbit-${job.id}-cover-src`);
      fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
      const sq = path.join(app.getPath('temp'), `nabbit-${job.id}-cover.jpg`);
      await job.exec(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', raw, '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale='min(1000,iw)':-2", '-q:v', '2', sq]);
      fs.rmSync(raw, { force: true });
      meta._cover = sq;
    } catch (e) { job.log(`Cover skipped: ${e.message}`); }
  }
  const cover = meta._cover && ['flac', 'mp3', 'm4a'].includes(ext) ? meta._cover : null;
  // (Not loose at the top of the music folder: there it would be no album's cover. Filed into its
  // Artist\\Album folder, the song's own cover is saved there.)
  if (meta._cover && path.resolve(path.dirname(file)).toLowerCase() !== path.resolve(musicDownloadDir()).toLowerCase()) {
    const dest = path.join(path.dirname(file), 'cover.jpg');
    if (!fs.existsSync(dest)) fs.copyFileSync(meta._cover, dest);
  }
  const tags = { album: meta.album, album_artist: meta.artist, artist: meta.artist, date: meta.year,
    ...(n ? { track: `${n}/${tracks.length}`, title: tracks[n - 1] } : {}) };
  const tmp = path.join(path.dirname(file), `${path.parse(file).name}.nabbit-tag.${ext}`);
  const args = ['-hide_banner', '-nostdin', '-y', '-i', file];
  if (cover) args.push('-i', cover);
  args.push('-map', '0:a');
  if (cover) args.push('-map', '1:0', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  else args.push('-map', '0:v?'); // keep a cover the file already has
  args.push('-c', 'copy', '-map_metadata', '0');
  for (const [k, v] of Object.entries(tags)) if (v) args.push('-metadata', `${k}=${v}`);
  if (ext === 'mp3') args.push('-id3v2_version', '3');
  args.push(tmp);
  try {
    await job.exec(FFMPEG, args);
    fs.rmSync(file, { force: true });
    moveFile(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
const cleanMeta = (x) => {
  if (!x || typeof x !== 'object') return null;
  const str = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : typeof v === 'number' ? String(v) : '');
  const cover = /^https:\/\/[^\s]+$/.test(str(x.cover, 2000)) ? str(x.cover, 2000) : '';
  return { album: str(x.album), artist: str(x.artist), year: str(x.year, 10), cover, tracks: Array.isArray(x.tracks) ? x.tracks.slice(0, 300).map((t) => str(t)) : [] };
};

// ----- Batches (any input type: lists, CSV, playlists, Bandcamp, MusicBrainz, slsk:// links) -----
// slsk://user/folder/ or slsk://user/file: straight from that user, no search.
async function slskLinkDownload(job, link, report) {
  const client = await slskConnect();
  const base = slskLib.baseName(link.path);
  let files;
  if (link.folder) {
    report(null, `Asking ${link.user} for the folder…`);
    files = await client.folderContents(link.user, link.path);
    if (!files.length) throw new Error(`${link.user}'s folder is empty or not shared.`);
  } else files = [{ file: link.path, name: base, size: 0, ext: (base.split('.').pop() || '').toLowerCase() }];
  // Saved under the folder's name, like an album.
  const folder = link.folder ? link.path : slskLib.folderOf(link.path);
  const name = slskLib.baseName(folder) || link.user;
  return slskDownloadGroup(job, { mode: 'albums' }, { name, sources: [{ user: link.user, folder, name, files }] }, {}, report);
}
// One search without the window, for a batch item: stops at the first good match.
async function slskFindOne(item, onStatus) {
  const prefs = { ...slskPrefs(), ...(item.prefs || {}) };
  const sess = { id: ++slskSessionN, silent: true, enough: item.enough || 1, mode: item.mode, target: item.target, prefs: item.prefs || null,
    queries: slskSearch.buildQueries(item.target, item.mode, prefs.fallbackLevel).slice(0, item.maxQueries || 8), answers: new Map(), tokens: new Set(), view: null, status: '', done: false, stopped: false, onStatus };
  if (!sess.queries.length) throw new Error('Nothing to search for.');
  try {
    await slskRunSession(sess);
    slskBuildView(sess);
  } finally { slskStopSession(sess); }
  return { sess, g: (sess.view || []).find((x) => x.matches) || null };
}
const cleanItem = (it) => {
  const str = (x) => (typeof x === 'string' ? x.slice(0, 300) : '');
  const t = it && typeof it.target === 'object' && it.target ? it.target : {};
  const target = { artist: str(t.artist), title: str(t.title), album: str(t.album), length: Number(t.length) || null, tracks: Number(t.tracks) || null,
    tracksMin: Number(t.tracksMin) || null, tracksMax: Number(t.tracksMax) || null };
  const link = it && it.link && typeof it.link.user === 'string' && typeof it.link.path === 'string' ? { user: it.link.user, path: it.link.path, folder: !!it.link.folder } : null;
  const prefs = it && it.prefs && typeof it.prefs === 'object' ? it.prefs : {};
  return { mode: link ? 'link' : it && it.mode === 'songs' ? 'songs' : 'albums', target, link, prefs, label: str(it && it.label) || [target.artist, target.title || target.album].filter(Boolean).join(' - ') };
};
// Batch with YouTube Music / SoundCloud chosen: each song found (YouTube Music, then YouTube and
// SoundCloud) and saved as its original stream; albums whole from YouTube Music. Songs you have: skipped.
async function ytmBatch(job, o) {
  const all = (Array.isArray(o.items) ? o.items : []).slice(0, 10000).map(cleanItem);
  if (!all.length) throw new Error('Nothing to find.');
  const seen = new Set();
  const items = all.filter((it) => { const k = `${it.mode}|${slskKey(it.target.artist, it.target.title || it.target.album)}|${JSON.stringify(it.link || '')}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const n = items.length, outs = [], missed = [];
  let have = 0;
  job.tracks(items.map((it, i) => ({ key: `b${i}`, name: it.label })));
  const keys = o.skipHave !== false ? slskHaveKeys() : new Set();
  for (const [i, it] of items.entries()) {
    if (job.cancelled) throw new Error('Cancelled');
    if (it.mode === 'songs' && keys.has(slskKey(it.target.artist, it.target.title))) { have++; job.track(`b${i}`, { state: 'done', note: 'already in Local Files' }); continue; }
    job.status(`${i + 1}/${n} · ${it.label} · Looking…`);
    job.track(`b${i}`, { state: 'searching', note: 'looking' });
    try {
      let got = null;
      if (it.mode === 'link') throw new Error('slsk:// links need Soulseek chosen');
      if (it.mode === 'albums') got = await ytmAlbumItem(job, it, i, n);
      else { job.track(`b${i}`, { state: 'downloading', note: '' }); got = await slskYtmFallback(job, it, i, n); }
      if (got && got.length) { outs.push(...got); job.track(`b${i}`, { state: 'done' }); continue; }
      missed.push(it.label); job.log(`Not found: ${it.label}`); job.track(`b${i}`, { state: 'failed', note: 'not found' });
    } catch (e) {
      if (job.cancelled || /^Cancelled$/.test(e.message)) throw new Error('Cancelled');
      missed.push(it.label); job.log(`${it.label}: ${e.message}`); job.track(`b${i}`, { state: 'failed', note: String(e.message).slice(0, 60) });
    }
    job.progress(((i + 1) / n) * 100);
  }
  job.progress(100);
  job.status(`Done · ${n - missed.length} of ${n}${have ? ` · ${have} already yours` : ''}${missed.length ? ' (the log lists the rest)' : ''}`);
  if (!outs.length && !have) throw new Error('Nothing was found or downloaded (see the log).');
  return outs;
}
// A batch (a playlist, a list …): fewer searches, and something good for every song.
//  1. Songs you already have (Local Files: same artist and title) are skipped.
//  2. Songs from the same album: one album search, and just those songs taken from its folder.
//  3. Each song left: one search (at most 3 queries), the quality you chose; if no copy is that good,
//     a lossy one of 256 kbps or more from the same answers (no new search); if Soulseek has none,
//     YouTube Music's original stream (remuxed, not re-encoded).
// A title without "(feat. …)", brackets, or a " - Remastered 2003" / " - Radio Edit" tail.
const slskTitle = (t) => slskSearch.norm(slskSearch.removeBrackets(slskSearch.removeFeat(String(t || '').replace(/\s+-\s+(?:[^-]*\b(?:remaster(?:ed)?|version|edit|mix|live|mono|stereo|single|deluxe|bonus)\b[^-]*)$/i, ''))));
const slskKey = (artist, title) => `${slskSearch.norm(slskSearch.splitArtists(artist || '')[0] || artist || '')}|${slskTitle(title)}`;
function slskHaveKeys() {
  const keys = new Set();
  try { for (const t of Object.values(libLoad().tracks || {})) if (t.title) keys.add(slskKey(t.artist || t.albumArtist, t.title)); } catch { /* no library */ }
  return keys;
}
// An album folder's file for a song: same title (brackets, "feat." and track numbers aside).
function slskFileFor(files, title) {
  const want = slskTitle(title);
  if (!want) return null;
  return files.find((f) => { const n = slskTitle(slskSearch.trackName(f.name)); return n === want || n.endsWith(` ${want}`); }) || null;
}
async function slskYtmFallback(job, it, i, n) {
  const row = await findSong({ kind: 'track', title: it.target.title, artist: it.target.artist, duration: it.target.length || null }).catch(() => null);
  if (!row || !row.url) return null;
  const sub = Object.create(job);
  sub.progress = (p) => job.progress(((i + Math.max(0, Math.min(100, p)) / 100) / n) * 100);
  sub.status = (t) => job.status(`${i + 1}/${n} · ${it.label} · YouTube Music · ${t}`);
  sub.tracks = () => {}; sub.track = () => {};
  for (const format of ['remux:ogg', 'orig:m4a']) {
    try {
      const out = await tools.download(sub, { url: row.url, music: true, format, cover: true, lyrics: true, outDir: musicDownloadDir() });
      const song = (out || []).filter((f) => typeof f === 'string' && isFile(f));
      if (song.length) return song;
    } catch (e) {
      if (job.cancelled) throw e;
      if (!/Requested format is not available|format.*not available/i.test(e.message)) return null;
    }
  }
  return null;
}
// A batch with YouTube Music / SoundCloud chosen instead: an album from YouTube Music, whole.
async function ytmAlbumItem(job, it, i, n) {
  const t = it.target;
  const row = await findOnYtm({ kind: 'album', title: t.album || t.title, artist: t.artist, count: t.tracks || null }).catch(() => null);
  if (!row || !row.url) return null;
  const info = await muInfo(row.url).catch(() => null);
  const count = (info && info.album && (info.album.count || (info.album.entries || []).length)) || 0;
  if (!count) return null;
  const sub = Object.create(job);
  sub.progress = (p) => job.progress(((i + Math.max(0, Math.min(100, p)) / 100) / n) * 100);
  sub.status = (s2) => job.status(`${i + 1}/${n} · ${it.label} · ${s2}`);
  sub.tracks = () => {}; sub.track = () => {};
  const a = info.album;
  return tools.album(sub, { url: row.url, outDir: musicDownloadDir(), folderName: [a.artist || t.artist, a.title || t.album || t.title].filter(Boolean).join(' - '),
    items: Array.from({ length: count }, (_, k) => k + 1), titles: (a.entries || []).map((e) => e.title || ''), cover: true, lyrics: true });
}
async function slskBatch(job, o) {
  if (o.source === 'ytm') return ytmBatch(job, o);
  const all = (Array.isArray(o.items) ? o.items : []).slice(0, 10000).map(cleanItem);
  if (!all.length) throw new Error('Nothing to find.');
  // The same song twice in the list: once.
  const seenLabels = new Set();
  const items = all.filter((it) => { const k = it.mode === 'link' ? JSON.stringify(it.link) : `${it.mode}|${slskKey(it.target.artist, it.target.title || it.target.album)}`; if (seenLabels.has(k)) return false; seenLabels.add(k); return true; });
  await slskConnect();
  const n = items.length;
  const outs = [], missed = [];
  let have = 0, fromAlbums = 0, fromYtm = 0, lossy = 0;
  job.tracks(items.map((it, i) => ({ key: `b${i}`, name: it.label })));
  const done = new Set();
  const reporter = (i, it) => (f, text) => {
    if (text) job.status(`${i + 1}/${n} · ${it.label} · ${text}`);
    if (f != null) job.progress(((i + f) / n) * 100);
    if (f != null && f > 0) job.track(`b${i}`, { state: 'downloading', pct: f * 100 });
    else if (text) job.track(`b${i}`, { state: /^Search|Few matches|Looking/.test(text) ? 'searching' : 'waiting', note: text.slice(0, 60) });
  };
  const cancelled = (e) => job.cancelled || /^Cancelled$/.test(e && e.message);

  // 1. Already yours.
  if (o.skipHave !== false) {
    const keys = slskHaveKeys();
    for (const [i, it] of items.entries()) {
      if (it.mode === 'songs' && keys.has(slskKey(it.target.artist, it.target.title))) { done.add(i); have++; job.track(`b${i}`, { state: 'done', note: 'already in Local Files' }); }
    }
    if (have) job.log(`${have} song${have === 1 ? '' : 's'} already in Local Files: skipped`);
  }

  // 2. Albums: two or more songs from one album → one album search.
  const groups = new Map();
  for (const [i, it] of items.entries()) {
    if (done.has(i) || it.mode !== 'songs' || !it.target.album || !it.target.artist) continue;
    const k = `${slskSearch.norm(slskSearch.splitArtists(it.target.artist)[0] || it.target.artist)}|${slskSearch.norm(slskSearch.removeBrackets(it.target.album))}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  for (const idx of [...groups.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length)) {
    if (job.cancelled) throw new Error('Cancelled');
    const first = items[idx[0]];
    const report = reporter(idx[0], { label: `${first.target.artist} - ${first.target.album} (${idx.length} songs)` });
    for (const i of idx) job.track(`b${i}`, { state: 'searching', note: 'looking for the album' });
    try {
      const { sess, g } = await slskFindOne({ mode: 'albums', target: { artist: first.target.artist, title: first.target.album, album: first.target.album }, prefs: first.prefs }, (t) => t && report(null, t));
      if (!g || !g.sources[0] || !g.sources[0].files) { for (const i of idx) job.track(`b${i}`, { state: 'waiting', note: 'album not found: on its own' }); continue; }
      const files = [], got = [];
      for (const i of idx) { const f = slskFileFor(g.sources[0].files, items[i].target.title); if (f && !files.includes(f.file)) { files.push(f.file); got.push(i); } }
      if (!files.length) { for (const i of idx) job.track(`b${i}`, { state: 'waiting', note: 'not in that album: on its own' }); continue; }
      job.log(`${first.target.artist} - ${first.target.album}: ${got.length} of ${idx.length} songs from ${g.sources[0].user} · ${g.quality}`);
      for (const i of got) job.track(`b${i}`, { state: 'downloading', note: 'from the album' });
      const res = await slskDownloadGroup(job, sess, g, { files, maxSources: 6 }, report);
      outs.push(...res);
      for (const i of got) { done.add(i); job.track(`b${i}`, { state: 'done', note: (g.quality.split(' · ')[0] || '') + ' · album' }); }
      fromAlbums += got.length;
    } catch (e) {
      if (cancelled(e)) throw new Error('Cancelled');
      job.log(`${first.target.artist} - ${first.target.album}: ${e.message} (its songs are searched on their own)`);
    }
  }

  // 3. Each song (or album, or link) left.
  for (const [i, it] of items.entries()) {
    if (done.has(i)) continue;
    if (job.cancelled) throw new Error('Cancelled');
    const report = reporter(i, it);
    report(0, it.mode === 'link' ? 'Connecting…' : 'Searching…');
    try {
      if (it.mode === 'link') { outs.push(...(await slskLinkDownload(job, it.link, report))); job.track(`b${i}`, { state: 'done' }); continue; }
      let r = await slskFindOne({ ...it, maxQueries: 3 }, (text) => text && report(null, text));
      if (job.cancelled) throw new Error('Cancelled');
      let g = r.g, note = '';
      // Nothing as good as you asked: the best lossy copy of 256 kbps or more among the same answers.
      if (!g && r.sess && r.sess.answers.size) {
        r.sess.prefs = { ...(r.sess.prefs || {}), formats: slskSearch.AUDIO, minBitrate: 256 };
        g = (slskBuildView(r.sess) || []).find((x) => x.matches) || null;
        if (g) { note = ' (best there was)'; lossy++; }
      }
      if (g) {
        job.log(`${it.label} → ${g.name} · ${g.quality}${note} · from ${g.sources[0].user}${g.users > 1 ? ` (+${g.users - 1} more)` : ''}`);
        try {
          outs.push(...(await slskDownloadGroup(job, r.sess, g, { maxSources: 6 }, report)));
          job.track(`b${i}`, { state: 'done', note: (g.quality.split(' · ')[0] || '') + note });
          continue;
        } catch (e) {
          if (cancelled(e)) throw new Error('Cancelled');
          job.log(`${it.label}: ${e.message}`);
        }
      }
      // Not on Soulseek (or nobody would send it): YouTube Music's original stream.
      if (it.mode === 'songs' && o.ytmFallback !== false) {
        job.track(`b${i}`, { state: 'fallback', note: 'from YouTube Music' });
        const got = await slskYtmFallback(job, it, i, n);
        if (got) { outs.push(...got); fromYtm++; job.track(`b${i}`, { state: 'done', note: 'YouTube Music' }); job.log(`${it.label} → YouTube Music (not on Soulseek)`); continue; }
      }
      missed.push(it.label); job.log(`Not found: ${it.label}`); job.track(`b${i}`, { state: 'failed', note: 'not found' });
    } catch (e) {
      if (cancelled(e)) throw new Error('Cancelled');
      missed.push(it.label);
      job.log(`${it.label}: ${e.message}`);
      job.track(`b${i}`, { state: 'failed', note: String(e.message).slice(0, 60) });
    }
  }
  job.progress(100);
  const parts = [`${n - missed.length} of ${n}`, have && `${have} already yours`, fromAlbums && `${fromAlbums} from albums`, lossy && `${lossy} lossy`, fromYtm && `${fromYtm} from YouTube Music`].filter(Boolean);
  job.status(`Done · ${parts.join(' · ')}${missed.length ? ' (the log lists the rest)' : ''}`);
  if (!outs.length && !have) throw new Error('Nothing was found or downloaded (see the log).');
  return outs;
}
// Pasted / dropped inputs → items to preview before a batch starts.
let mbLast = 0;
const slskInputDeps = {
  // Spotify lists in full (and your Liked Songs), the way the Spotify tab reads them.
  spotifyTracks: async (url) => (await spTracks(url)).map((t) => ({ title: t.title, artist: t.artist, album: t.album || '', duration: t.duration || null })),
  readFile: async (p) => {
    const st = await fs.promises.stat(p).catch(() => null);
    if (!st || !st.isFile()) throw new Error(`File not found: ${p}`);
    if (st.size > 20 * 1024 * 1024) throw new Error('That file is over 20 MB.');
    return fs.promises.readFile(p, 'utf8');
  },
  fetchText: async (url) => {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`${new URL(url).hostname} answered ${r.status}.`);
    return r.text();
  },
  // MusicBrainz asks for a User-Agent naming the app and at most one request a second.
  fetchJson: async (url) => {
    const wait = mbLast + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    mbLast = Date.now();
    const r = await fetch(url, { headers: { 'User-Agent': `Nabbit/${app.getVersion()} ( https://github.com/nabbit )`, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    if (r.status === 404) throw new Error('MusicBrainz doesn\'t have that.');
    if (!r.ok) throw new Error(`MusicBrainz answered ${r.status}.`);
    return r.json();
  },
  ytJson: async (url) => {
    const j = await ytDlpJson(url, ['--flat-playlist'], 180000, { shared: false });
    // SoundCloud's quick listing has no titles: read the set properly.
    if (j.entries && j.entries.some((e) => e && !e.title)) return ytDlpJson(url, ['--yes-playlist'], 600000, { shared: false });
    return j;
  },
};
ipcMain.handle('slsk-resolve', async (_e, text, mode) => {
  const m = mode === 'songs' ? 'songs' : 'albums';
  return slskInputs.resolveInputs(String(text || '').slice(0, 2_000_000), m, slskInputDeps, (i, n, line) => send('slsk-resolve-progress', { i, n, line }));
});
ipcMain.handle('slsk-stop', (_e, id) => { const sess = slskSessions.get(Number(id)); if (sess) slskStopSession(sess); });
// Filters / preferences changed in the window: save, and re-rank the open search.
ipcMain.handle('slsk-prefs', (_e, patch = {}) => {
  const cur = readSettings().slskPrefs || {};
  const next = { ...cur };
  const fmts = Array.isArray(patch.formats) ? patch.formats.filter((f) => slskSearch.AUDIO.includes(f)) : null;
  if (fmts) next.formats = fmts.length ? fmts : slskSearch.AUDIO;
  if ('minBitrate' in patch) next.minBitrate = Math.max(0, Math.min(2000, Number(patch.minBitrate) || 0));
  if ('prefFormat' in patch && ['flac', 'mp3', 'any'].includes(patch.prefFormat)) next.prefFormat = patch.prefFormat;
  for (const k of ['strictTitle', 'strictArtist', 'hiRes']) if (k in patch) next[k] = !!patch[k];
  if ('fallbackLevel' in patch) next.fallbackLevel = Math.max(0, Math.min(3, Number(patch.fallbackLevel) || 0));
  if ('lengthTol' in patch) next.lengthTol = Math.max(-1, Math.min(60, Number(patch.lengthTol)));
  if (Array.isArray(patch.bannedUsers)) next.bannedUsers = patch.bannedUsers.map((u) => String(u).trim()).filter(Boolean).slice(0, 500);
  writeSettings({ slskPrefs: next });
  for (const sess of slskSessions.values()) if (sess.view) { slskBuildView(sess); slskSendView(sess); }
  return slskPrefs();
});
ipcMain.handle('slsk-prefs-get', () => slskPrefs());
// The files of one source (when you open a source that wasn't sent with its files).
ipcMain.handle('slsk-source', (_e, id, key, user, folder) => {
  const sess = slskSessions.get(Number(id));
  const g = sess && sess.view && sess.view.find((x) => x.key === key);
  const src = g && g.sources.find((x) => x.user === user && (x.folder === folder || !x.files));
  return src && src.files ? src.files.slice(0, 500) : [];
});

// ---------- "Soulseek · lossless FLAC" in the Music Downloader ----------
// Opening a song or album with that format looks on Soulseek (quietly) for what's on offer: the window
// shows the qualities found (bit depth, sample rate or bitrate) and how many people have each. Get song /
// Get album then downloads the best match (the search kept for it), and anything Soulseek can't deliver
// comes from YouTube Music instead (the "Highest quality" FLAC it used to be).
// "Soulseek · lossless FLAC" (flac) or "Soulseek · MP3 320 kbps" (mp3, to save space).
const SLSK_AUTO_PREFS = { flac: { prefFormat: 'flac', hiRes: true }, mp3: { prefFormat: 'mp3', formats: ['mp3'], minBitrate: 320 } };
const slskAutoKind = (k) => (k === 'mp3' ? 'mp3' : 'flac');
const slskMatching = (sess) => ((sess && sess.view) || []).filter((x) => x.matches).slice(0, 20);
const slskPeeks = new Map(); // target → { at, promise }
const slskSignedUp = () => !!(readSettings().slskUser && readSettings().slskPass);
ipcMain.handle('slsk-peek', async (_e, mode, t, kind) => {
  if (!slskSignedUp()) return { signedOut: true };
  const m = mode === 'songs' ? 'songs' : 'albums', q = slskAutoKind(kind);
  const { target } = cleanItem({ mode: m, target: t });
  if (!target.title && !target.album) return { none: true };
  const k = JSON.stringify([m, q, target]);
  const c = slskPeeks.get(k);
  const alive = (r) => r && (r.none || slskSessions.has(r.id));
  if (c && Date.now() - c.at < 15 * 60000 && (!c.value || alive(c.value))) return c.promise;
  const promise = (async () => {
    const { sess, g } = await slskFindOne({ mode: m, target, prefs: SLSK_AUTO_PREFS[q], enough: 6 });
    if (!g) return { none: true };
    slskSessions.set(sess.id, sess);
    while (slskSessions.size > 8) slskSessions.delete(slskSessions.keys().next().value);
    // Every quality on offer, from all the matching copies (other rips of the same song / album are often
    // grouped apart: a 16-bit CD rip with one more file, a 24-bit one): up to 6, best first.
    const all = slskMatching(sess);
    return { id: sess.id, key: g.key, name: g.name, users: new Set(all.flatMap((x) => x.sources.map((src) => src.user))).size, tracks: g.tracks || null, offers: slskSearch.offers({ sources: all.flatMap((x) => x.sources) }, 6) };
  })();
  const entry = { at: Date.now(), promise, value: null };
  slskPeeks.set(k, entry);
  while (slskPeeks.size > 50) slskPeeks.delete(slskPeeks.keys().next().value);
  try { entry.value = await promise; return entry.value; } catch (e) { slskPeeks.delete(k); return { error: e.message }; }
});
// The job: Soulseek first, YouTube Music for what it can't get. o: { mode, target, meta, session?, key?,
// items? (an album's ticked track numbers), fallback: { tool: 'download' | 'album', opts } }
async function slskAuto(job, o) {
  const mode = o.mode === 'songs' ? 'songs' : 'albums', q = slskAutoKind(o.kind);
  const meta = cleanMeta(o.meta);
  const fb = o.fallback && ['download', 'album'].includes(o.fallback.tool) && o.fallback.opts && typeof o.fallback.opts === 'object' ? o.fallback : null;
  const cancelled = (e) => job.cancelled || /^Cancelled$/.test(e && e.message);
  const fallback = async (why, patch) => {
    if (!fb) throw new Error(`Soulseek: ${why}`);
    job.log(`Soulseek: ${why}. Getting ${patch ? 'the rest' : 'it'} from YouTube Music instead.`);
    job.status('Soulseek couldn’t deliver: from YouTube Music instead…');
    job.progress(0);
    return tools[fb.tool](job, { ...fb.opts, ...(patch || {}) });
  };
  let sess = slskSessions.get(Number(o.session));
  let g = sess && sess.view && sess.view.find((x) => x.key === o.key);
  // The search the window's quality line made (or is making) for the same song / album.
  if (!g) {
    const { target } = cleanItem({ mode, target: o.target });
    const c = slskPeeks.get(JSON.stringify([mode, q, target]));
    if (c) {
      job.status('Looking on Soulseek…');
      const r = await c.promise.catch(() => null);
      if (r && r.none) return fallback('no copies found');
      sess = r && slskSessions.get(r.id);
      g = sess && sess.view && sess.view.find((x) => x.key === r.key);
    }
  }
  if (!g) {
    try {
      job.status('Looking on Soulseek…');
      const { target } = cleanItem({ mode, target: o.target });
      const r = await slskFindOne({ mode, target, prefs: SLSK_AUTO_PREFS[q] }, (t) => t && job.status(`Soulseek · ${t}`));
      sess = r.sess; g = r.g;
    } catch (e) {
      if (cancelled(e)) throw new Error('Cancelled');
      return fallback(e.message);
    }
  }
  if (job.cancelled) throw new Error('Cancelled');
  if (!g) return fallback('no copies found');
  job.log(`Soulseek: ${g.name} · ${g.quality} · ${g.users} ${g.users === 1 ? 'person has' : 'people have'} it`);
  // The quality picked in the window (one of the chips): only copies like that.
  const want = typeof o.quality === 'string' ? o.quality.slice(0, 80) : '';
  if (want) {
    // The best-ranked matching copy that has it (maybe another rip than the top one).
    const hit = [g, ...slskMatching(sess)].find((x) => x.sources.some((src) => slskSearch.offerText(src) === want));
    if (hit) {
      const like = hit.sources.filter((src) => slskSearch.offerText(src) === want);
      g = { ...hit, sources: like };
      job.log(`Only ${want} copies: ${hit.name} (${like.length} ${like.length === 1 ? 'source' : 'sources'})`);
    } else job.log(`No ${want} copies any more; taking the best there is`);
  }
  // Some of an album's tracks ticked: just those files.
  let files;
  const items = Array.isArray(o.items) ? o.items.map(Number).filter((n) => n >= 1) : [];
  if (mode === 'albums' && meta && meta.tracks.length && items.length && items.length < meta.tracks.length && g.sources[0] && g.sources[0].files) {
    const picked = slskSearch.pickTracks(g.sources[0].files, items.map((n) => meta.tracks[n - 1]), items, meta.tracks.length);
    if (!picked.length) return fallback('couldn’t tell which files are the tracks you ticked');
    files = picked.map((f) => f.file);
  }
  let outs;
  try {
    outs = await slskDownloadGroup(job, sess, g, { meta, files, maxSources: 6 });
  } catch (e) {
    if (cancelled(e)) throw new Error('Cancelled');
    return fallback(e.message.replace(/\s*\(see the log\)\.?$/, ''));
  } finally { fs.rm(path.join(app.getPath('temp'), `nabbit-${job.id}-cover.jpg`), { force: true }, () => {}); }
  // An album's tracks no source could send: those from YouTube Music, into the same folder.
  if (outs.missing && outs.missing.length && fb && fb.tool === 'album' && !fb.opts.urls && meta && meta.tracks.length) {
    const want = slskSearch.norm;
    const rest = [...new Set(outs.missing.map((m) => {
      const n = want(slskSearch.trackName(m.name));
      const i = meta.tracks.findIndex((t) => { const x = want(t); return x && (n === x || n.endsWith(` ${x}`)); });
      return i + 1;
    }).filter((n) => n >= 1 && (!items.length || items.includes(n))))];
    if (rest.length) {
      for (const r of job.rows || []) if (r.state === 'failed' && r.key.startsWith('sl')) job.track(r.key, { state: 'fallback', note: 'not on Soulseek: from YouTube Music below' });
      try { outs.push(...(await fallback(`${rest.length} track${rest.length === 1 ? '' : 's'} couldn’t be downloaded`, { items: rest, titles: rest.map((n) => meta.tracks[n - 1]), keepRows: true, outDir: path.dirname(outs.dir), folderName: path.basename(outs.dir) }))); } catch (e) { if (cancelled(e)) throw e; job.log(`YouTube Music: ${e.message}`); }
    }
  }
  return outs;
}

// ---------- Mini player and the song popup (src/mini.html, src/song-popup.html) ----------
// The player window sends what's playing (src/now-share.js: 'now-state', on every change and once a
// second while playing); it goes on to the mini player when it's open. When a media key changes the
// song and Nabbit isn't the window in front (and the mini player isn't showing), the song pops up for
// a few seconds at the right edge of the screen, without taking focus. The mini player's buttons come back
// here and go to the player window ('remote-cmd').
let nowState = null, miniWin = null, popWin = null, popTimer = null, popHideTimer = null, mediaKeyAt = 0, popFor = '';
const smallPrefs = () => ({ preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true });
const smallAccentKeys = new WeakMap();
async function accentToSmall() {
  for (const w of [miniWin, popWin]) {
    if (!w || w.isDestroyed()) continue;
    const wc = w.webContents, old = smallAccentKeys.get(wc);
    if (old) { try { await wc.removeInsertedCSS(old); } catch { /* gone */ } }
    const a = readSettings().accent;
    if (/^#[0-9a-f]{6}$/i.test(a || '')) smallAccentKeys.set(wc, await wc.insertCSS(`:root { --red: ${a} !important; }`).catch(() => null));
  }
}
function miniBounds() {
  const { screen } = require('electron');
  const b = readSettings().miniBounds;
  const W = 360, H = 112;
  if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
    // Still on a screen (a monitor unplugged since: back to the main one).
    const on = screen.getAllDisplays().some((d) => b.x >= d.workArea.x - 20 && b.y >= d.workArea.y - 20 && b.x + 60 <= d.workArea.x + d.workArea.width && b.y + 40 <= d.workArea.y + d.workArea.height);
    if (on) return { x: Math.round(b.x), y: Math.round(b.y), width: W, height: H };
  }
  const area = screen.getPrimaryDisplay().workArea;
  return { x: area.x + area.width - W - 16, y: area.y + area.height - H - 16, width: W, height: H };
}
function openMini() {
  if (miniWin && !miniWin.isDestroyed()) { if (!miniWin.isVisible()) miniWin.showInactive(); hidePopup(); updateTray(); return; }
  miniWin = new BrowserWindow({
    ...miniBounds(), frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, transparent: true, backgroundColor: '#00000000', title: 'Nabbit mini player',
    webPreferences: smallPrefs(),
  });
  miniWin.setAlwaysOnTop(true, 'floating');
  miniWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  miniWin.webContents.on('will-navigate', (e) => e.preventDefault());
  miniWin.loadFile(path.join(__dirname, 'src', 'mini.html'));
  miniWin.webContents.on('did-finish-load', () => { accentToSmall(); if (nowState) miniWin.webContents.send('mini-state', nowState); });
  miniWin.once('ready-to-show', () => { miniWin.showInactive(); hidePopup(); updateTray(); });
  let moveTimer = null;
  miniWin.on('moved', () => { clearTimeout(moveTimer); moveTimer = setTimeout(() => { if (miniWin && !miniWin.isDestroyed()) { const [x, y] = miniWin.getPosition(); writeSettings({ miniBounds: { x, y } }); } }, 300); });
  miniWin.on('closed', () => { miniWin = null; updateTray(); if (win && !win.isDestroyed()) win.webContents.send('mini-open', false); });
  if (win && !win.isDestroyed()) win.webContents.send('mini-open', true);
}
function closeMini() { if (miniWin && !miniWin.isDestroyed()) miniWin.close(); }
const miniShowing = () => !!(miniWin && !miniWin.isDestroyed() && miniWin.isVisible());
function hidePopup() { clearTimeout(popTimer); clearTimeout(popHideTimer); if (popWin && !popWin.isDestroyed() && popWin.isVisible()) popWin.hide(); }
function showPopup(st) {
  const { screen } = require('electron');
  // Flush with the screen's right edge (the card keeps its own gap inside), so it can slide in from
  // past the edge and back out of it; about an eighth of the way down.
  const W = 386, H = 92; // the card is 334 wide; 30 px spare on its left for the bounce's overshoot
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const at = { x: area.x + area.width - W, y: area.y + Math.max(48, Math.round(area.height * 0.12)), width: W, height: H };
  if (!popWin || popWin.isDestroyed()) {
    popWin = new BrowserWindow({
      ...at, frame: false, resizable: false, focusable: false, alwaysOnTop: true, skipTaskbar: true, show: false,
      transparent: true, backgroundColor: '#00000000', title: 'Nabbit', webPreferences: smallPrefs(),
    });
    popWin.setAlwaysOnTop(true, 'screen-saver');
    popWin.setIgnoreMouseEvents(true);
    popWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    popWin.webContents.on('will-navigate', (e) => e.preventDefault());
    popWin.loadFile(path.join(__dirname, 'src', 'song-popup.html'));
    popWin.webContents.on('did-finish-load', () => { accentToSmall(); if (popWin.pending) { popWin.webContents.send('popup-show', popWin.pending); popWin.showInactive(); } });
    popWin.on('closed', () => { popWin = null; });
    popWin.pending = st;
  } else {
    popWin.setBounds(at);
    popWin.webContents.send('popup-show', st);
    if (!popWin.isVisible()) popWin.showInactive();
  }
  clearTimeout(popTimer);
  clearTimeout(popHideTimer);
  popTimer = setTimeout(() => { if (popWin && !popWin.isDestroyed()) { popWin.webContents.send('popup-hide'); popHideTimer = setTimeout(() => { if (popWin && !popWin.isDestroyed()) popWin.hide(); }, 420); } }, 3600);
}
let nowStateAt = 0;
ipcMain.handle('now-state', (_e, st = {}) => {
  const prev = nowState, prevAt = nowStateAt;
  nowStateAt = Date.now();
  nowState = {
    has: !!st.has, playing: !!st.playing, id: String(st.id || ''), title: String(st.title || '').slice(0, 300), artist: String(st.artist || '').slice(0, 300),
    album: String(st.album || '').slice(0, 300), position: Number(st.position) || 0, duration: Number(st.duration) || 0,
    cover: 'cover' in st ? (typeof st.cover === 'string' && /^(data:image\/|https?:\/\/|nbcover:\/\/art\/)/.test(st.cover) && st.cover.length < 2e6 ? st.cover : null) : (prev ? prev.cover : null),
    beat: st.beat && st.beat.bpm > 0 ? { bpm: Number(st.beat.bpm), offset: Number(st.beat.offset) || 0, time: Number(st.beat.time) || 0, rate: Number(st.beat.rate) || 1 } : null,
    frames: st.frames && typeof st.frames === 'object' ? st.frames : (prev ? prev.frames : null),
    liked: st.liked == null ? null : !!st.liked, // null: not one of your files (nothing to love)
    vol: Number.isFinite(Number(st.vol)) && st.vol != null ? Math.max(0, Math.min(100, Number(st.vol))) : (prev ? prev.vol : null), muted: !!st.muted,
  };
  if (miniWin && !miniWin.isDestroyed()) miniWin.webContents.send('mini-state', nowState);
  if (dbot && (!prev || prev.id !== nowState.id || prev.playing !== nowState.playing || prev.has !== nowState.has)) { dbotPresence(); dbotCards(); }
  // Listening together (as the host): the song, play / pause, or a jump, to the listeners.
  if (dbotTog && dbotTog.role === 'host') {
    const jumped = prev && prev.id === nowState.id && Math.abs(nowState.position - (prev.position + (prev.playing ? (nowStateAt - prevAt) / 1000 : 0))) > 3;
    if (prev && prev.id !== nowState.id && nowState.has) dbotHoldStart(); // (a new song: wait for everyone)
    if (!prev || prev.id !== nowState.id || prev.playing !== nowState.playing || prev.has !== nowState.has || jumped) dbotTogSync();
  }
  else if (dbot && prev && prev.cover !== nowState.cover) dbotCards();
  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) overlayWin.webContents.send('mini-state', nowState);
  // A new song from a media key (within 4 s), Nabbit not in front, the mini player not showing.
  const newSong = nowState.has && nowState.id && (!prev || prev.id !== nowState.id);
  const byKey = st.viaKey || Date.now() - mediaKeyAt < 4000;
  const inFront = win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
  if (newSong && byKey && !inFront && !miniShowing() && readSettings().songPopup !== false) { showPopup(nowState); popFor = nowState.id; }
  // Its cover (or play / pause) arriving a moment later: the popup showing it is brought up to date.
  else if (popWin && !popWin.isDestroyed() && popWin.isVisible() && popFor === nowState.id && prev && (prev.cover !== nowState.cover || prev.playing !== nowState.playing)) popWin.webContents.send('popup-show', { ...nowState, update: true });
  return true;
});
ipcMain.handle('mini-open', (_e, on) => { if (on === false) closeMini(); else openMini(); return true; });
ipcMain.handle('mini-cmd', (_e, cmd, arg) => {
  if (cmd === 'open') { showWindow(); return true; }
  if (cmd === 'close') { closeMini(); return true; }
  if (!['playpause', 'next', 'prev', 'seek', 'like', 'volume', 'mute'].includes(cmd)) return false;
  if (win && !win.isDestroyed()) win.webContents.send('remote-cmd', { cmd, arg: Number(arg) || 0 });
  return true;
});

// ---------- The in-game overlay (Settings → Playback → In-game overlay; src/overlay.html) ----------
// Its shortcut (Alt+Shift+N unless you pick another) brings the player up over whatever's on the screen
// you're on, a game included, without leaving it: the song, its controls, the volume, the time. Esc, the
// shortcut again or clicking back into the game puts it away. Over games in a window or borderless
// full screen (exclusive full screen draws over everything, so Windows switches out of it instead).
let overlayWin = null, overlayKeyNow = '', overlayErr = '';
const OVERLAY_KEY = 'Alt+Shift+N';
const overlayOn = () => readSettings().overlayOn !== false;
const overlayKey = () => (typeof readSettings().overlayKey === 'string' && readSettings().overlayKey ? readSettings().overlayKey : OVERLAY_KEY);
function overlayShow() {
  const { screen } = require('electron');
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  if (!overlayWin || overlayWin.isDestroyed()) {
    overlayWin = new BrowserWindow({
      ...d.bounds, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      alwaysOnTop: true, skipTaskbar: true, show: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, title: 'Nabbit overlay',
      webPreferences: smallPrefs(),
    });
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
    overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    overlayWin.webContents.on('will-navigate', (e) => e.preventDefault());
    overlayWin.loadFile(path.join(__dirname, 'src', 'overlay.html'));
    overlayWin.webContents.on('did-finish-load', async () => {
      const wc = overlayWin.webContents, a = readSettings().accent;
      if (/^#[0-9a-f]{6}$/i.test(a || '')) wc.insertCSS(`:root { --red: ${a} !important; }`).catch(() => {});
      wc.send('overlay-key', overlayKeyNow || overlayKey());
      if (nowState) wc.send('mini-state', nowState);
      overlayWin.show(); overlayWin.focus();
    });
    overlayWin.on('blur', () => overlayHide()); // clicked back into the game
    overlayWin.on('closed', () => { overlayWin = null; });
    return;
  }
  overlayWin.setBounds(d.bounds);
  if (nowState) overlayWin.webContents.send('mini-state', nowState);
  overlayWin.webContents.send('overlay-key', overlayKeyNow || overlayKey());
  overlayWin.show();
  overlayWin.focus();
}
function overlayHide() { if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) overlayWin.hide(); }
function overlayToggle() { if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) overlayHide(); else overlayShow(); }
function overlayRegister() {
  if (overlayKeyNow) { try { globalShortcut.unregister(overlayKeyNow); } catch { /* gone */ } overlayKeyNow = ''; }
  overlayErr = '';
  if (!overlayOn()) return;
  const acc = overlayKey();
  try {
    if (globalShortcut.register(acc, overlayToggle)) overlayKeyNow = acc;
    else overlayErr = `${acc} is taken by another program: pick another shortcut.`;
  } catch { overlayErr = `${acc} can't be used as a shortcut.`; }
}
ipcMain.handle('overlay-cmd', (_e, cmd) => {
  if (cmd === 'hide') overlayHide();
  else if (cmd === 'open') { overlayHide(); showWindow(); }
  return true;
});
app.whenReady().then(() => setTimeout(overlayRegister, 1500));

// ---------- Jobs popup (bottom-right of the screen, for downloads started from the browser) ----------
let jobsWin = null;
const POPUP = { width: 360, height: 300, margin: 12 };
function showJobsPopup() {
  if (jobsWin && !jobsWin.isDestroyed()) {
    jobsWin.webContents.send('jobs-snapshot', [...jobInfo.values()].filter((j) => !j.dismissed));
    if (!jobsWin.isVisible()) jobsWin.showInactive();
    return;
  }
  const { screen } = require('electron');
  const area = screen.getPrimaryDisplay().workArea;
  jobsWin = new BrowserWindow({
    width: POPUP.width,
    height: POPUP.height,
    x: area.x + area.width - POPUP.width - POPUP.margin,
    y: area.y + area.height - POPUP.height - POPUP.margin,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    title: 'Nabbit jobs',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  jobsWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  jobsWin.webContents.on('will-navigate', (e) => e.preventDefault());
  jobsWin.loadFile(path.join(__dirname, 'src', 'jobs.html'));
  jobsWin.webContents.on('did-finish-load', accentToJobs);
  jobsWin.once('ready-to-show', () => {
    jobsWin.webContents.send('jobs-snapshot', [...jobInfo.values()].filter((j) => !j.dismissed));
    jobsWin.showInactive(); // don't take focus away from the browser
  });
  // Finished jobs that were shown aren't brought back the next time the popup opens.
  jobsWin.on('closed', () => {
    jobsWin = null;
    for (const j of jobInfo.values()) if (j.done) j.dismissed = true;
  });
}
ipcMain.handle('jobs-popup-close', () => { if (jobsWin && !jobsWin.isDestroyed()) jobsWin.close(); });

// ---------- The conversion window (src/convwin.html) ----------
const CONV_TYPES = new Set(['convert', 'chain']);
let convWin = null;
const convView = (j) => ({ id: j.id, title: j.title, input: j.input, to: j.to, status: j.status, percent: j.percent, done: j.done, ok: j.ok, output: j.output, outputs: j.outputs, error: j.error });
const convList = () => [...jobInfo.values()].filter((j) => CONV_TYPES.has(j.type) && !j.convGone).map(convView);
function showConvWin() {
  if (convWin && !convWin.isDestroyed()) {
    if (convWin.isMinimized()) convWin.restore();
    if (!convWin.isVisible()) convWin.show();
    return;
  }
  const { screen } = require('electron');
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const w = 560, h = 440;
  convWin = new BrowserWindow({
    width: w, height: h, minWidth: 420, minHeight: 240,
    x: Math.round(area.x + (area.width - w) / 2), y: Math.round(area.y + (area.height - h) / 2),
    frame: false, show: false, backgroundColor: '#0c0c0c', title: 'Nabbit · Converting',
    icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  convWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  convWin.webContents.on('will-navigate', (e) => e.preventDefault());
  convWin.loadFile(path.join(__dirname, 'src', 'convwin.html'));
  convWin.webContents.on('did-finish-load', () => {
    const a = readSettings().accent;
    if (/^#[0-9a-f]{6}$/i.test(a || '')) convWin.webContents.insertCSS(`:root { --red: ${a} !important; }`).catch(() => {});
    convWin.webContents.send('conv-snapshot', convList());
  });
  convWin.once('ready-to-show', () => convWin.show());
  // Finished conversions aren't brought back the next time the window opens.
  convWin.on('closed', () => {
    convWin = null;
    for (const j of jobInfo.values()) if (CONV_TYPES.has(j.type) && j.done) j.convGone = true;
  });
}
// Settings → Video Downloader → your own yt-dlp / FFmpeg: checked by running it before it's used.
ipcMain.handle('custom-tool-set', async (_e, which, file) => {
  const key = which === 'ffmpeg' ? 'ffmpegCustom' : 'ytdlpCustom';
  if (!file) { writeSettings({ [key]: '' }); return { ok: true, version: null }; }
  if (typeof file !== 'string' || !isFile(file) || (isWin && !/\.exe$/i.test(file))) throw new Error('Pick the program itself (an .exe file).');
  const out = await new Promise((ok) => execFile(file, [which === 'ffmpeg' ? '-version' : '--version'], { windowsHide: true, timeout: 30000 }, (e, so) => ok(e ? '' : String(so || ''))));
  const version = which === 'ffmpeg' ? (/ffmpeg version (\S+)/i.exec(out) || [])[1] : (/^\s*(\d{4}\.\d{2}\.\d{2}[\w.-]*)/m.exec(out) || [])[1];
  if (!version) throw new Error(`That doesn't look like ${which === 'ffmpeg' ? 'FFmpeg' : 'yt-dlp'}: it didn't answer with its version.`);
  writeSettings({ [key]: file });
  return { ok: true, version };
});
// The Video Downloader offering a link you copied elsewhere: the clipboard's text, only when it's one link.
ipcMain.handle('clip-link', async () => {
  try {
    const t = String(await Promise.resolve(require('electron').clipboard.readText()) || '').trim();
    return /^https?:\/\/[^\s]+\.[^\s]+$/i.test(t) && t.length < 2000 ? t : null;
  } catch { return null; }
});
ipcMain.handle('conv-win-close', () => { if (convWin && !convWin.isDestroyed()) convWin.close(); });
ipcMain.handle('conv-win-min', () => { if (convWin && !convWin.isDestroyed()) convWin.minimize(); });
ipcMain.handle('conv-win-forget', () => { for (const j of jobInfo.values()) if (CONV_TYPES.has(j.type) && j.done) j.convGone = true; });
ipcMain.handle('jobs-popup-open-app', () => showWindow());
// The popup grows with its list (up to a limit), keeping its bottom-right corner in place.
ipcMain.handle('jobs-popup-size', (_e, h) => {
  if (!jobsWin || jobsWin.isDestroyed()) return;
  const height = Math.max(90, Math.min(520, Math.round(Number(h) || POPUP.height)));
  const b = jobsWin.getBounds();
  jobsWin.setBounds({ x: b.x, y: b.y + b.height - height, width: b.width, height });
});

ipcMain.handle('cancel-job', (_e, id) => {
  const job = jobs.get(id);
  if (job) job.cancel();
});

// ---------- Downloader: look up a video before downloading ----------
// One lookup slot per tool: a new search in a tool replaces that tool's last one, and never another
// tool's (the video downloader and the music downloader used to cancel each other).
const infoChildren = new Map(); // slot -> child

// Asks yt-dlp for the video's metadata without downloading it.
// shared: the window's lookups replace each other (a new search cancels the last); quick downloads
// from the browser extension run their own.
function ytDlpJson(url, extra = ['--no-playlist'], timeoutMs = 60000, opts = {}) {
  // YouTube lookups are timed (a slower new yt-dlp is swapped back out: ytDlpTimed).
  // Only single songs (searches take longer, and would muddle the comparison); a song that's simply
  // gone (private, removed, blocked) isn't held against yt-dlp.
  const t0 = Date.now(), timed = /youtube\.com\/watch|youtu\.be\//i.test(String(url)) && !/ytsearch/i.test(String(url));
  const p = ytDlpJsonRun(url, extra, timeoutMs, opts);
  if (timed) p.then(() => ytDlpTimed(Date.now() - t0, true), (e) => { if (!/cancelled|unavailable|private|removed|not available|copyright|members|age|terminated|deleted/i.test(String(e && e.message))) ytDlpTimed(Date.now() - t0, false); });
  return p;
}
function ytDlpJsonRun(url, extra = ['--no-playlist'], timeoutMs = 60000, { shared = true, bg = false } = {}) {
  const slot = shared ? (shared === true ? 'video' : String(shared)) : null;
  if (slot && infoChildren.get(slot)) infoChildren.get(slot).kill();
  return new Promise((resolve, reject) => {
    const child = (bg ? bgSpawn : spawn)(ytDlpPath(), ['-J', ...extra, '--no-warnings', '--skip-download', '--', url], { windowsHide: true });
    if (slot) infoChildren.set(slot, child);
    const out = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? 'yt-dlp was not found. Run "npm run setup".' : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (slot && infoChildren.get(slot) === child) infoChildren.delete(slot);
      if (timedOut) return reject(new Error('The site took too long to respond. Try again.'));
      if (child.killed) return reject(new Error('cancelled'));
      if (code !== 0) {
        const line = err.split(/\r?\n/).reverse().find((l) => /ERROR/.test(l)) || err.trim().split(/\r?\n/).pop();
        return reject(new Error((line || `yt-dlp exited with code ${code}`).replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '')));
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
      } catch {
        reject(new Error("Couldn't read yt-dlp's response."));
      }
    });
  });
}

// Dislike estimates from Return YouTube Dislike (https://returnyoutubedislike.com).
// Cached for 10 minutes. Their limit is 100 requests per minute; on a 429 we back off for a minute.
const votesCache = new Map();
let rydBackoffUntil = 0;
async function rydVotes(videoId) {
  const hit = votesCache.get(videoId);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.votes;
  if (Date.now() < rydBackoffUntil) return null;
  try {
    const res = await net.fetch(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(videoId)}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 429) rydBackoffUntil = Date.now() + 60 * 1000;
    if (!res.ok) return null;
    const data = await res.json();
    const votes = { likes: data.likes, dislikes: data.dislikes, viewCount: data.viewCount };
    votesCache.set(videoId, { at: Date.now(), votes });
    return votes;
  } catch {
    return null; // dislikes are optional; never fail the lookup because of them
  }
}

ipcMain.handle('dl-info', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url.trim())) throw new Error('Enter a link starting with http:// or https://');
  const json = await ytDlpJson(url.trim());
  if (json._type === 'playlist') throw new Error('That link is a playlist. Open a single video instead.');
  const id = downloaderInfo.youtubeId(json);
  const votes = id ? await rydVotes(id) : null;
  return downloaderInfo.buildInfo(json, votes);
});
// Video Downloader: words instead of a link search YouTube (src/video-search.js). → [{ url, title, channel, … }]
ipcMain.handle('dl-yt-search', async (_e, query, count = 20) => {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!q) return [];
  const n = Math.max(10, Math.min(60, Number(count) || 20));
  const json = await ytDlpJson(`ytsearch${n}:${q}`, ['--flat-playlist'], 60000, { shared: 'video' });
  return (json.entries || []).filter((e) => e && e.id && /^[\w-]{6,20}$/.test(e.id)).map((e) => ({
    id: e.id,
    url: /\/shorts\//.test(String(e.url || '')) ? `https://www.youtube.com/shorts/${e.id}` : `https://www.youtube.com/watch?v=${e.id}`,
    title: String(e.title || ''),
    channel: String(e.channel || e.uploader || ''),
    duration: Number(e.duration) || 0,
    views: Number(e.view_count) || 0,
    live: e.live_status === 'is_live' || e.is_live === true,
    short: /\/shorts\//.test(String(e.url || '')),
    thumbnail: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
  }));
});
// ---------- Music Downloader: search and albums ----------
// SoundCloud's web client_id, read from its page scripts (cached; refreshed when SoundCloud rejects it).
let scClientId = null;
async function soundcloudClientId(fresh = false) {
  if (scClientId && !fresh) return scClientId;
  const get = async (url) => {
    const r = await net.fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`SoundCloud answered ${r.status}`);
    return r.text();
  };
  const scripts = soundcloud.scriptUrls(await get('https://soundcloud.com/')).reverse();
  for (const src of scripts.slice(0, 8)) {
    const id = soundcloud.clientIdFrom(await get(src));
    if (id) return (scClientId = id);
  }
  throw new Error("Couldn't connect to SoundCloud's search.");
}
async function soundcloudSearch(query, type) {
  for (const fresh of [false, true]) {
    const res = await net.fetch(soundcloud.searchUrl(query, type, await soundcloudClientId(fresh)),
      { signal: AbortSignal.timeout(15000) });
    if ((res.status === 401 || res.status === 403) && !fresh) continue; // the id changed: read it again
    if (!res.ok) throw new Error(`SoundCloud search answered ${res.status}`);
    return soundcloud.parseSearch(await res.json(), type).slice(0, 20);
  }
  return [];
}

// ---------- Your accounts (Player → YouTube Music / SoundCloud homes) ----------
// Signing in happens on the site's own page, in a window of Nabbit's with its own storage (a
// "partition"); Nabbit keeps only what the site sets there for your session, encrypted for your
// Windows account (safeStorage), in <userData>/accounts.json. Signing out forgets it and empties that
// window's storage. Only your own lists are read; songs still play the usual way.
const accountsFile = () => path.join(app.getPath('userData'), 'accounts.json');
function accountsRead() { try { return JSON.parse(fs.readFileSync(accountsFile(), 'utf8')) || {}; } catch { return {}; } }
function accountsWrite(a) { try { fs.writeFileSync(accountsFile(), JSON.stringify(a)); } catch { /* not kept */ } }
const chromeUA = () => require('electron').session.defaultSession.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?nabbit\/\S+/i, '');
// A sign-in window on the site's page: done when ready(session) gives something (polled each second),
// or closed by you. → that something, or null.
function signInWindow({ partition, url, title, ready }) {
  return new Promise((resolve) => {
    const ses = require('electron').session.fromPartition(partition);
    const ua = chromeUA();
    ses.setUserAgent(ua);
    const prefs = { partition, contextIsolation: true, sandbox: true, nodeIntegration: false };
    const w = new BrowserWindow({ width: 520, height: 760, parent: win || undefined, title, autoHideMenuBar: true, backgroundColor: '#ffffff', webPreferences: prefs });
    // The site's own pop-ups (Google / Apple sign-in) open beside it, in the same storage.
    w.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { parent: w, autoHideMenuBar: true, webPreferences: prefs } }));
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearInterval(timer); resolve(v); if (!w.isDestroyed()) w.close(); };
    const timer = setInterval(async () => { try { const v = await ready(ses); if (v) finish(v); } catch { /* not yet */ } }, 1000);
    w.on('closed', () => finish(null));
    w.loadURL(url).catch(() => {});
  });
}

// SoundCloud: the "oauth_token" cookie its sign-in page sets.
const SC_PART = 'persist:nabbit-soundcloud';
const scToken = () => dec((accountsRead().soundcloud || {}).token);
async function scApi(pathName, params = {}, { auth = true } = {}) {
  const token = auth ? scToken() : '';
  if (auth && !token) throw new Error('signed-out');
  for (const fresh of [false, true]) {
    const res = await net.fetch(soundcloud.apiUrl(pathName, await soundcloudClientId(fresh), params),
      { headers: token ? { Authorization: `OAuth ${token}` } : {}, signal: AbortSignal.timeout(20000) });
    if (res.status === 401 && auth) {
      // The sign-in ran out (or the client_id changed: tried once more first).
      if (fresh) { const a = accountsRead(); if (a.soundcloud) { a.soundcloud.expired = true; accountsWrite(a); } throw new Error('signed-out'); }
      continue;
    }
    if (res.status === 403 && !fresh) continue;
    if (!res.ok) throw new Error(`SoundCloud answered ${res.status}`);
    return res.json();
  }
  throw new Error('SoundCloud refused');
}
function scAccountInfo() {
  const a = accountsRead().soundcloud;
  return a && a.token && !a.expired ? { signedIn: true, name: a.name || null, avatar: a.avatar || null, url: a.url || null } : { signedIn: false, expired: !!(a && a.expired) };
}

// ---------- Your music server (Player → My server; downloader/subsonic.js) ----------
// One server: its address, your user name and password (encrypted for your Windows account, like the
// other sign-ins), or an OpenSubsonic API key. Requests carry a salted token, not the password.
function srvAcc() {
  const a = accountsRead().server;
  if (!a || !a.base) return null;
  return { base: a.base, user: a.user || '', password: dec(a.pass), apiKey: dec(a.key), plain: !!a.plain, name: a.name || null, type: a.type || null, version: a.version || null };
}
function srvAccountInfo() {
  const a = srvAcc();
  if (!a) return { signedIn: false };
  let host = a.base;
  try { host = new URL(a.base).host; } catch { /* as it is */ }
  return { signedIn: true, name: [a.user, host].filter(Boolean).join(' on '), server: a.type ? `${a.type}${a.version ? ` ${a.version}` : ''}` : 'Subsonic server', base: a.base };
}
async function srvCall(method, params = {}, acc = srvAcc(), timeout = 20000) {
  if (!acc) throw new Error('signed-out');
  const res = await net.fetch(subsonic.restUrl(acc, method, params), { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`Your server answered ${res.status}${res.status === 404 ? ' (is the address right?)' : ''}.`);
  let json;
  try { json = await res.json(); } catch { throw new Error("That doesn't look like a Subsonic server (no answer from /rest)."); }
  return subsonic.body(json);
}
ipcMain.handle('srv-account', () => srvAccountInfo());
// Connects (checks the address and sign-in with a ping) and keeps it. o: { base, user, password } or { base, apiKey }.
ipcMain.handle('srv-connect', async (_e, o = {}) => {
  const base = subsonic.normalizeBase(o.base);
  const acc = { base, user: String(o.user || '').trim(), password: String(o.password || ''), apiKey: String(o.apiKey || '').trim(), plain: false };
  if (!acc.apiKey && !acc.user) throw new Error('Enter your user name (or an API key).');
  let r;
  try { r = await srvCall('ping', {}, acc, 15000); } catch (e) {
    // Servers that don't take token sign-in (code 41): the password hex-encoded instead.
    if (e.code !== 41 || acc.apiKey) throw new Error(/fetch failed|ENOTFOUND|ECONNREFUSED|timeout|aborted/i.test(e.message) ? `Couldn't reach ${base}. Check the address (and the port), and that the server is running.` : e.message);
    acc.plain = true;
    r = await srvCall('ping', {}, acc, 15000);
  }
  const all = accountsRead();
  all.server = { base, user: acc.user, pass: await enc(acc.password), key: await enc(acc.apiKey), plain: acc.plain, type: r.type || (r.openSubsonic ? 'OpenSubsonic' : null), version: r.serverVersion || r.version || null };
  accountsWrite(all);
  return srvAccountInfo();
});
ipcMain.handle('srv-disconnect', () => { const a = accountsRead(); delete a.server; accountsWrite(a); return { signedIn: false }; });
// Your server's home: what's new, played most and lately, your starred songs, your playlists, some at random.
ipcMain.handle('srv-home', async () => {
  const acc = srvAcc();
  if (!acc) throw new Error('signed-out');
  const list = (type, size = 24) => srvCall('getAlbumList2', { type, size }).then((r) => subsonic.albums((r.albumList2 || {}).album)).catch(() => []);
  const [newest, frequent, recent, starred, pls, random] = await Promise.all([
    list('newest'), list('frequent'), list('recent'),
    srvCall('getStarred2').then((r) => r.starred2 || {}).catch(() => ({})),
    srvCall('getPlaylists').then((r) => ((r.playlists || {}).playlist || [])).catch(() => []),
    list('random', 18),
  ]);
  const sections = [];
  const add = (title, kind, items) => { if (items.length) sections.push({ title, kind, items }); };
  add('Recently added', 'tiles', newest);
  add('Starred songs', 'songs', subsonic.songs(starred.song));
  add('Played most', 'tiles', frequent);
  add('Played lately', 'tiles', recent);
  add('Your playlists', 'tiles', (Array.isArray(pls) ? pls : [pls]).map(subsonic.playlist).filter(Boolean));
  add('Starred albums', 'tiles', subsonic.albums(starred.album));
  add('Starred artists', 'tiles', (Array.isArray(starred.artist) ? starred.artist : []).map(subsonic.artist).filter(Boolean));
  add('Something different', 'tiles', random);
  return { account: srvAccountInfo(), sections };
});
// An album's or playlist's songs.
ipcMain.handle('srv-tracks', async (_e, url) => {
  const ref = subsonic.parseServerUrl(url);
  if (!ref) return [];
  if (ref.type === 'album') { const r = await srvCall('getAlbum', { id: ref.id }); return subsonic.songs((r.album || {}).song); }
  if (ref.type === 'playlist') { const r = await srvCall('getPlaylist', { id: ref.id }); return subsonic.songs((r.playlist || {}).entry); }
  if (ref.type === 'song') { const r = await srvCall('getSong', { id: ref.id }); return subsonic.songs(r.song); }
  return [];
});
// Search your server: songs, albums, artists.
ipcMain.handle('srv-search', async (_e, q) => {
  q = String(q || '').trim().slice(0, 200);
  if (!q) return { sections: [] };
  const r = (await srvCall('search3', { query: q, songCount: 40, albumCount: 24, artistCount: 12 })).searchResult3 || {};
  const sections = [];
  const artists = (Array.isArray(r.artist) ? r.artist : r.artist ? [r.artist] : []).map(subsonic.artist).filter(Boolean);
  if (artists.length) sections.push({ title: 'Artists', kind: 'tiles', items: artists });
  const songs = subsonic.songs(r.song);
  if (songs.length) sections.push({ title: 'Songs', kind: 'songs', items: songs });
  const albums = subsonic.albums(r.album);
  if (albums.length) sections.push({ title: 'Albums', kind: 'tiles', items: albums });
  return { sections };
});
// An artist's page (as YouTube Music's and SoundCloud's are read): their albums, top songs, about.
async function srvArtist(id) {
  const r = await srvCall('getArtist', { id });
  const a = r.artist || {};
  const [info, top] = await Promise.all([
    srvCall('getArtistInfo2', { id }).then((x) => x.artistInfo2 || {}).catch(() => ({})),
    a.name ? srvCall('getTopSongs', { artist: a.name, count: 10 }).then((x) => subsonic.songs((x.topSongs || {}).song)).catch(() => []) : [],
  ]);
  const albums = subsonic.albums(a.album).sort((x, y) => (y.year || 0) - (x.year || 0));
  const sections = [];
  if (top.length) sections.push({ title: 'Top songs', kind: 'songs', items: top });
  if (albums.length) sections.push({ title: 'Albums', kind: 'tiles', items: albums });
  const bio = String(info.biography || '').replace(/<a [^>]*>.*?<\/a>/gi, '').replace(/<[^>]+>/g, '').trim();
  const pic = [info.largeImageUrl, info.mediumImageUrl, a.artistImageUrl].find((u) => /^https:\/\//.test(u || '') && !/2a96cbd8b46e442fc41c2b86b821562f/.test(u)) || subsonic.coverUrl(a.coverArt || (albums[0] && albums[0].id), 600);
  return { provider: 'server', name: a.name || 'Artist', subs: albums.length ? `${albums.length} album${albums.length === 1 ? '' : 's'} on your server` : null, description: bio || null, thumbnail: pic, sections, url: subsonic.serverUrl('artist', id) };
}
// A song from your server saved to your PC: its file as it is on the server (tags, cover and all),
// as "Artist - Title.ext" in the folder asked for.
async function srvDownload(job, o) {
  const ref = subsonic.parseServerUrl(o.url);
  const acc = srvAcc();
  if (!ref || ref.type !== 'song') throw new Error('Not a song on your server.');
  if (!acc) throw new Error('Sign in to your music server again (Player → My server).');
  const sng = await srvSong(ref.id);
  const ext = String(sng.suffix || path.extname(sng.path || '').slice(1) || 'mp3').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'mp3';
  const name = music.safeName([sng.artist, sng.title].filter(Boolean).join(' - '), 'Song');
  const outDir = o.outDir && isDir(o.outDir) ? o.outDir : musicDownloadDir();
  fs.mkdirSync(outDir, { recursive: true });
  let out = path.join(outDir, `${name}.${ext}`);
  for (let n = 2; isFile(out); n++) out = path.join(outDir, `${name} (${n}).${ext}`);
  job.status(`Downloading ${sng.title || 'the song'} from your server`);
  const ctl = new AbortController();
  const stop = setInterval(() => { if (job.cancelled) ctl.abort(); }, 300);
  try {
    const res = await net.fetch(subsonic.restUrl(acc, 'download', { id: ref.id }), { signal: ctl.signal });
    if (!res.ok || /json|xml/.test(res.headers.get('content-type') || '')) throw new Error(`Your server didn't send the file (${res.status}). Downloads may be turned off for your user.`);
    const total = Number(res.headers.get('content-length')) || Number(sng.size) || 0;
    const part = `${out}.part`;
    const file = fs.createWriteStream(part);
    let got = 0;
    for await (const chunk of res.body) {
      got += chunk.length;
      if (!file.write(Buffer.from(chunk))) await new Promise((r) => file.once('drain', r));
      if (total) job.progress((got / total) * 100);
    }
    await new Promise((r, f) => file.end((e) => (e ? f(e) : r())));
    moveFile(part, out);
  } catch (e) {
    try { fs.rmSync(`${out}.part`, { force: true }); } catch { /* none */ }
    throw job.cancelled ? new Error('Cancelled') : e;
  } finally { clearInterval(stop); }
  job.progress(100);
  job.status('Done');
  return [out];
}
// A song's details (its file's format), for streaming and downloading.
async function srvSong(id) { const r = await srvCall('getSong', { id }); if (!r.song) throw new Error('Not found on your server.'); return r.song; }
// Covers: nbcover://art/<id>?size=<px>, fetched from the server with your sign-in.
app.whenReady().then(() => {
  require('electron').protocol.handle('nbcover', async (req) => {
    try {
      const u = new URL(req.url);
      const id = decodeURIComponent(u.pathname.replace(/^\//, ''));
      const acc = srvAcc();
      if (!acc || !id) return new Response('', { status: 404 });
      const size = Math.max(32, Math.min(1200, Number(u.searchParams.get('size')) || 300));
      const r = await net.fetch(subsonic.restUrl(acc, 'getCoverArt', { id, size }), { signal: AbortSignal.timeout(20000) });
      if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) return new Response('', { status: 404 });
      return new Response(r.body, { status: 200, headers: { 'Content-Type': r.headers.get('content-type'), 'Cache-Control': 'max-age=86400' } });
    } catch { return new Response('', { status: 404 }); }
  });
}).catch(() => {});
// Signing in from your browser: Nabbit opens the site there and waits (15 minutes at most) for the
// Nabbit browser extension to hand over your sign-in for that site (bridge.js /v1/session; it only
// sends one while Nabbit lists the service as awaited). → the account, or { needExtension } when no
// browser is connected.
const signinWaits = new Map(); // service → { resolve, timer }
function waitForBrowserSignin(service, url) {
  if (!extBridge || !extBridge.clients().length) return Promise.resolve({ signedIn: false, needExtension: true });
  const old = signinWaits.get(service);
  if (old) { clearTimeout(old.timer); old.resolve(null); }
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { signinWaits.delete(service); resolve(null); }, 15 * 60 * 1000);
    signinWaits.set(service, { resolve: (v) => { done = true; clearTimeout(timer); clearTimeout(page); signinWaits.delete(service); resolve(v); }, timer });
    // Already signed in there, with the extension allowed: it hands the sign-in over by itself within a
    // few seconds, and no page needs opening. Otherwise the site opens in your browser to sign in.
    const page = setTimeout(() => { if (!done) shell.openExternal(url); }, 6000);
  });
}
ipcMain.handle('signin-cancel', (_e, service) => { const w = signinWaits.get(service); if (w) w.resolve(null); });
async function takeSession({ service, cookies }) {
  const w = signinWaits.get(service);
  if (!w) return false;
  if (service === 'soundcloud') {
    const c = cookies.find((x) => x.name === 'oauth_token' && /soundcloud\.com$/i.test(String(x.domain || '').replace(/^\./, '')));
    if (!c || !/^[\w.-]{10,200}$/.test(c.value)) return false;
    await scSignedIn(c.value);
    if (!scAccountInfo().signedIn) return false;
    w.resolve(scAccountInfo());
  } else if (service === 'youtube') {
    const ses = ytSes();
    let n = 0;
    for (const c of cookies) {
      const domain = String(c.domain || '');
      if (!/(^|\.)youtube\.com$/i.test(domain.replace(/^\./, ''))) continue;
      try {
        await ses.cookies.set({ url: `https://${domain.replace(/^\./, '')}${c.path || '/'}`, name: c.name, value: c.value, domain: domain.startsWith('.') ? domain : undefined,
          path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly, expirationDate: c.expirationDate || Math.floor(Date.now() / 1000) + 365 * 86400,
          sameSite: ({ no_restriction: 'no_restriction', lax: 'lax', strict: 'strict' })[c.sameSite] || 'unspecified' });
        n++;
      } catch { /* that one's refused */ }
    }
    if (!n || !(await ytSapisid())) return false;
    await ytKeepCookies();
    const a = accountsRead();
    a.ytmusic = { on: true };
    accountsWrite(a);
    await ytmWho().catch(() => {});
    w.resolve(ytmAccountInfo());
  } else if (service === 'spotify') {
    if (!(await spWebSignedIn(cookies))) return false;
    w.resolve(spAccountInfo());
  } else return false;
  showWindow();
  return true;
}
// A SoundCloud sign-in (from either way of signing in) kept, with your name.
async function scSignedIn(token) {
  const token1 = await enc(token);
  const a = accountsRead();
  a.soundcloud = { token: token1 };
  accountsWrite(a);
  try {
    const me = await scApi('me');
    const all = accountsRead();
    all.soundcloud = { ...all.soundcloud, id: me.id, name: me.username || me.full_name || null, avatar: soundcloud.bigArt(me.avatar_url), url: me.permalink_url || null };
    accountsWrite(all);
  } catch (e) { if (e.message === 'signed-out') { const all = accountsRead(); delete all.soundcloud; accountsWrite(all); } }
}
ipcMain.handle('sc-account', () => scAccountInfo());
ipcMain.handle('sc-signin', async (_e, how) => {
  if (how === 'browser') return (await waitForBrowserSignin('soundcloud', 'https://soundcloud.com/')) || scAccountInfo();
  const token = await signInWindow({
    partition: SC_PART, url: 'https://soundcloud.com/signin', title: 'Sign in to SoundCloud',
    ready: async (ses) => { const c = (await ses.cookies.get({ name: 'oauth_token' })).find((x) => /soundcloud\.com$/i.test(String(x.domain || '').replace(/^\./, ''))); return c && c.value ? c.value : null; },
  });
  if (!token) return scAccountInfo();
  await scSignedIn(token);
  return scAccountInfo();
});
ipcMain.handle('sc-signout', async () => {
  const a = accountsRead();
  delete a.soundcloud;
  accountsWrite(a);
  try { await require('electron').session.fromPartition(SC_PART).clearStorageData(); } catch { /* fine */ }
  return scAccountInfo();
});
// Your home: SoundCloud's picks for you, your feed, recently played, likes, playlists (all at once;
// a list that fails is left out).
ipcMain.handle('sc-home', async () => {
  const a = accountsRead().soundcloud;
  if (!a || !a.token) throw new Error('signed-out');
  let id = a.id;
  if (!id) { const me = await scApi('me'); id = me.id; const all = accountsRead(); all.soundcloud = { ...all.soundcloud, id, name: me.username || null, avatar: soundcloud.bigArt(me.avatar_url), url: me.permalink_url || null }; accountsWrite(all); }
  const get = (p, q) => scApi(p, q).catch((e) => { if (e.message === 'signed-out') throw e; console.warn('SoundCloud home:', p, e.message); return null; });
  const [selections, stream, history, likes, library, followings] = await Promise.all([
    get('mixed-selections', { limit: 10 }), get('stream', { limit: 50 }), get('me/play-history/tracks', { limit: 30 }),
    get(`users/${id}/track_likes`, { limit: 60 }), get('me/library/all', { limit: 60 }), get(`users/${id}/followings`, { limit: 60 }),
  ]);
  return { account: scAccountInfo(), ...soundcloud.parseHome({ selections, stream, history, likes, library, followings }) };
});
// A SoundCloud track's waveform: its heights (0..1) in `bins` bars, from the JSON beside the picture its
// waveform_url names (wave.sndcdn.com/…_m.png → …_m.json). Kept for the session.
const scWaves = new Map();
ipcMain.handle('sc-wave', async (_e, url, bins = 160) => {
  if (typeof url !== 'string' || !/^https:\/\/(wave|wavis)\.sndcdn\.com\/[\w./-]+$/.test(url)) return null;
  const n = Math.max(20, Math.min(600, Number(bins) || 160));
  const src = url.replace(/\.png$/, '.json');
  const k = `${src}|${n}`;
  if (!scWaves.has(k)) {
    scWaves.set(k, (async () => {
      const r = await net.fetch(src, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const all = Array.isArray(j.samples) ? j.samples.map(Number).filter(Number.isFinite) : [];
      if (!all.length) return null;
      const top = Number(j.height) > 0 ? Number(j.height) : Math.max(...all) || 1;
      const out = [];
      for (let i = 0; i < n; i++) {
        const a = Math.floor((i * all.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * all.length) / n));
        let m = 0; for (let x = a; x < b && x < all.length; x++) m = Math.max(m, all[x]);
        out.push(Math.round(Math.min(1, m / top) * 1000) / 1000);
      }
      return out;
    })().catch(() => { scWaves.delete(k); return null; }));
    if (scWaves.size > 400) scWaves.delete(scWaves.keys().next().value);
  }
  return scWaves.get(k);
});
// A SoundCloud song's timed comments (the ones left at a moment of it), for its waveform in the feed.
// → [{ at (s), author, avatar, text }], up to 200, kept for 10 minutes.
const scWaveNotes = new Map();
ipcMain.handle('sc-wave-comments', async (_e, trackId) => {
  const id = Number(trackId);
  if (!Number.isInteger(id) || id <= 0) return [];
  const hit = scWaveNotes.get(id);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.out;
  const json = await soundcloudJson((cid) => soundcloud.commentsUrl(id, cid, 200)).catch(() => null);
  const out = json ? soundcloud.parseComments(json).comments.filter((c) => c.at != null && c.at >= 0)
    .map((c) => ({ at: c.at, author: c.author, avatar: c.avatar, text: c.text.slice(0, 300) })) : [];
  if (json) scWaveNotes.set(id, { at: Date.now(), out });
  if (scWaveNotes.size > 200) scWaveNotes.delete(scWaveNotes.keys().next().value);
  return out;
});
// ---------- Your SoundCloud likes, reposts and comments, from Nabbit (src/sc-sync.js) ----------
// Through your sign-in, like the website does. A song: { id } or { url } (its id looked up).
// What happened with your likes, reposts and comments: userData\\soundcloud-log.txt (the newest 128 KB).
function scLog(line) {
  try {
    const f = path.join(app.getPath('userData'), 'soundcloud-log.txt');
    fs.appendFileSync(f, `${new Date().toISOString()} ${String(line).replace(/OAuth \S+/g, 'OAuth …')}\n`);
    const st = fs.statSync(f);
    if (st.size > 256 * 1024) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(-128 * 1024));
  } catch { /* not written */ }
}
ipcMain.on('sc-log', (_e, line) => scLog(`[app] ${String(line).slice(0, 500)}`));
// Sent by the Nabbit browser extension, on soundcloud.com in your browser, where you're signed in:
// SoundCloud's bot check turns away requests that don't come from a real visit to the site. Each one is
// an action you pressed (like, unlike, repost, take back, comment), on one track; the extension asks
// for them (it checks every few seconds), does them there and says how each went (bridge.js).
const SC_EXT_MIN = '0.9.0';
const scJobQ = new Map(); // id → { job, taken, resolve, reject, timer }
const scJobs = {
  count: () => [...scJobQ.values()].filter((j) => !j.taken).length,
  take: () => { const out = []; for (const j of scJobQ.values()) if (!j.taken) { j.taken = Date.now(); out.push(j.job); } return out; },
  done: (id, r) => { const j = scJobQ.get(id); if (!j) return; scJobQ.delete(id); clearTimeout(j.timer); j.resolve(r); },
};
function scExtReady() {
  if (!extBridge) return false;
  const newer = (v) => { const x = String(v || '0').split('.').map(Number), y = SC_EXT_MIN.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return true; };
  return extBridge.clients().some((c) => c.seen && Date.now() - c.seen < 60000 && newer(c.ext));
}
async function scAct(action, trackId, more = {}) {
  if (!scExtReady()) {
    const any = extBridge && extBridge.clients().some((c) => c.seen && Date.now() - c.seen < 60000);
    throw new Error(any ? 'Update the Nabbit browser extension (Settings → Browser extension) to like, repost and comment.'
      : 'Likes, reposts and comments go through the Nabbit browser extension: open your browser with it connected (Settings → Browser extension).');
  }
  const id = crypto.randomBytes(12).toString('hex');
  const job = { id, action, trackId: Number(trackId), clientId: await soundcloudClientId(false), ...more };
  scLog(`→ extension: ${action} ${trackId}`);
  const r = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { scJobQ.delete(id); reject(new Error("The browser extension didn't answer: is your browser open?")); }, 90000);
    scJobQ.set(id, { job, taken: 0, resolve, reject, timer });
  });
  scLog(`← extension: ${action} ${trackId} → ${r.status} ${r.error || String(r.text || '').replace(/\s+/g, ' ').slice(0, 200)}`);
  if (r.error) throw new Error(r.error);
  if ((r.status >= 200 && r.status < 300) || (/^un/.test(action) && r.status === 404)) { try { return r.text ? JSON.parse(r.text) : {}; } catch { return {}; } }
  if (/captcha-delivery|datadome/i.test(r.text || '')) throw new Error("SoundCloud wants to check you're a person: it's open in your browser. Do it there, then try again.");
  if (r.status === 401) throw new Error('Sign in to SoundCloud in your browser, then try again.');
  if (r.status === 429) throw new Error('SoundCloud says to slow down: try again in a minute.');
  throw new Error(`SoundCloud answered ${r.status}`);
}
async function scMeId() {
  const a = accountsRead().soundcloud;
  if (!a || !a.token) throw new Error('signed-out');
  if (a.id) return a.id;
  const me = await scApi('me');
  const all = accountsRead(); all.soundcloud = { ...all.soundcloud, id: me.id }; accountsWrite(all);
  return me.id;
}
async function scTrackId(song = {}) {
  const n = Number(song.id);
  if (Number.isInteger(n) && n > 0) return n;
  if (!isSoundCloud(song.url)) throw new Error('Not a SoundCloud song.');
  const t = await soundcloudJson((cid) => soundcloud.resolveUrl(String(song.url).split('?')[0], cid));
  if (!t || t.kind !== 'track' || !t.id) throw new Error("Couldn't find that song on SoundCloud.");
  return Number(t.id);
}
ipcMain.handle('sc-like', async (_e, song, on) => {
  scLog(`like ${on ? 'on' : 'off'} ${JSON.stringify(song)}`);
  const id = await scTrackId(song).catch((e) => { scLog(`  track id: ${e.message}`); throw e; });
  await scAct(on ? 'like' : 'unlike', id);
  return { id, on: !!on };
});
ipcMain.handle('sc-repost', async (_e, song, on) => {
  const id = await scTrackId(song);
  await scAct(on ? 'repost' : 'unrepost', id);
  scReposted = null;
  return { id, on: !!on };
});
// A comment: at (seconds into the song) pins it to that moment; without, it's on the song as a whole.
ipcMain.handle('sc-comment', async (_e, song, text, at = null) => {
  const body = String(text || '').trim().slice(0, 1000);
  if (!body) throw new Error('Write something first.');
  const id = await scTrackId(song);
  const ms = Number.isFinite(Number(at)) && at != null && Number(at) >= 0 ? Math.round(Number(at) * 1000) : null;
  const j = await scAct('comment', id, { text: body, at: ms });
  scWaveNotes.delete(id);
  for (const k of [...commentsFirst.keys()]) if (k.includes('soundcloud.com')) commentsFirst.delete(k);
  return { id: j && j.id ? String(j.id) : null };
});
// Your SoundCloud library's whole lists (the home reads only the first page of each): likes, playlists
// and albums, history, who you follow, page by page (up to 10,000).
const scPaged = async (first, params, take) => {
  const out = [];
  let page = await scApi(first, params);
  for (let n = 0; page && n < 60; n++) {
    for (const x of page.collection || []) { const r = take(x); if (r) out.push(r); }
    if (!page.next_href || out.length >= 10000) break;
    const u = new URL(page.next_href);
    page = await scApi(u.pathname.replace(/^\//, ''), Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'client_id')));
  }
  return out;
};
ipcMain.handle('sc-library-all', async (_e, kind) => {
  const me = await scMeId();
  const uniq = (rows) => { const seen = new Set(); return rows.filter((r) => r && r.url && !seen.has(r.url) && seen.add(r.url)); };
  if (kind === 'likes') return uniq(await scPaged(`users/${me}/track_likes`, { limit: 200 }, (x) => (x && x.track ? soundcloud.parseRow(x.track, 'songs') : null)));
  if (kind === 'history') return uniq(await scPaged('me/play-history/tracks', { limit: 200 }, (x) => (x && x.track ? soundcloud.parseRow(x.track, 'songs') : null)));
  if (kind === 'following') return uniq(await scPaged(`users/${me}/followings`, { limit: 200 }, (u) => soundcloud.parseRow(u, 'artists')));
  if (kind === 'playlists' || kind === 'albums') {
    const all = uniq(await scPaged('me/library/all', { limit: 200 }, (x) => soundcloud.rowFromSet(x && (x.playlist || x.system_playlist))));
    return all.filter((r) => (kind === 'albums' ? r.type === 'albums' : r.type !== 'albums'));
  }
  return [];
});
// Every song you like on SoundCloud (newest first, up to 10,000): for Nabbit's Loved.
ipcMain.handle('sc-likes-all', async () => {
  const me = await scMeId();
  const rows = [];
  let page = await scApi(`users/${me}/track_likes`, { limit: 200 });
  let complete = false;
  for (let n = 0; page && n < 50; n++) {
    for (const x of page.collection || []) { const r = x && x.track ? soundcloud.parseRow(x.track, 'songs') : null; if (r) { r.lovedAt = Date.parse(x.created_at) || null; rows.push(r); } }
    if (!page.next_href) { complete = true; break; }
    const u = new URL(page.next_href);
    // (A page that fails throws: a list cut short isn't taken as songs you unliked.)
    page = await scApi(u.pathname.replace(/^\//, ''), Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'client_id')));
  }
  return { rows, complete };
});
// The songs you've reposted (their ids), for the repost buttons. Kept a few minutes.
let scReposted = null;
ipcMain.handle('sc-reposted', async () => {
  if (scReposted && Date.now() - scReposted.at < 5 * 60 * 1000) return scReposted.ids;
  let ids = [];
  try {
    const j = await scApi('me/track_reposts/ids', { limit: 5000 });
    ids = (j.collection || []).map(Number).filter((n) => n > 0);
  } catch {
    const me = await scMeId();
    let page = await scApi(`stream/users/${me}/reposts`, { limit: 200 }).catch(() => null);
    for (let n = 0; page && n < 5; n++) {
      for (const x of page.collection || []) if (x && x.track && x.track.id) ids.push(Number(x.track.id));
      if (!page.next_href) break;
      const u = new URL(page.next_href);
      page = await scApi(u.pathname.replace(/^\//, ''), Object.fromEntries([...u.searchParams].filter(([k]) => k !== 'client_id'))).catch(() => null);
    }
  }
  scReposted = { at: Date.now(), ids };
  return ids;
});
// A set's or mix's songs, in order (for playing it): the whole ones, then the rest looked up 50 at a time.
ipcMain.handle('sc-set-tracks', (_e, ref = {}) => scSetTracks(ref));
async function scSetTracks(ref = {}) {
  let set;
  if (ref.urn && /^soundcloud:system-playlists:/.test(ref.urn)) set = await scApi(`system-playlists/${encodeURIComponent(ref.urn)}`);
  else if (ref.id) set = await scApi(`playlists/${encodeURIComponent(ref.id)}`, { representation: 'full' }, { auth: !!scToken() });
  else if (ref.url) set = await scApi('resolve', { url: ref.url }, { auth: !!scToken() });
  else throw new Error('Nothing to play.');
  const { whole, missing } = soundcloud.setTracks(set);
  const byId = new Map(whole.map((t) => [t.id, t]));
  for (let i = 0; i < missing.length && i < 500; i += 50) {
    const got = await scApi('tracks', { ids: missing.slice(i, i + 50).join(',') }, { auth: !!scToken() }).catch(() => []);
    for (const t of Array.isArray(got) ? got : []) byId.set(t.id, t);
  }
  return (set.tracks || []).map((t) => byId.get(t && t.id)).filter(Boolean).map((t) => soundcloud.parseRow(t, 'songs')).filter(Boolean);
}

// YouTube Music: your Google sign-in's cookies, in the sign-in window's own storage (they stay there;
// Nabbit only notes that you're signed in, and your name).
const YT_PART = 'persist:nabbit-ytmusic';
const ytSes = () => require('electron').session.fromPartition(YT_PART);
async function ytKeys() {
  const all = await ytSes().cookies.get({ domain: 'youtube.com' });
  const v = (n) => { const c = all.find((x) => x.name === n); return c ? c.value : null; };
  return { sapisid: v('SAPISID'), p1: v('__Secure-1PAPISID'), p3: v('__Secure-3PAPISID') };
}
async function ytSapisid() { const k = await ytKeys(); return k.sapisid || k.p3 || null; }
function ytmExpired() { const a = accountsRead(); if (a.ytmusic) { a.ytmusic.expired = true; accountsWrite(a); } }
async function ytmAuthed(req) {
  const keys = await ytKeys();
  if (!keys.sapisid && !keys.p3) throw new Error('signed-out');
  const res = await ytSes().fetch(req.url, { ...req.init, headers: { ...req.init.headers, ...ytmusic.authHeaders(keys) }, credentials: 'include', signal: AbortSignal.timeout(20000) });
  if (res.status === 401 || res.status === 403) { ytmExpired(); throw new Error('signed-out'); }
  if (!res.ok) throw new Error(`YouTube Music answered ${res.status}`);
  const json = await res.json();
  // Answered, but as nobody (the sign-in was dropped): say so, rather than show a stranger's home.
  if (ytmusic.loggedIn(json) === false) { ytmExpired(); throw new Error('signed-out'); }
  return json;
}
// Cookies handed over from the browser that end with the browser session would be gone after a
// restart: they're kept for a year here (Google ends the sign-in when it should), and written out at once.
async function ytKeepCookies() {
  const ses = ytSes();
  try { await ses.cookies.flushStore(); } catch { /* written later */ }
}
function ytmAccountInfo() {
  const a = accountsRead().ytmusic;
  return a && a.on && !a.expired ? { signedIn: true, name: a.name || null, avatar: a.avatar || null } : { signedIn: false, expired: !!(a && a.expired) };
}
async function ytmWho() {
  try {
    const who = ytmusic.parseAccount(await ytmAuthed(ytmusic.accountMenuRequest()));
    if (who) { const a = accountsRead(); a.ytmusic = { ...(a.ytmusic || {}), on: true, expired: false, name: who.name, avatar: who.avatar }; accountsWrite(a); }
  } catch (e) { if (e.message === 'signed-out') throw e; }
}
ipcMain.handle('ytm-account', () => ytmAccountInfo());
ipcMain.handle('ytm-signin', async (_e, how) => {
  if (how === 'browser') return (await waitForBrowserSignin('youtube', 'https://music.youtube.com/')) || ytmAccountInfo();
  const ok = await signInWindow({
    partition: YT_PART, title: 'Sign in to YouTube Music',
    url: 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true&continue=https%3A%2F%2Fmusic.youtube.com%2F',
    // Signed in once YouTube has set its session cookies and you're back on YouTube Music.
    ready: async (ses) => { const all = await ses.cookies.get({ domain: 'youtube.com' }); return all.some((x) => x.name === 'SAPISID' || x.name === '__Secure-3PAPISID') ? true : null; },
  });
  if (!ok) return ytmAccountInfo();
  await ytKeepCookies();
  const a = accountsRead();
  a.ytmusic = { on: true };
  accountsWrite(a);
  await ytmWho().catch(() => {});
  return ytmAccountInfo();
});
ipcMain.handle('ytm-signout', async () => {
  const a = accountsRead();
  delete a.ytmusic;
  accountsWrite(a);
  try { await ytSes().clearStorageData(); } catch { /* fine */ }
  return ytmAccountInfo();
});
ipcMain.handle('ytm-home', async () => {
  if (!ytmAccountInfo().signedIn) throw new Error('signed-out');
  if (!accountsRead().ytmusic.name) await ytmWho().catch(() => {});
  const get = (id) => ytmAuthed(ytmusic.browseRequest(id)).catch((e) => { if (e.message === 'signed-out') throw e; console.warn('YouTube Music home:', id, e.message); return null; });
  const [home, history, liked, playlists] = await Promise.all([get('FEmusic_home'), get('FEmusic_history'), get('FEmusic_liked_videos'), get('FEmusic_liked_playlists')]);
  if (!home && !history && !liked && !playlists) throw new Error("Couldn't reach YouTube Music.");
  return { account: ytmAccountInfo(), ...ytmusic.parseHome({ home, history, liked, playlists }) };
});
// A playlist's or album's songs, read signed in (your own and private ones too). [] when it can't.
ipcMain.handle('ytm-set-tracks', (_e, url) => ytmSetTracks(url));
async function ytmSetTracks(url) {
  const id = ytmusic.browseIdOf(url);
  if (!id) return [];
  const read = ytmAccountInfo().signedIn ? ytmAuthed : async (req) => { const r = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20000) }); return r.ok ? r.json() : null; };
  let first;
  try { first = await read(ytmusic.browseRequest(id)); } catch { return []; }
  if (!first) return [];
  // The rest of a long playlist, 100 songs a time (up to 10,000).
  const more = [];
  let token = ytmusic.setContinuation(first), legacy = false;
  for (let n = 0; token && n < 100; n++) {
    let page = null;
    try { page = await read(ytmusic.continuationRequest(token, legacy)); } catch { page = null; }
    // The newer form gave nothing: the older one, once.
    if ((!page || !ytmusic.parseSearch(page, 'songs').length) && !legacy) {
      legacy = true;
      try { page = await read(ytmusic.continuationRequest(token, true)); } catch { page = null; }
    }
    if (!page) break;
    more.push(page);
    const next = ytmusic.setContinuation(page);
    if (!next || next === token) break;
    token = next;
  }
  const rows = ytmusic.parseSetPage(first, more);
  // Fewer songs than the playlist says it has (YouTube changed how the rest is asked for, again): the
  // rest as yt-dlp lists it (it pages through on its own), after the ones read here.
  const want = ytmusic.setCount(first);
  if (/^VL/.test(id) && rows.length >= 90 && (!want || want > rows.length + 2)) {
    try {
      const j = await ytDlpJson(`https://www.youtube.com/playlist?list=${id.slice(2)}`, ['--flat-playlist'], 240000, { shared: false }); // (www: yt-dlp pages through it; music. stops at 100)
      const vid = (u) => (/[?&]v=([\w-]{11})/.exec(String(u || '')) || [])[1];
      const have = new Set(rows.map((r) => vid(r.url)).filter(Boolean));
      const extra = (j.entries || []).filter((e) => e && e.id && !have.has(e.id)).map((e) => ({
        url: `https://music.youtube.com/watch?v=${e.id}`, title: e.title || 'Unknown song',
        artist: String(e.channel || e.uploader || '').replace(/\s+-\s+Topic$/i, '') || null, duration: Number(e.duration) || null,
        thumbnail: (Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1].url : null) || `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
      }));
      if (extra.length) return [...rows, ...extra];
    } catch (e) { console.warn('Playlist (yt-dlp):', e.message); }
  }
  return rows;
}

// ---------- Playlist Converter (Converter → Playlists; downloader/playlist-convert.js) ----------
// Reads a playlist (a link, one of your Nabbit playlists, or a pasted list), finds each song on the
// place you pick, and makes the playlist there: in your YouTube Music or SoundCloud account (signed in
// under Player), as a Nabbit playlist of your own files, or as a file (M3U8, CSV, text).
const plc = require('./downloader/playlist-convert');
const plcSong = (t) => ({ title: String(t.title || '').slice(0, 300), artist: String(t.artist || '').slice(0, 300), album: String(t.album || '').slice(0, 300),
  duration: Number(t.duration) || null, url: typeof t.url === 'string' ? t.url : null, path: typeof t.path === 'string' ? t.path : null });
// → { title, from, thumbnail, tracks: [{ title, artist, album, duration, url, path }] }
ipcMain.handle('plc-read', async (_e, input = {}) => {
  if (input.playlistId) {
    let list = [];
    try { list = playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8'))); } catch { /* none */ }
    const pl = list.find((x) => x.id === input.playlistId);
    if (!pl) throw new Error('That playlist is gone.');
    const tracks = pl.items.map((p) => (playerCore.isStreamItem(p) ? { ...(pl.songs[p] || {}), url: p } : (libTrack(p) || { path: p, title: path.parse(p).name })))
      .map((t) => plcSong({ ...t, path: t.url ? null : t.path }));
    return { title: pl.name, from: 'Nabbit', thumbnail: null, tracks };
  }
  const text = String(input.text || '').trim();
  if (!text) throw new Error('Paste a playlist link or a list of songs.');
  if (!plc.isLink(text)) {
    const tracks = plc.parseTextList(text).map(plcSong);
    if (!tracks.length) throw new Error("Couldn't find any songs in that list. Put one song per line, like “Artist - Title”.");
    return { title: 'My playlist', from: 'your list', thumbnail: null, tracks };
  }
  const url = text;
  const site = drm.siteName(url);
  if (site) {
    let meta;
    try { meta = await drmMeta(url); } catch (e) { throw new Error(`Couldn't read that ${site} link (${e.message}).`); }
    const tracks = (meta.tracks && meta.tracks.length ? meta.tracks : meta.kind === 'track' ? [meta] : []).map(plcSong);
    if (!tracks.length) throw new Error(`${site}'s page didn't list the songs. If the playlist is private, make it public (or paste the songs as a list).`);
    return { title: meta.title || 'Playlist', from: site, thumbnail: meta.thumbnail || null, tracks };
  }
  // YouTube Music / YouTube: as you see it (your private playlists too, when signed in).
  if (/youtube\.com|youtu\.be/i.test(url) && /[?&]list=|\/browse\//.test(url)) {
    const rows = await ytmSetTracks(url).catch(() => []);
    if (rows.length) return { title: 'Playlist', from: 'YouTube Music', thumbnail: null, tracks: rows.map(plcSong), ...(await plcTitle(url)) };
  }
  if (isSoundCloud(url) && /\/sets\//.test(url)) {
    const rows = await scSetTracks({ url }).catch(() => []);
    if (rows.length) return { title: 'Playlist', from: 'SoundCloud', thumbnail: null, tracks: rows.map(plcSong), ...(await plcTitle(url)) };
  }
  const res = await muInfo(url);
  const from = isSoundCloud(url) ? 'SoundCloud' : /youtube\.com|youtu\.be/i.test(url) ? 'YouTube' : new URL(url).hostname.replace(/^www\./, '');
  if (res.kind === 'album') {
    const a = res.album;
    return { title: a.title || 'Playlist', from, thumbnail: a.thumbnail || null,
      tracks: (a.entries || []).map((e) => plcSong({ ...e, artist: e.artist || a.artist, album: a.kind === 'Album' ? a.title : '' })) };
  }
  const i = res.info;
  return { title: i.track || i.title, from, thumbnail: i.thumbnail || null, tracks: [plcSong({ title: i.track || i.title, artist: i.artist || i.uploader, album: i.album, duration: i.duration, url })] };
});
// A list's own title and cover (yt-dlp's quick look), when the reader above didn't give them.
async function plcTitle(url) {
  try {
    const j = await ytDlpJson(url, ['--flat-playlist', '--playlist-end', '1'], 45000, { shared: false });
    return { ...(j.title ? { title: j.title } : {}), ...(j.thumbnails && j.thumbnails.length ? { thumbnail: j.thumbnails[j.thumbnails.length - 1].url } : {}) };
  } catch { return {}; }
}
// One song on the place you picked → { row, loose } or null. loose: matched without its length (check it).
ipcMain.handle('plc-find', (_e, target, t = {}) => plcFindOne(target, t));
// Picking a song by hand (Check these): your songs most like it, or like the words typed.
ipcMain.handle('plc-local-near', (_e, t = {}, q = '') => plc.nearLocal({ title: String(t.title || ''), artist: String(t.artist || ''), duration: Number(t.duration) || null }, Object.values(libLoad().tracks), 8, String(q || '').slice(0, 200)).map(plcSong));
async function plcFindOne(target, t = {}) {
  const want = { kind: 'track', title: String(t.title || ''), artist: String(t.artist || ''), duration: Number(t.duration) || null };
  if (!want.title) return null;
  if (target === 'library' || target === 'nabbit') {
    const x = plc.matchLocal(want, Object.values(libLoad().tracks));
    if (x) return { row: plcSong(x), loose: false, have: target === 'nabbit' };
    if (target === 'library') return null;
  }
  const look = async (w) => {
    if (target === 'soundcloud') {
      const split = better.splitTitle(w.title, w.artist || null);
      const rows = await soundcloudSearch(`${split.artist ? `${split.artist} ` : ''}${music.searchTitle(split.title)}`.slice(0, 200), 'songs');
      return better.pickMatch(rows, { ...w, title: split.title, artist: split.artist });
    }
    return w.kind === 'album' ? ytmRow(await findOnYtm(w)) : findSong(w);
  };
  // A Nabbit playlist downloads what you don't have, and a streamed one plays it from there (never your
  // files): from YouTube Music, else SoundCloud.
  const places = target === 'nabbit' || target === 'stream' ? ['ytmusic', 'soundcloud'] : [target];
  const lookAll = async (w) => { for (const t of places) { target = t; const r = await look(w).catch(() => null); if (r) return r; } return null; };
  try {
    let row = await lookAll(want), loose = false;
    if (!row && want.duration) { row = await lookAll({ ...want, duration: null }); loose = !!row; }
    return row ? { row: { ...plcSong(row), id: row.id || null, thumbnail: row.thumbnail || null }, loose } : null;
  } catch (e) {
    console.warn('Playlist Converter lookup failed:', e.message);
    return null;
  }
}
ipcMain.handle('plc-accounts', () => ({ ytmusic: ytmAccountInfo(), soundcloud: scAccountInfo() }));
// Makes the playlist. → { url } (YouTube Music / SoundCloud) or { file }. (A Nabbit playlist is made by Player mode.)
ipcMain.handle('plc-create', async (_e, target, o = {}) => {
  const name = String(o.name || 'Playlist').trim().slice(0, 150) || 'Playlist';
  const rows = (Array.isArray(o.rows) ? o.rows : []).slice(0, 10000);
  if (target === 'ytmusic') {
    const ids = [...new Set(rows.map((r) => plc.videoIdOf(r.url)).filter(Boolean))];
    if (!ids.length) throw new Error('No songs to add.');
    const base = ytmusic.browseRequest('x');
    let res;
    try { res = await ytmAuthed(plc.ytmCreateRequest(base, name, ids, o.privacy, o.description || 'Made with Nabbit')); } catch (e) {
      if (e.message === 'signed-out') throw new Error('Sign in to YouTube Music first (Player → YouTube Music).');
      throw e;
    }
    const id = res && res.playlistId;
    if (!id) throw new Error("YouTube Music didn't make the playlist. Try again.");
    // More than 200 songs: the rest are added in batches.
    for (let i = 200; i < ids.length; i += 100) await ytmAuthed(plc.ytmAddRequest(base, id, ids.slice(i, i + 100)));
    plSyncRemember(o.source, { target, remoteId: id, url: plc.ytmPlaylistUrl(id), name }, (l) => plc.videoIdOf(l.url));
    return { url: plc.ytmPlaylistUrl(id), count: ids.length };
  }
  if (target === 'soundcloud') {
    const token = scToken();
    if (!token) throw new Error('Sign in to SoundCloud first (Player → SoundCloud).');
    const ids = [...new Set(rows.map((r) => Number(r.id)).filter((n) => n > 0))];
    if (!ids.length) throw new Error('No songs to add.');
    let last = '';
    for (const fresh of [false, true]) {
      const url = soundcloud.apiUrl('playlists', await soundcloudClientId(fresh));
      const res = await net.fetch(url, { method: 'POST', headers: { Authorization: `OAuth ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(plc.scCreateBody(name, ids, o.privacy === 'PUBLIC' ? 'public' : 'private')), signal: AbortSignal.timeout(30000) });
      if (res.ok) {
        const j = await res.json();
        if (j.id) plSyncRemember(o.source, { target, remoteId: String(j.id), url: j.permalink_url || '', name }, (l) => (Number(l.id) > 0 ? String(l.id) : null));
        return { url: j.permalink_url || j.uri || '', count: ids.length };
      }
      if (res.status === 401 && fresh) { const a = accountsRead(); if (a.soundcloud) { a.soundcloud.expired = true; accountsWrite(a); } throw new Error('Sign in to SoundCloud again (Player → SoundCloud).'); }
      last = `SoundCloud answered ${res.status}`;
      if (res.status !== 401 && res.status !== 403) break;
    }
    throw new Error(last || "SoundCloud didn't make the playlist.");
  }
  if (['m3u8', 'csv', 'txt'].includes(target)) {
    const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim() || 'Playlist';
    const r = await dialog.showSaveDialog(win, { title: 'Save playlist', defaultPath: path.join(app.getPath('music'), `${safe}.${target}`),
      filters: [{ name: { m3u8: 'M3U8 playlist', csv: 'CSV', txt: 'Text' }[target], extensions: [target] }] });
    if (r.canceled || !r.filePath) return null;
    const out = target === 'm3u8' ? plc.toM3U(name, rows) : target === 'csv' ? plc.toCSV(rows) : plc.toText(rows);
    fs.writeFileSync(r.filePath, target === 'csv' ? `\ufeff${out}` : out, 'utf8');
    return { file: r.filePath, count: rows.length };
  }
  throw new Error('Pick where to make the playlist.');
});

// ---------- Sync (Player → a playlist → Sync; downloader/playlist-convert.js syncPlan) ----------
// userData/pl-sync.json: { <Nabbit playlist id>: [{ target, remoteId, url, name, at, items: { key → id }, miss: { key → time } }] }
const plSyncFile = () => path.join(app.getPath('userData'), 'pl-sync.json');
function plSyncRead() { try { return JSON.parse(fs.readFileSync(plSyncFile(), 'utf8')) || {}; } catch { return {}; } }
function plSyncWrite(all) { try { fs.writeFileSync(plSyncFile(), JSON.stringify(all)); } catch (e) { console.warn('Playlist sync:', e.message); } }
// After the Converter made one of your playlists somewhere: what went there as what.
function plSyncRemember(source, link, idOf) {
  if (!source || typeof source.playlistId !== 'string' || !Array.isArray(source.links)) return;
  const items = {};
  for (const l of source.links.slice(0, 10000)) { if (!l || typeof l.key !== 'string') continue; const id = idOf(l); if (id) items[l.key] = id; }
  const all = plSyncRead();
  const list = (all[source.playlistId] || []).filter((x) => !(x.target === link.target && x.remoteId === link.remoteId));
  list.push({ ...link, at: Date.now(), items, miss: {} });
  all[source.playlistId] = list.slice(-6);
  plSyncWrite(all);
}
// A Nabbit playlist's songs now: [{ key, title, artist, album, duration }].
function plSyncTracks(id) {
  let list = [];
  try { list = playerCore.normalizePlaylists(JSON.parse(fs.readFileSync(plFile(), 'utf8'))); } catch { /* none */ }
  const pl = list.find((x) => x.id === id);
  if (!pl) return null;
  return pl.items.map((p) => { const t = playerCore.isStreamItem(p) ? { ...(pl.songs[p] || {}), url: p } : (libTrack(p) || { path: p, title: path.parse(p).name }); return { ...plcSong(t), key: p }; });
}
ipcMain.handle('pl-sync-info', (_e, id) => (plSyncRead()[id] || []).map((x) => ({ target: x.target, url: x.url, name: x.name, at: x.at, count: Object.keys(x.items || {}).length })));
ipcMain.handle('pl-sync-forget', (_e, id, target, url) => { const all = plSyncRead(); all[id] = (all[id] || []).filter((x) => !(x.target === target && x.url === url)); if (!all[id].length) delete all[id]; plSyncWrite(all); return true; });
// → [{ target, name, url, added, removed, missing, error? }]
ipcMain.handle('pl-sync', async (e, id) => {
  const tracks = plSyncTracks(id);
  if (!tracks) throw new Error('That playlist is gone.');
  const all = plSyncRead();
  const links = all[id] || [];
  if (!links.length) throw new Error('This playlist hasn’t been made anywhere else yet (Convert to…).');
  const out = [];
  const tell = (text) => { try { e.sender.send('pl-sync-progress', { id, text }); } catch { /* gone */ } };
  for (const link of links) {
    const r = { target: link.target, name: link.name, url: link.url, added: 0, removed: 0, missing: 0 };
    try {
      const plan = plc.syncPlan(tracks, link);
      link.miss = link.miss || {};
      // The new songs, found there.
      const found = [];
      for (let i = 0; i < plan.add.length; i++) {
        tell(`${link.target === 'ytmusic' ? 'YouTube Music' : 'SoundCloud'}: finding ${i + 1} of ${plan.add.length}…`);
        const f = await plcFindOne(link.target, plan.add[i]);
        const rid = f && f.row ? (link.target === 'ytmusic' ? plc.videoIdOf(f.row.url) : (Number(f.row.id) > 0 ? String(f.row.id) : null)) : null;
        if (rid) found.push({ key: plan.add[i].key, id: rid }); else { link.miss[plan.add[i].key] = Date.now(); r.missing++; }
      }
      if (link.target === 'ytmusic') {
        const base = ytmusic.browseRequest('x');
        const ids = [...new Set(found.map((x) => x.id))];
        for (let i = 0; i < ids.length; i += 100) await ytmAuthed(plc.ytmAddRequest(base, link.remoteId, ids.slice(i, i + 100)));
        if (plan.remove.length) {
          // Where each song sits in the playlist there (needed to take it off).
          const browse = `VL${String(link.remoteId).replace(/^VL/, '')}`;
          const first = await ytmAuthed(ytmusic.browseRequest(browse));
          const pages = [first];
          let token = ytmusic.setContinuation(first);
          for (let n = 0; token && n < 100; n++) { const pg = await ytmAuthed(ytmusic.continuationRequest(token, false)).catch(() => null); if (!pg) break; pages.push(pg); const nx = ytmusic.setContinuation(pg); if (!nx || nx === token) break; token = nx; }
          const at = plc.ytmSetIds(pages);
          // The same song kept on for another of your songs stays.
          const still = new Set(Object.entries(link.items).filter(([k]) => !plan.remove.some((x) => x.key === k)).map(([, v]) => v));
          const pairs = [];
          for (const x of plan.remove) if (!still.has(x.id)) for (const sv of at.get(x.id) || []) pairs.push({ videoId: x.id, setVideoId: sv });
          for (let i = 0; i < pairs.length; i += 100) await ytmAuthed(plc.ytmRemoveRequest(base, link.remoteId, pairs.slice(i, i + 100)));
        }
      } else if (link.target === 'soundcloud') {
        const token = scToken();
        if (!token) throw new Error('Sign in to SoundCloud first (Player → SoundCloud).');
        const set = await scApi(`playlists/${encodeURIComponent(link.remoteId)}`, { representation: 'id' }, { auth: true });
        const now = (set.tracks || []).map((t) => String(t && t.id)).filter((x) => x && x !== 'undefined');
        const drop = new Set(plan.remove.map((x) => String(x.id)));
        const next = [...now.filter((x) => !drop.has(x)), ...found.map((x) => x.id).filter((x) => !now.includes(x))].slice(0, 500).map(Number);
        const res = await net.fetch(soundcloud.apiUrl(`playlists/${encodeURIComponent(link.remoteId)}`, await soundcloudClientId(false)), { method: 'PUT',
          headers: { Authorization: `OAuth ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ playlist: { tracks: next } }), signal: AbortSignal.timeout(30000) });
        if (res.status === 401) throw new Error('Sign in to SoundCloud again (Player → SoundCloud).');
        if (!res.ok) throw new Error(`SoundCloud answered ${res.status}`);
      }
      for (const x of found) { link.items[x.key] = x.id; delete link.miss[x.key]; }
      for (const x of plan.remove) delete link.items[x.key];
      r.added = found.length; r.removed = plan.remove.length;
      link.at = Date.now();
    } catch (err) {
      r.error = err.message === 'signed-out' ? 'Sign in to YouTube Music first (Player → YouTube Music).' : err.message;
    }
    out.push(r);
  }
  plSyncWrite({ ...plSyncRead(), [id]: links });
  return out;
});

ipcMain.handle('mu-search', async (_e, query, type, provider) => {
  if (typeof query !== 'string' || !query.trim()) throw new Error('Type something to search for.');
  if (!['songs', 'albums', 'playlists', 'artists'].includes(type)) type = 'songs';
  if (provider === 'soundcloud') {
    try {
      return await soundcloudSearch(query, type);
    } catch (e) {
      console.warn('SoundCloud search failed:', e.message);
      // yt-dlp can search SoundCloud tracks (not albums or playlists).
      if (type !== 'songs') throw new Error(`SoundCloud ${type} search isn't working right now (${e.message}). Try Songs, or paste a link.`);
      const json = await ytDlpJson(`scsearch20:${query.trim().slice(0, 200)}`, ['--flat-playlist'], 60000, { shared: 'music' });
      return music.searchResults(json, type).map((r) => ({ ...r, provider: 'soundcloud' }));
    }
  }
  // YouTube Music's search endpoint gives full details (artists, album, year, length, artwork).
  try {
    const req = ytmusic.searchRequest(query, type);
    const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const rows = ytmusic.parseSearch(await res.json(), type).slice(0, 20);
      if (rows.length) return rows;
    }
  } catch (e) {
    console.warn('YouTube Music search failed, using yt-dlp:', e.message);
  }
  // Fallback: yt-dlp's search listing (links and song titles only; it can't list artists).
  if (type === 'artists') throw new Error("YouTube Music's artist search isn't answering right now. Try again in a moment.");
  const json = await ytDlpJson(music.searchUrl(query.slice(0, 200), type), ['--flat-playlist', '--playlist-end', '20'], 60000, { shared: 'music' });
  return music.searchResults(json, type);
});

// An artist's page: YouTube Music (browse request) or SoundCloud (profile + its lists).
async function soundcloudJson(urlFor) {
  for (const fresh of [false, true]) {
    const res = await net.fetch(urlFor(await soundcloudClientId(fresh)), { signal: AbortSignal.timeout(15000) });
    if ((res.status === 401 || res.status === 403) && !fresh) continue;
    if (!res.ok) throw new Error(`SoundCloud answered ${res.status}`);
    return res.json();
  }
  return null;
}
ipcMain.handle('mu-artist', (_e, url) => muArtist(url));
async function muArtist(url) {
  if (typeof url !== 'string') throw new Error('No artist link.');
  url = url.trim();
  if (subsonic.isServerUrl(url)) { const ref = subsonic.parseServerUrl(url); if (!ref || ref.type !== 'artist') throw new Error('Not an artist.'); return srvArtist(ref.id); }
  if (soundcloud.isProfileUrl(url)) {
    const user = await soundcloudJson((id) => soundcloud.resolveUrl(url, id));
    if (!user || user.kind !== 'user') throw new Error("That SoundCloud link isn't an artist's profile.");
    const lists = {};
    await Promise.all(soundcloud.ARTIST_SECTIONS.map(async (sec) => {
      try { lists[sec.key] = await soundcloudJson((id) => soundcloud.userSectionUrl(user.id, sec, id)); } catch (e) { console.warn(`SoundCloud ${sec.key}:`, e.message); }
    }));
    return soundcloud.parseArtist(user, lists);
  }
  const id = ytmusic.artistId(url);
  if (!id) throw new Error("Nabbit can open artist pages from YouTube Music and SoundCloud.");
  const req = ytmusic.browseRequest(id);
  const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`YouTube Music answered ${res.status}`);
  const page = ytmusic.parseArtist(await res.json());
  if (!page.name && !page.sections.length) throw new Error("Couldn't read that artist's page.");
  return { ...page, url };
}

// ---------- New releases from your artists (Player → Nabbit Home; new-releases.js) ----------
// artists: [{ name, weight }] (the ones you play and love most, from the page). Each artist's YouTube
// Music page is read (kept 12 hours), four at a time; their releases from this year come back.
ipcMain.handle('new-releases', async (_e, artists = []) => {
  const list = (Array.isArray(artists) ? artists : []).filter((a) => a && typeof a.name === 'string' && a.name.trim()).slice(0, 30);
  const pages = new Array(list.length).fill(null);
  let next = 0;
  const one = async (i) => {
    const a = list[i], name = a.name.trim().slice(0, 200);
    try {
      pages[i] = await cached(`newrel|${nameKey(name)}`, 12 * 3600000, async () => {
        let url = null;
        const req = ytmusic.searchRequest(name, 'artists');
        const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(12000) });
        const rows = res.ok ? ytmusic.parseSearch(await res.json(), 'artists') : [];
        const hit = rows.find((r) => r.url && nameKey(r.title) === nameKey(name));
        if (hit) url = hit.url;
        if (!url) return null;
        const page = await muArtist(url);
        return { name: page.name || name, url, sections: page.sections || [] };
      });
      if (pages[i]) pages[i] = { ...pages[i], weight: Number(a.weight) || 0 };
    } catch { pages[i] = null; }
  };
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => { while (next < list.length) await one(next++); }));
  return require('./new-releases').pick(pages.filter(Boolean));
});

// ---------- Plug-ins and themes (Settings → Plug-ins & themes; extensions.js, src/extensions-ui.js) ----------
const ext = require('./extensions');
const extDir = (kind) => path.join(app.getPath('userData'), kind === 'themes' ? 'themes' : 'plugins');
// Themes that come with Nabbit (themes/ beside main.js): read-only, listed after yours. Editing one saves a copy.
const BUILTIN_THEMES = path.join(__dirname, 'themes');
function extScanDir(dir, kind, extra) {
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
  const out = [];
  for (const n of names.slice(0, 200)) {
    const file = path.join(dir, n, kind === 'themes' ? 'theme.json' : 'plugin.json');
    if (!isFile(file)) continue;
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      const m = kind === 'themes' ? ext.themeManifest(json, n) : ext.pluginManifest(json, n);
      out.push({ ...m, folder: n, dir: path.join(dir, n), ...extra });
    } catch (e) { out.push({ id: n.toLowerCase(), name: n, folder: n, dir: path.join(dir, n), error: e.message, ...extra }); }
  }
  return out;
}
function extScan(kind) {
  const mine = extScanDir(extDir(kind), kind, {});
  if (kind !== 'themes') return mine;
  const ids = new Set(mine.map((t) => t.id));
  return mine.concat(extScanDir(BUILTIN_THEMES, kind, { builtin: true }).filter((t) => !ids.has(t.id)));
}
const pluginsOn = () => { const v = readSettings().pluginsOn; return v && typeof v === 'object' ? v : {}; };
ipcMain.handle('ext-list', () => {
  const on = pluginsOn();
  return {
    plugins: extScan('plugins').map((p) => ({ ...p, enabled: !p.error && on[p.id] === true, permissionText: (p.permissions || []).map((k) => ext.PERMISSIONS[k]) })),
    themes: extScan('themes'), activeTheme: readSettings().theme2 || '', dirs: { plugins: extDir('plugins'), themes: extDir('themes') },
  };
});
ipcMain.handle('ext-plugin-enable', (_e, id, on) => {
  const all = { ...pluginsOn() };
  if (on) all[String(id)] = true; else delete all[String(id)];
  writeSettings({ pluginsOn: all });
  return true;
});
// An enabled plug-in's script (the renderer runs it in a worker of its own).
ipcMain.handle('ext-plugin-code', (_e, id) => {
  const p = extScan('plugins').find((x) => x.id === id && !x.error);
  if (!p || pluginsOn()[p.id] !== true) throw new Error('That plug-in isn’t turned on.');
  const file = path.join(extDir('plugins'), p.folder, p.main);
  if (!isFile(file)) throw new Error(`${p.main} is missing from the plug-in’s folder.`);
  return { code: fs.readFileSync(file, 'utf8').slice(0, 2000000), manifest: p };
});
// A plug-in's internet request (with the 'network' permission): https only, through Nabbit.
ipcMain.handle('ext-fetch', async (_e, id, url, o = {}) => {
  const p = extScan('plugins').find((x) => x.id === id && !x.error);
  if (!p || pluginsOn()[p.id] !== true || !p.permissions.includes('network')) throw new Error('This plug-in may not use the internet.');
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('Only https:// addresses.');
  const method = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(String(o.method || 'GET').toUpperCase()) ? String(o.method || 'GET').toUpperCase() : 'GET';
  const headers = {};
  for (const [k, v] of Object.entries(o.headers || {})) if (/^[\w-]{1,60}$/.test(k) && !/^(cookie|host)$/i.test(k)) headers[k] = String(v).slice(0, 2000);
  const res = await net.fetch(url, { method, headers, body: method === 'GET' ? undefined : (typeof o.body === 'string' ? o.body.slice(0, 1000000) : undefined), credentials: 'omit', signal: AbortSignal.timeout(20000) });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 5 * 1024 * 1024) throw new Error('The answer is bigger than 5 MB.');
  return { status: res.status, ok: res.ok, contentType: res.headers.get('content-type') || '', text: buf.toString('utf8') };
});
// The theme in use ('' = Nabbit's own): its colours and CSS.
function themeNow() {
  const id = readSettings().theme2 || '';
  if (!id) return null;
  const t = extScan('themes').find((x) => x.id === id && !x.error);
  if (!t) return null;
  let css = '';
  try { css = fs.readFileSync(path.join(t.dir, t.css), 'utf8'); } catch { css = ''; }
  return { id: t.id, name: t.name, base: t.base, sheet: ext.themeSheet(t, css) };
}
// A theme's own pictures and fonts: nbtheme://<theme id>/<file>, only from that theme's folder.
app.whenReady().then(() => {
  require('electron').protocol.handle('nbtheme', async (req) => {
    const no = () => new Response('', { status: 404 });
    try {
      const u = new URL(req.url);
      const file = ext.assetFile(decodeURIComponent(u.pathname.replace(/^\//, '')));
      const t = file && extScan('themes').find((x) => x.id === u.hostname && !x.error);
      if (!t) return no();
      const root = t.dir;
      const full = path.resolve(root, file);
      if (!full.startsWith(root + path.sep) || !isFile(full)) return no();
      const st = fs.statSync(full);
      if (st.size > 25 * 1024 * 1024) return no();
      const ext2 = path.extname(full).slice(1).toLowerCase();
      return new Response(await fs.promises.readFile(full), { status: 200, headers: { 'Content-Type': ext.MIME[ext2] || 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' } });
    } catch { return no(); }
  });
}).catch(() => {});
ipcMain.handle('ext-theme-get', () => themeNow());
ipcMain.handle('ext-theme-set', (_e, id) => {
  writeSettings({ theme2: typeof id === 'string' ? id : '' });
  const t = themeNow();
  if (t && t.base !== 'any') { nativeTheme.themeSource = t.base; writeSettings({ theme: t.base }); } // a theme made for dark (or light)
  if (win && !win.isDestroyed()) win.webContents.send('ext-theme', t);
  return t;
});
// Built-in plug-in, Oneko (src/oneko.js): a cat that chases your cursor. Art by Kenji Gotoh (Neko, 1989); the sprite sheet is adryd325's
// oneko.gif (oneko.js, MIT licence: github.com/adryd325/oneko.js), fetched once and kept in Nabbit's folder.
const ONEKO_URL = 'https://raw.githubusercontent.com/adryd325/oneko.js/main/oneko.gif';
ipcMain.handle('oneko-sprite', async () => {
  const file = path.join(app.getPath('userData'), 'built-in', 'oneko.gif');
  const ok = (b) => b && b.length > 100 && b.length < 512 * 1024 && b.slice(0, 4).toString('latin1') === 'GIF8';
  let buf = null;
  try { buf = fs.readFileSync(file); } catch { buf = null; }
  if (!ok(buf)) {
    const r = await net.fetch(ONEKO_URL, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`GitHub answered ${r.status}.`);
    buf = Buffer.from(await r.arrayBuffer());
    if (!ok(buf)) throw new Error('That isn’t the cat’s picture.');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
  }
  return `data:image/gif;base64,${buf.toString('base64')}`;
});
ipcMain.handle('ext-open-folder', (_e, kind) => { const d = extDir(kind); fs.mkdirSync(d, { recursive: true }); return shell.openPath(d); });

// ---------- Cosmetics (Settings → Nabbit) ----------
// Nabbit's cosmetics catalog: approved items only, shipped with the app in cosmetics/ (no files of your
// own). Each a 40 × 40 PNG (his sprite's size, the item alone, drawn where it sits on him) with a
// <name>.json beside it: { name, slot: hat | eyes | neck | body, layer: front | back, dye, author }.
// Grey pixels take his clothes colour (see nabbit-pet.js). All locked until unlocked (settings
// cosmeticsUnlocked: their ids), which XP / loot crates will do: nothing in the window can unlock one.
const COSMETICS_DIR = path.join(__dirname, 'cosmetics');
let cosmeticsCache = null;
async function cosmeticsLoad() {
  if (!cosmeticsCache) {
    let names = [];
    try { names = (await fs.promises.readdir(COSMETICS_DIR)).filter((n) => /\.png$/i.test(n)).slice(0, 2000); } catch { names = []; }
    const out = [];
    for (const n of names) {
      try {
        const file = path.join(COSMETICS_DIR, n);
        const base = n.replace(/\.png$/i, '');
        let meta = {};
        try { meta = JSON.parse(await fs.promises.readFile(path.join(COSMETICS_DIR, `${base}.json`), 'utf8')) || {}; } catch { /* worked out from the picture */ }
        const str = (v, k) => (typeof v === 'string' ? v.trim().slice(0, k) : '');
        out.push({
          id: base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 60),
          name: str(meta.name, 40) || base.replace(/[-_]+/g, ' ').slice(0, 40),
          slot: ['hat', 'eyes', 'neck', 'body'].includes(meta.slot) ? meta.slot : '',
          layer: meta.layer === 'back' ? 'back' : 'front',
          dye: meta.dye !== false,
          author: str(meta.author, 40),
          rarity: ['common', 'rare', 'epic'].includes(meta.rarity) ? meta.rarity : 'common',
          png: `data:image/png;base64,${(await fs.promises.readFile(file)).toString('base64')}`,
        });
      } catch { /* skipped */ }
    }
    cosmeticsCache = out;
  }
  return cosmeticsCache;
}
ipcMain.handle('cosmetics-list', async () => {
  await cosmeticsLoad();
  const unlocked = new Set(Array.isArray(readSettings().cosmeticsUnlocked) ? readSettings().cosmeticsUnlocked : []);
  return cosmeticsCache.map((c) => ({ ...c, unlocked: unlocked.has(c.id) }));
});
// ---------- XP, levels and loot crates (Settings → Nabbit → Level; xp.js) ----------
// The books are kept here (userData/xp.json); the window is told (xp-changed) and can only open crates
// it has earned. A crate unlocks one thing from the approved catalog you don't have yet.
const xpLib = require('./xp');
const PETS = require('./src/pets-data.js').map(({ id, name, rarity }) => ({ id, name, rarity })); // Nabbit's pets (nabbit-buddy.js)
const ROOM_ITEMS = require('./src/room-data.js'); // his room's furniture (nabbit-room.js): the ones not given at the start come from crates
const xpFile = () => path.join(app.getPath('userData'), 'xp.json');
let xpState = null, xpSaveT = null;
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function xpLoad() { if (!xpState) { try { xpState = xpLib.clean(JSON.parse(fs.readFileSync(xpFile(), 'utf8'))); } catch { xpState = xpLib.fresh(); } } return xpState; }
function xpSave() { clearTimeout(xpSaveT); xpSaveT = setTimeout(() => { try { fs.writeFileSync(xpFile(), JSON.stringify(xpState)); } catch { /* next time */ } }, 800); }
// Everything a crate can give: catalog cosmetics and pets (nabbit-pets in the window's catalog) you don't have.
function xpPool() {
  const have = new Set(Array.isArray(readSettings().cosmeticsUnlocked) ? readSettings().cosmeticsUnlocked : []);
  const all = [...(cosmeticsCache || []).map((c) => ({ id: c.id, rarity: c.rarity, kind: 'cosmetic', name: c.name })), ...PETS.map((p) => ({ id: `pet:${p.id}`, rarity: p.rarity, kind: 'pet', name: p.name })),
    ...Object.entries(ROOM_ITEMS).filter(([, f]) => !f.starter).map(([k, f]) => ({ id: `furn:${k}`, rarity: f.rarity || 'common', kind: 'furniture', name: f.name }))];
  return all.filter((x) => !have.has(x.id));
}
function xpEvent(ev) {
  try {
    const r = xpLib.apply(xpLoad(), ev, localDay());
    xpState = r.state;
    if (!r.gained.length) return;
    xpSave();
    if (win && !win.isDestroyed()) win.webContents.send('xp-changed', { view: xpLib.view(xpState), gained: r.gained, levels: r.levels, milestones: r.milestones });
    if (r.levels > 0) dcUpdate();
  } catch (e) { console.warn('XP:', e.message); }
}
ipcMain.handle('xp-get', async () => {
  await cosmeticsLoad();
  const have = Array.isArray(readSettings().cosmeticsUnlocked) ? readSettings().cosmeticsUnlocked : [];
  return { ...xpLib.view(xpLoad()), left: xpPool().length, pets: have.filter((id) => typeof id === 'string' && id.startsWith('pet:')).map((id) => id.slice(4)), furniture: have.filter((id) => typeof id === 'string' && id.startsWith('furn:')).map((id) => id.slice(5)) };
});
ipcMain.handle('xp-open-crate', async () => {
  await cosmeticsLoad();
  const r = xpLib.openCrate(xpLoad(), xpPool());
  if (!r.item) return { item: null, view: { ...xpLib.view(xpState), left: 0 } };
  xpState = r.state;
  xpSave();
  const have = Array.isArray(readSettings().cosmeticsUnlocked) ? readSettings().cosmeticsUnlocked : [];
  writeSettings({ cosmeticsUnlocked: [...new Set([...have, r.item.id])] });
  return { item: r.item, view: { ...xpLib.view(xpState), left: xpPool().length } };
});
// ---------- Nabbit's room (nabbit-room.js) ----------
// Kept here (settings room) so friends can visit it (the profile carries it). Checked: known pieces only,
// on the 8 × 8 grid, 120 at most.
function roomClean(r) {
  if (!r || typeof r !== 'object') return null;
  const str = (v, k) => (typeof v === 'string' ? v.slice(0, k) : '');
  const int = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
  const items = (Array.isArray(r.items) ? r.items : []).filter((it) => it && ROOM_ITEMS[it.k]).slice(0, 120).map((it) => (ROOM_ITEMS[it.k].wall
    ? { k: it.k, wall: ['n', 'e', 's', 'w'].includes(it.wall) ? it.wall : 'n', p: int(it.p, 0, 7) }
    : { k: it.k, x: int(it.x, 0, 7), y: int(it.y, 0, 7), r: int(it.r, 0, 3) }));
  return { wall: str(r.wall, 20), pattern: str(r.pattern, 20), floor: str(r.floor, 30), items };
}
ipcMain.handle('room-get', () => readSettings().room || null);
ipcMain.handle('room-set', (_e, r) => { const c = roomClean(r); if (c) writeSettings({ room: c }); return !!c; });
// From the window: only these (they're things only it sees happen).
ipcMain.handle('xp-note', (_e, kind) => { if (kind === 'playlist') xpEvent({ kind: 'playlist' }); });
app.whenReady().then(() => setTimeout(() => xpEvent({ kind: 'open' }), 8000));

// ---------- The theme editor and sharing (theme-pack.js) ----------
const themePack = require('./theme-pack');
const themeById = (id) => { const t = extScan('themes').find((x) => x.id === id); if (!t) throw new Error('That theme isn’t in your themes folder any more.'); return t; };
// A theme's files that may be shared: theme.json, its CSS and its pictures and fonts (two folders deep at most).
function themeFiles(dir, cssName) {
  const out = [];
  (function walk(d, rel, depth) {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < 2) walk(path.join(d, e.name), r, depth + 1); } else if (e.isFile() && themePack.allowed(r, cssName) === r) out.push(r);
    }
  })(dir, '', 0);
  return out.slice(0, 200);
}
// What the editor needs: theme.json as written, its CSS and its pictures and fonts.
ipcMain.handle('ext-theme-read', (_e, id) => {
  const t = themeById(id), dir = t.dir;
  let json = {}, css = '';
  try { json = JSON.parse(fs.readFileSync(path.join(dir, 'theme.json'), 'utf8')); } catch { json = {}; }
  const cssName = (t.css && !t.error) ? t.css : 'theme.css';
  try { css = fs.readFileSync(path.join(dir, cssName), 'utf8'); } catch { css = ''; }
  const files = themeFiles(dir, cssName).filter((f) => f !== 'theme.json' && f !== cssName);
  return { id: t.id, folder: t.folder, json, css, files, active: (readSettings().theme2 || '') === t.id };
});
// The editor's live preview: the sheet a draft would make (checked like a saved theme).
ipcMain.handle('ext-theme-preview', (_e, id, json, css) => {
  const t = ext.themeManifest(json && typeof json === 'object' ? json : {}, String(id || ''));
  return { sheet: ext.themeSheet(t, String(css || '').slice(0, 200000)), base: t.base };
});
ipcMain.handle('ext-theme-save', (_e, id, json, css) => {
  const t = themeById(id);
  let dir = t.dir, folder = t.folder, copied = false;
  if (!json || typeof json !== 'object') throw new Error('Nothing to save.');
  if (t.builtin) {
    // A theme that comes with Nabbit isn't changed: your changes go to a copy of it in your themes folder.
    json = { ...json };
    delete json.family; delete json.preset;
    if (!json.name || json.name === t.name) json.name = `${t.name} (my copy)`.slice(0, 60);
    const base = extDir('themes');
    fs.mkdirSync(base, { recursive: true });
    let taken = [];
    try { taken = fs.readdirSync(base); } catch { taken = []; }
    folder = themePack.folderFor(json.name, taken);
    dir = path.join(base, folder);
    for (const f of themeFiles(t.dir, t.css)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(t.dir, f), path.join(dir, f)); }
    copied = true;
  }
  const m = ext.themeManifest(json, folder);
  fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify(json, null, 2));
  fs.writeFileSync(path.join(dir, m.css), String(css || '').slice(0, 200000));
  if ((readSettings().theme2 || '') === m.id && win && !win.isDestroyed()) win.webContents.send('ext-theme', themeNow());
  xpEvent({ kind: 'theme' });
  return copied ? m.id : true; // (a copy: the id to use from now on)
});
// A picture or font for a theme: copied into its folder (img/ or fonts/) → its name there.
ipcMain.handle('ext-theme-add-file', async (_e, id, kind) => {
  const t = themeById(id), dir = t.dir;
  if (t.builtin) throw new Error('This theme comes with Nabbit: save once to make your own copy, then add pictures and fonts to that.');
  const font = kind === 'font';
  const r = await dialog.showOpenDialog(win, { title: font ? 'Add a font to the theme' : 'Add a picture to the theme', properties: ['openFile'], filters: [font ? { name: 'Fonts', extensions: ['woff2', 'woff', 'ttf', 'otf'] } : { name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const src = r.filePaths[0];
  if (fs.statSync(src).size > 25 * 1024 * 1024) throw new Error('That file is bigger than 25 MB.');
  const ex = path.extname(src).toLowerCase();
  const stem = path.basename(src, path.extname(src)).replace(/[^\w .-]+/g, '-').replace(/^[^\w]+/, '').slice(0, 60) || 'file';
  const sub = font ? 'fonts' : 'img';
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  let name = `${sub}/${stem}${ex}`;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${sub}/${stem}-${n}${ex}`;
  if (!ext.assetFile(name)) throw new Error('Nabbit can’t use that kind of file in a theme.');
  fs.copyFileSync(src, path.join(dir, name));
  return name;
});
// Sharing: the theme as one file, and adding one a friend sent.
ipcMain.handle('ext-theme-export', async (_e, id) => {
  const t = themeById(id), dir = t.dir;
  if (t.error) throw new Error(`It can’t be shared yet: ${t.error}`);
  const r = await dialog.showSaveDialog(win, { title: 'Share this theme', defaultPath: path.join(app.getPath('desktop'), `${themePack.folderFor(t.name)}.nabbittheme`), filters: [{ name: 'Nabbit theme', extensions: ['nabbittheme'] }] });
  if (r.canceled || !r.filePath) return null;
  const files = themeFiles(dir, t.css).map((f) => ({ name: f, data: fs.readFileSync(path.join(dir, f)) }));
  fs.writeFileSync(r.filePath, themePack.pack(files));
  shell.showItemInFolder(r.filePath);
  return r.filePath;
});
function importTheme(file) {
  const st = fs.statSync(file);
  if (st.size > 70 * 1024 * 1024) throw new Error('That file is too big to be a theme.');
  const { manifest, files } = themePack.readTheme(fs.readFileSync(file));
  const base = extDir('themes');
  fs.mkdirSync(base, { recursive: true });
  let taken = [];
  try { taken = fs.readdirSync(base); } catch { taken = []; }
  const folder = themePack.folderFor(manifest.name, taken);
  const dir = path.join(base, folder);
  for (const f of files) {
    const to = path.resolve(dir, f.name);
    if (!to.startsWith(dir + path.sep)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, f.data);
  }
  return { id: folder, name: manifest.name, author: manifest.author };
}
ipcMain.handle('ext-theme-import', async (_e, file) => {
  if (typeof file !== 'string' || !file) {
    const r = await dialog.showOpenDialog(win, { title: 'Add a theme', properties: ['openFile'], filters: [{ name: 'Nabbit theme', extensions: ['nabbittheme', 'zip'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    file = r.filePaths[0];
  }
  if (!/\.(nabbittheme|zip)$/i.test(file) || !isFile(file)) throw new Error('That isn’t a theme file.');
  return importTheme(file);
});
// Writes an example: the Sleep timer plug-in, or a theme of the colours you see now (vars from the page).
ipcMain.handle('ext-make-example', (_e, kind, vars = {}) => {
  const base = extDir(kind);
  let name = kind === 'themes' ? 'my-theme' : 'sleep-timer';
  for (let n = 2; fs.existsSync(path.join(base, name)); n++) name = `${kind === 'themes' ? 'my-theme' : 'sleep-timer'}-${n}`;
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  const files = kind === 'themes' ? ext.exampleTheme(Object.fromEntries(Object.entries(vars || {}).filter(([k]) => ext.THEME_VARS.includes(k)).map(([k, v]) => [k, String(v).slice(0, 60)]))) : ext.EXAMPLE_PLUGIN;
  let text = files['plugin.json'] || '';
  if (kind !== 'themes' && name !== 'sleep-timer') text = text.replace('"id": "sleep-timer"', `"id": "${name}"`);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), f === 'plugin.json' ? text : body);
  if (kind !== 'themes') shell.openPath(dir); // a theme opens in the theme editor instead
  return { folder: name };
});

// ---------- The artist panel (Player → click the artist under the song; artist-panel.js) ----------
// Who they are (their YouTube Music / SoundCloud / server page, Last.fm when you've added your key).
const artistCache = new Map(); // name|url → { at, value }
const cached = async (k, ms, fn) => { const c = artistCache.get(k); if (c && Date.now() - c.at < ms) return c.value; const v = await fn(); artistCache.set(k, { at: Date.now(), value: v }); if (artistCache.size > 200) artistCache.delete(artistCache.keys().next().value); return v; };
const nameKey = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
ipcMain.handle('artist-info', async (_e, o = {}) => {
  const name = String(o.name || '').trim().slice(0, 200);
  let url = typeof o.url === 'string' ? o.url : '';
  if (!name && !url) throw new Error('No artist.');
  return cached(`info|${name}|${url}`, 30 * 60000, async () => {
    // Their page: the link the song came with, else YouTube Music's artist of that name.
    if (!url && name) {
      try {
        const req = ytmusic.searchRequest(name, 'artists');
        const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(12000) });
        const rows = res.ok ? ytmusic.parseSearch(await res.json(), 'artists') : [];
        const hit = rows.find((r) => r.url && nameKey(r.title) === nameKey(name)) || rows.find((r) => r.url);
        if (hit) url = hit.url;
      } catch { /* no page */ }
    }
    let page = null;
    if (url) { try { page = await muArtist(url); } catch { page = null; } }
    const songs = page ? (page.sections || []).find((x) => x.kind === 'songs') : null;
    const albums = page ? (page.sections || []).find((x) => x.kind !== 'songs' && (x.items || []).some((i) => i.type === 'albums')) : null;
    const related = page ? (page.sections || []).find((x) => (x.items || []).length && x.items.every((i) => i.type === 'artists')) : null;
    // Last.fm: listeners, tags, a short bio and similar artists (your own API key, if you've added one).
    let lf = null;
    const key = readSettings().lastfmKey;
    if (key) {
      try {
        const q = new URLSearchParams({ method: 'artist.getinfo', artist: (page && page.name) || name, autocorrect: '1', api_key: key, format: 'json' });
        const res = await net.fetch(`https://ws.audioscrobbler.com/2.0/?${q}`, { headers: { 'User-Agent': 'Nabbit' }, signal: AbortSignal.timeout(10000) });
        lf = res.ok ? require('./lastfm').parseLastfmArtist(await res.json()) : null;
      } catch { lf = null; }
    }
    return {
      name: (page && page.name) || (lf && lf.name) || name, url: url || null, provider: page ? page.provider : null,
      picture: (page && page.thumbnail) || null, subs: (page && page.subs) || null,
      bio: (lf && lf.bio) || (page && page.description) || null, bioFrom: lf && lf.bio ? 'Last.fm' : page && page.description ? (page.provider === 'soundcloud' ? 'SoundCloud' : page.provider === 'server' ? 'your server' : 'YouTube Music') : null,
      listeners: lf ? lf.listeners : null, plays: lf ? lf.plays : null, tags: lf ? lf.tags : [], lastfmUrl: lf ? lf.url : null,
      similar: (lf && lf.similar.length ? lf.similar.map((n) => ({ name: n })) : (related ? related.items.slice(0, 8).map((i) => ({ name: i.title, url: i.url, thumbnail: i.thumbnail })) : [])),
      topSongs: songs ? songs.items.slice(0, 5) : [], albums: albums ? albums.items.filter((i) => i.type === 'albums').slice(0, 6) : [],
    };
  });
});
// MusicBrainz (the Soulseek batch's lookups, and Player → Samples).
const MB_UA = `Nabbit/${app.getVersion ? app.getVersion() : '0'} ( https://github.com/N0lSES/Nabbit )`;
// (mbLast: shared with the Soulseek batch's MusicBrainz lookups, so together they keep to one a second.)
async function mbGet(url) {
  // MusicBrainz asks for one request a second at most, and a User-Agent that says who's asking.
  const wait = mbLast + 1100 - Date.now();
  mbLast = Math.max(Date.now(), mbLast + 1100);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const r = await net.fetch(url, { headers: { 'User-Agent': MB_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`MusicBrainz answered ${r.status}.`);
  return r.json();
}

// ---------- Coming soon and the watch list (Player → Nabbit Home; upcoming.js, src/upcoming-ui.js) ----------
// Announced releases (dated ahead) by your artists, from MusicBrainz. The artists you watch
// (settings.watchArtists) are checked every 6 hours: a notification when one announces something, and
// again the day it's out. Artists' MusicBrainz IDs are kept a month (userData/mb-artist-ids.json).
const upc = require('./upcoming');
let upcIdMap = null;
const upcIdFile = () => path.join(app.getPath('userData'), 'mb-artist-ids.json');
function upcIdsLoad() { if (!upcIdMap) { try { upcIdMap = JSON.parse(fs.readFileSync(upcIdFile(), 'utf8')) || {}; } catch { upcIdMap = {}; } } return upcIdMap; }
async function upcIds(names) {
  const m = upcIdsLoad(), now = Date.now();
  const fresh = (v) => v && now - v.at < (v.id ? 30 : 7) * 864e5;
  const need = [...new Set(names.map((n) => String(n || '').trim()).filter((n) => upc.norm(n) && !fresh(m[upc.norm(n)])))];
  for (let i = 0; i < need.length; i += 8) {
    const chunk = need.slice(i, i + 8);
    let got;
    try { got = upc.matchArtists(await mbGet(upc.artistSearchUrl(chunk)), chunk); } catch { continue; } // tried again next time
    for (const n of chunk) { const k = upc.norm(n), a = got.get(k); m[k] = { id: a ? a.id : null, name: a ? a.name : n, at: now }; }
  }
  if (need.length) fs.promises.writeFile(upcIdFile(), JSON.stringify(m)).catch(() => {});
  return names.map((n) => m[upc.norm(n)]).filter((v) => v && v.id);
}
const upcCache = new Map();
async function upcFetch(names, fresh = false) {
  const ids = [...new Set((await upcIds(names)).map((a) => a.id))].sort();
  if (!ids.length) return { items: [], found: 0 };
  const now = new Date(), today = upc.isoDay(now), from = upc.isoDay(new Date(now.getTime() - 21 * 864e5));
  const key = `${today}|${ids.join(',')}`;
  const hit = upcCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 6 * 3600e3) return hit.r;
  const items = [];
  for (let i = 0; i < ids.length; i += 20) items.push(...upc.pickReleases(await mbGet(upc.releasesUrl(ids.slice(i, i + 20), from)), { today, from }));
  // Two lots can have the same release (a collaboration): once.
  const seen = new Set();
  const r = { items: items.filter((x) => { const k = x.rg || x.id; if (seen.has(k)) return false; seen.add(k); return true; }).map((x) => ({ ...x, when: upc.when(x.date, today) })), found: ids.length, today };
  upcCache.set(key, { at: Date.now(), r });
  if (upcCache.size > 20) upcCache.delete(upcCache.keys().next().value);
  return r;
}
ipcMain.handle('upcoming', async (_e, names = [], fresh = false) => {
  const list = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim().slice(0, 200)).slice(0, 60);
  return upcFetch(list, !!fresh);
});
const watchList = () => { const v = readSettings().watchArtists; return Array.isArray(v) ? v.filter((n) => typeof n === 'string' && n.trim()).slice(0, 200) : []; };
const watchNotify = () => readSettings().watchNotify !== false;
ipcMain.handle('watch-get', () => ({ artists: watchList(), notify: watchNotify() }));
ipcMain.handle('watch-set', (_e, o = {}) => {
  const patch = {};
  if (Array.isArray(o.artists)) {
    const seen = new Set();
    patch.watchArtists = o.artists.filter((n) => typeof n === 'string').map((n) => n.trim().slice(0, 200)).filter((n) => { const k = upc.norm(n); if (!k || seen.has(k)) return false; seen.add(k); return true; }).slice(0, 200);
  }
  if (typeof o.notify === 'boolean') patch.watchNotify = o.notify;
  writeSettings(patch);
  clearTimeout(watchT); watchT = setTimeout(watchCheck, 20000); // a new artist: learn what they have now (quietly)
  return { artists: watchList(), notify: watchNotify() };
});
// What's been told already: userData/watch-seen.json { artists: [ids learned], seen: [`${group}:a|o`] }.
// An artist's releases are learned quietly the first time, so adding one doesn't bring a flood.
let watchT = null;
async function watchCheck() {
  clearTimeout(watchT);
  watchT = setTimeout(watchCheck, 6 * 3600e3);
  const names = watchList();
  if (!names.length) return;
  const file = path.join(app.getPath('userData'), 'watch-seen.json');
  let st;
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { st = {}; }
  const known = new Set(Array.isArray(st.artists) ? st.artists : []);
  let r;
  try { r = await upcFetch(names, true); } catch (e) { console.warn('Watch list check:', e.message); return; }
  const { news, seen } = upc.watchNews(r.items, new Set(Array.isArray(st.seen) ? st.seen : []));
  const tell = news.filter((n) => n.item.artistIds.some((id) => known.has(id)));
  for (const a of await upcIds(names)) known.add(a.id);
  try { fs.writeFileSync(file, JSON.stringify({ artists: [...known], seen: [...seen].slice(-5000), at: Date.now() })); } catch { /* told again next time */ }
  if (!tell.length || !watchNotify() || !Notification.isSupported()) return;
  const line = (n) => (n.kind === 'out' ? `${n.item.title} by ${n.item.artist} is out` : `${n.item.artist} announced ${n.item.title} (${n.item.kind}) · ${n.item.when}`);
  const shown = tell.length > 3 ? [{ title: 'From the artists you watch', body: `${tell.slice(0, 2).map(line).join('\n')}\n+ ${tell.length - 2} more` }]
    : tell.map((n) => ({ title: n.kind === 'out' ? 'Out now' : 'Coming soon', body: line(n) }));
  for (const m of shown) {
    try {
      const nt = new Notification({ title: m.title, body: m.body, silent: false });
      nt.on('click', () => { showWindow(); if (win && !win.isDestroyed()) win.webContents.send('open-upcoming'); });
      nt.show();
    } catch { /* none */ }
  }
}
app.whenReady().then(() => { watchT = setTimeout(watchCheck, 90000); });

// ---------- Discovery (Player → Discovery) ----------
// Your taste: the artists in your library (more songs, loved and well-rated ones count more).
ipcMain.handle('disc-seeds', () => {
  const L = libLoad(), w = new Map(), hidden = libHiddenTest(L);
  for (const [p, t] of Object.entries(L.tracks || {})) {
    if (hidden(p)) continue;
    const name = libCore.splitArtists(t.albumArtist || t.artist)[0];
    if (!name || /^(unknown|various artists?)$/i.test(name)) continue;
    const u = L.user[p] || {};
    const k = name.toLowerCase();
    const cur = w.get(k) || { name, weight: 0, songs: 0 };
    cur.songs++;
    cur.weight += 1 + (u.loved ? 4 : 0) + (u.rating >= 4 ? 2 : 0);
    w.set(k, cur);
  }
  return [...w.values()].sort((a, b) => b.weight - a.weight).slice(0, 60);
});
// An artist's neighbours: their YouTube Music page ("Fans might also like") and top songs, found by
// name (or link), kept a week in <userData>/discovery.json.
const discFile = () => path.join(app.getPath('userData'), 'discovery.json');
let discCache = null;
const discLoad = () => { if (!discCache) { try { discCache = JSON.parse(fs.readFileSync(discFile(), 'utf8')) || {}; } catch { discCache = {}; } } return discCache; };
let discSaveT = null;
const discSave = () => { clearTimeout(discSaveT); discSaveT = setTimeout(() => { try { fs.writeFileSync(discFile(), JSON.stringify(discCache)); } catch { /* not kept */ } }, 2000); };
const discJobs = new Map();
const discNorm = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// From YouTube Music: the artist's page (picture, top songs, "Fans might also like"). null when not found.
async function discYtm(name, link) {
  let url = link && ytmusic.artistId(link) ? link : null;
  if (!url) {
    const req = ytmusic.searchRequest(name, 'artists');
    const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`YouTube Music answered ${res.status}`);
    const rows = ytmusic.parseSearch(await res.json(), 'artists');
    const hit = rows.find((r) => discNorm(r.title) === discNorm(name)) || rows[0];
    if (!hit) return null;
    url = hit.url;
  }
  const req = ytmusic.browseRequest(ytmusic.artistId(url));
  const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`YouTube Music answered ${res.status}`);
  const page = ytmusic.parseArtist(await res.json());
  const related = [];
  for (const sec of page.sections) if (sec.kind === 'tiles') for (const t of sec.items) if (t.type === 'artists' && !related.some((x) => x.url === t.url)) related.push({ name: t.title, url: t.url, thumbnail: t.thumbnail || null });
  return { name: page.name || name, url, thumbnail: page.thumbnail || null, subs: page.subs || null, related: related.slice(0, 12),
    songs: ((page.sections.find((x) => x.kind === 'songs') || {}).items || []).slice(0, 10) };
}
// An artist's neighbours and numbers: YouTube Music's page, plus (when Last.fm is set up) Last.fm's similar
// artists, its listener numbers and your own plays. Kept a week in <userData>/discovery.json.
ipcMain.handle('disc-artist', async (_e, want = {}) => {
  const name = String(want.name || '').trim();
  const k = (want.url || name).toLowerCase();
  if (!k) throw new Error('No artist.');
  const lf = getLastfm();
  const withLf = lf.canRead();
  const C = discLoad();
  if (C[k] && Date.now() - C[k].at < 7 * 864e5 && (!withLf || (C[k].v && C[k].v.lf))) return C[k].v;
  if (discJobs.has(k)) return discJobs.get(k);
  const job = (async () => {
    const [y, sim, stats] = await Promise.all([
      discYtm(name, want.url).catch((e) => { console.warn('Discovery:', name, e.message); return null; }),
      withLf && name ? lf.similar(name, 12).catch(() => []) : [],
      withLf && name ? lf.artistStats(name).catch(() => null) : null,
    ]);
    if (!y && !(sim && sim.length) && !stats) { C[k] = { at: Date.now(), v: null }; discSave(); return null; }
    const v = y || { name: (stats && stats.name) || name, url: null, thumbnail: null, subs: null, related: [], songs: [] };
    // Last.fm's similar artists join YouTube Music's (the ones both name come first).
    if (sim && sim.length) {
      const have = new Map(v.related.map((r) => [discNorm(r.name), r]));
      for (const s of sim) { const r = have.get(discNorm(s.name)); if (r) r.match = s.match; }
      const both = v.related.filter((r) => r.match != null), ytOnly = v.related.filter((r) => r.match == null);
      const lfOnly = sim.filter((s) => !have.has(discNorm(s.name))).map((s) => ({ name: s.name, url: null, thumbnail: null, match: s.match }));
      v.related = [...both, ...lfOnly.slice(0, 6), ...ytOnly].slice(0, 14);
    }
    if (stats) v.stats = stats;
    v.lf = withLf;
    C[k] = { at: Date.now(), v };
    if (v.name) C[v.name.toLowerCase()] = C[k];
    discSave();
    return v;
  })().finally(() => discJobs.delete(k));
  discJobs.set(k, job);
  return job;
});
// Your Last.fm listening for Discovery: you, and your top artists over a period.
ipcMain.handle('disc-lastfm', async (_e, period = '6month') => {
  const lf = getLastfm();
  if (!lf.canRead() || !lf.user()) return { on: false };
  const p = ['overall', '12month', '6month', '3month', '1month', '7day'].includes(period) ? period : '6month';
  const [me, top] = await Promise.all([lf.userInfo().catch(() => null), lf.topArtists(p, 40)]);
  return { on: true, period: p, ...(me || { user: lf.user() }), top };
});

// ---------- Streaming (the music player; streamer.js) ----------
// Each track is looked up with yt-dlp for the quality preset, passed through to the player while it's
// saved to the cache (<userData>/stream-cache), then played from disk next time.
let stream = null;
const streamCacheLimit = () => {
  const mb = Number(readSettings().streamCacheMB);
  return (Number.isFinite(mb) && mb >= 0 ? mb : 1024) * 1024 * 1024;
};
// What a song you're starting is waiting on, told to the window (the play bar and the cover say it):
// stageNow: page url → { stage, until } from any lookup (a hover's too), stageWatch: page url → the
// url the window asked to play (a Spotify song, a music video swapped for the album's track …).
const stageNow = new Map(), stageWatch = new Map();
function streamStage(pageUrl, stage, extra = {}) {
  badgesDirty();
  const st = { stage, ...extra };
  if (stage) stageNow.set(pageUrl, st); else stageNow.delete(pageUrl);
  if (stageNow.size > 100) stageNow.delete(stageNow.keys().next().value);
  const o = stageWatch.get(pageUrl);
  if (o) send('stream-stage', { url: o, ...st });
}
function getStreamer() {
  if (stream) return stream;
  stream = streamer.createStreamer({
    cacheDir: path.join(app.getPath('userData'), 'stream-cache'),
    tempDir: path.join(app.getPath('temp'), 'nabbit-play'), // download-first playback; emptied as songs change
    ffmpeg: FFMPEG,
    fetch: (url, opts) => net.fetch(url, opts),
    limitBytes: streamCacheLimit,
    onCached: (key) => { badgesDirty(); if (win && !win.isDestroyed()) win.webContents.send('stream-cached', key); },
    onWhole: (key, _file, meta, pageUrl) => { badgesDirty(); streamMetaSave(key, meta, pageUrl).catch(() => {}); },
    resolve: async (url, quality) => {
      // A song on your music server: its file as it is (lossless stays lossless), with your sign-in.
      if (subsonic.isServerUrl(url)) {
        const ref = subsonic.parseServerUrl(url);
        const acc = srvAcc();
        if (!ref || ref.type !== 'song' || !acc) throw new Error('Sign in to your music server again (Player → My server).');
        const sng = await srvSong(ref.id);
        const prm = subsonic.streamParams(sng, quality);
        const ext = prm.format === 'raw' ? String(sng.suffix || 'mp3').toLowerCase().replace(/^oga$/, 'ogg') : prm.format;
        const row = subsonic.song(sng);
        return {
          url: subsonic.restUrl(acc, 'stream', { id: ref.id, ...prm, estimateContentLength: 'true' }), headers: {}, protocol: 'https', ext, acodec: ext, abr: prm.maxBitRate || Number(sng.bitRate) || null,
          meta: { title: row.title, artist: row.artist, album: row.album, albumArtist: sng.albumArtist || null, year: row.year, genre: row.genre, trackNumber: row.trackNumber, id: ref.id,
            duration: row.duration, thumbnail: null, abr: prm.maxBitRate || Number(sng.bitRate) || null, provider: 'server', codec: ext,
            lossless: prm.format === 'raw' && row.lossless, bitDepth: row.bitDepth, sampleRate: row.sampleRate },
        };
      }
      // YouTube: skip the HLS / DASH manifests (the audio streams don't need them) for a quicker lookup.
      // First as YouTube's VR app (android_vr): its answers need no player script worked through (Deno),
      // the slow part of a lookup; a song it can't get (age-restricted, made for kids, …) is looked up the
      // usual way straight after.
      const yt = /youtube\.com|youtu\.be/i.test(url);
      const fast = yt ? ['--extractor-args', 'youtube:skip=hls,dash,translated_subs'] : [];
      const fmt = ['-f', streamer.SELECTORS[quality] || streamer.SELECTORS.normal];
      const t0 = Date.now();
      streamStage(url, 'lookup', { site: yt ? 'YouTube' : /soundcloud\.com/i.test(url) ? 'SoundCloud' : null });
      let json = null, how = 'default';
      // Looked up again within 10 minutes (its address was refused, a retry): the usual way this time.
      const again = fastAsked.get(url);
      fastAsked.set(url, Date.now());
      if (fastAsked.size > 200) fastAsked.delete(fastAsked.keys().next().value);
      const hasAudio = (j) => ((j.requested_formats || []).some((x) => x.acodec && x.acodec !== 'none' && x.url) || (j.url && j.acodec !== 'none') ? j : null);
      const firstTry = !(again && Date.now() - again < 10 * 60e3);
      // With a token from YouTube's own player (ytPot below): as its phone website (mweb), which
      // needs one and has no ad to wait out. Only a token already made is used (none is waited for).
      const pot = yt && firstTry ? potNow() : null;
      if (pot) {
        how = 'mweb+token';
        const args = `youtube:player_client=mweb;po_token=mweb.gvs+${pot.token}${pot.visitor ? `;visitor_data=${pot.visitor};player_skip=webpage,configs` : ''};skip=hls,dash,translated_subs`;
        json = await ytDlpJson(url, ['--no-playlist', '--extractor-args', args, ...fmt], 30000, { shared: false }).then(hasAudio).catch(() => null);
        if (!json) potMiss('the lookup found no audio');
      }
      if (!json && yt && readSettings().ytFastLookup === true && firstTry) {
        how = 'android_vr';
        json = await ytDlpJson(url, ['--no-playlist', '--extractor-args', 'youtube:player_client=android_vr;skip=hls,dash,translated_subs', ...fmt], 30000, { shared: false })
          .then(hasAudio).catch(() => null);
      }
      if (!json) { how = 'default'; json = await ytWithSignin((extra) => ytDlpJson(url, ['--no-playlist', ...fast, ...extra, ...fmt], 60000, { shared: false })); }
      const f = (json.requested_formats || []).find((x) => x.acodec && x.acodec !== 'none') || json;
      if (!f.url) throw new Error("Couldn't find an audio stream for that track.");
      // YouTube's TV app answers (yt-dlp's usual way now) come with an ad's wait: the address is refused
      // (403) until then. yt-dlp says when ("available_at", as it sleeps "as required by the site");
      // waited out here, so every way that plays the song (and each fresh lookup) asks once it's ready.
      const ready = Number(f.available_at || json.available_at) || 0;
      // (YouTube's clock, not this PC's: a PC clock that's ahead would ask too soon, be refused, and look
      // the song up all over again: dcSkew, checked against the internet's clock)
      const wait = ready ? Math.min(20000, Math.max(0, ready * 1000 - (Date.now() + dcSkew) + 400)) : 0;
      const before = streamTimes.get(url);
      const relooks = before && before.at >= t0 - 90e3 ? (before.relooks || 0) + 1 : 0; // (looked up again: refused)
      streamTimes.set(url, { lookup: Date.now() - t0, how, at: t0, wait, relooks, fmt: [f.format_id, f.format_note, f.protocol].filter(Boolean).join(' ') });
      if (wait) { streamStage(url, 'wait', { until: Date.now() + wait }); await new Promise((ok) => setTimeout(ok, wait)); }
      streamStage(url, null);
      return {
        url: f.url, headers: f.http_headers || json.http_headers || {}, protocol: f.protocol, ext: f.ext, acodec: f.acodec, abr: f.abr || f.tbr || null,
        readyWait: !!ready, // (refused at first anyway: asked again after a moment, not looked up again)
        meta: {
          title: json.track || json.title || null,
          artist: (json.artist || json.creator || json.uploader || '').replace(/ - Topic$/, '') || null,
          album: json.album || null,
          albumArtist: json.album_artist || null,
          year: Number(json.release_year) || (/^\d{4}/.test(String(json.release_date || json.upload_date || '')) ? Number(String(json.release_date || json.upload_date).slice(0, 4)) : null),
          genre: json.genre || (Array.isArray(json.genres) && json.genres[0]) || null,
          trackNumber: Number(json.track_number) || null,
          id: json.id || null,
          duration: Number(json.duration) || null,
          thumbnail: json.thumbnail || null,
          abr: Math.round(f.abr || f.tbr || 0) || null,
          asr: Number(f.asr) || null, // (sample rate, Hz)
          provider: /soundcloud\.com/i.test(url) ? 'soundcloud' : 'youtube',
          codec: f.acodec || null,
        },
      };
    },
  });
  return stream;
}
// A streamed song's details and picture, kept once it's whole on this PC (<userData>/stream-meta/<key>.json
// and .jpg, the picture squared): a cached song shows them next time, offline too. Kept while the song
// is cached (or for a week after it played from a temporary download); Clear cache empties them too.
const streamMetaDir = () => path.join(app.getPath('userData'), 'stream-meta');
const streamMetaJobs = new Map();
function streamMetaRead(key) {
  if (!/^[0-9a-f]{24}$/.test(String(key || ''))) return { meta: null, art: null };
  let meta = null, art = null;
  try { meta = JSON.parse(fs.readFileSync(path.join(streamMetaDir(), `${key}.json`), 'utf8')); } catch { /* none */ }
  try { art = `data:image/jpeg;base64,${fs.readFileSync(path.join(streamMetaDir(), `${key}.jpg`)).toString('base64')}`; } catch { /* none */ }
  return { meta, art };
}
// The best picture to fetch: YouTube's full-size frame (squared after), SoundCloud's 500 px artwork.
function streamArtUrls(meta) {
  const out = [];
  const yt = meta.id && /^[\w-]{11}$/.test(meta.id) && (meta.provider === 'youtube' || /ytimg|youtube/.test(meta.thumbnail || ''));
  if (yt) out.push(`https://i.ytimg.com/vi/${meta.id}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${meta.id}/mqdefault.jpg`);
  if (meta.thumbnail) out.push(String(meta.thumbnail).replace(/-(large|t\d+x\d+|crop)\.(jpg|png)$/i, '-t500x500.$2'), meta.thumbnail);
  return [...new Set(out)].filter((u) => /^https:\/\//.test(u));
}
function streamMetaSave(key, meta, pageUrl) {
  if (!meta || !/^[0-9a-f]{24}$/.test(String(key || ''))) return Promise.resolve();
  if (streamMetaJobs.has(key)) return streamMetaJobs.get(key);
  const job = (async () => {
    const dir = streamMetaDir();
    fs.mkdirSync(dir, { recursive: true });
    const jf = path.join(dir, `${key}.json`), af = path.join(dir, `${key}.jpg`);
    fs.writeFileSync(jf, JSON.stringify({ ...meta, pageUrl: pageUrl || null, saved: Date.now() }));
    if (!isFile(af)) {
      for (const u of streamArtUrls(meta)) {
        try {
          const r = await net.fetch(u, { signal: AbortSignal.timeout(15000) });
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length < 2000) continue; // YouTube's grey "no picture" placeholder
          const raw = path.join(dir, `${key}.src`);
          fs.writeFileSync(raw, buf);
          await new Promise((ok, fail) => execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', raw,
            '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale='min(600,iw)':-2", '-frames:v', '1', '-q:v', '3', af], { windowsHide: true }, (e) => (e ? fail(e) : ok())));
          fs.rmSync(raw, { force: true });
          break;
        } catch { /* the next one */ }
      }
    }
    const { art } = streamMetaRead(key);
    if (win && !win.isDestroyed()) win.webContents.send('stream-meta', { key, meta, art });
  })().finally(() => streamMetaJobs.delete(key));
  streamMetaJobs.set(key, job);
  return job;
}
// Old ones (their song no longer on this PC, a week on) go at start-up.
function streamMetaPrune() {
  try {
    const dir = streamMetaDir(), weekAgo = Date.now() - 7 * 864e5;
    let cached = [];
    try { cached = fs.readdirSync(path.join(app.getPath('userData'), 'stream-cache')); } catch { /* none */ }
    for (const n of fs.readdirSync(dir)) {
      const m = /^([0-9a-f]{24})\.(json|jpg|src)$/.exec(n);
      if (!m) continue;
      const f = path.join(dir, n);
      if (cached.some((c) => c.startsWith(`${m[1]}.`) && !c.endsWith('.part'))) continue;
      if (fs.statSync(f).mtimeMs < weekAgo) fs.rmSync(f, { force: true });
    }
  } catch { /* none yet */ }
}
app.whenReady().then(() => setTimeout(streamMetaPrune, 20000)).catch(() => {});
const STREAM_Q = (q) => (streamer.QUALITIES.includes(q) ? q : (streamer.QUALITIES.includes(readSettings().streamQuality) ? readSettings().streamQuality : 'normal'));
// SoundCloud tracks that turned out DRM-protected → their YouTube Music copy (remembered).
const drmSwap = new Map();
// A YouTube music video (or someone's upload) played as a song: the album's own track plays instead,
// found on YouTube Music by artist and title (videos often have an intro, an outro or a different edit).
// → the swap ({ ...row, why: 'video', from }) or null; remembered per video (a miss too).
const videoSwap = new Map();
const ytVideoId = (u) => (/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/)|youtu\.be\/)([\w-]{11})/.exec(String(u || '')) || [])[1] || null;
async function albumVersion(url, meta = {}) {
  const id = ytVideoId(url);
  if (!id || readSettings().preferAlbumTracks === false) return null;
  if (videoSwap.has(id)) return videoSwap.get(id);
  const kept = ytmSwapCache.get(id);
  if (kept.hit) { videoSwap.set(id, kept.value); return kept.value; }
  const job = (async () => {
    try {
      const req = ytmusic.playerRequest(id);
      const res = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(10000) });
      const p = res.ok ? ytmusic.parsePlayer(await res.json()) : null;
      if (!p || !p.video) return null;
      const row = ytmRow(await findOnYtm({ kind: 'track', title: meta.title || p.title, artist: meta.artist || p.artist, duration: null }).catch(() => null));
      if (!row || ytVideoId(row.url) === id) return null;
      return { ...row, why: 'video', from: p.title };
    } catch (e) { console.warn('Album version:', e.message); return null; }
  })();
  videoSwap.set(id, job);
  const out = await job;
  videoSwap.set(id, out);
  ytmSwapCache.set(id, out);
  return out;
}
// A streamed song that couldn't play: written to video-log.txt too (with yt-dlp's version and Deno's),
// so the reason can be read on someone else's PC (Ctrl+click the Video button opens it).
// YouTube's "Sign in to confirm you're not a bot" (it doesn't trust this connection for now: a VPN, a
// shared network, too many lookups): nothing is fetched ahead for 15 minutes (each lookup made it
// worse); a song you play is still tried.
const YT_BOT_RE = /not a bot|confirm you.?re not a bot/i;
let ytBotUntil = 0;
const ytBotHeld = () => Date.now() < ytBotUntil;
// With Settings → Streaming → "Use my YouTube sign-in for YouTube's bot check" on, and signed in to
// YouTube Music (in Nabbit, or from your browser through the extension: Sign in → in your browser):
// a lookup YouTube stops with its bot check is tried once more as you, its cookies handed to yt-dlp in
// a file of their own (only youtube.com's and google.com's, readable by you only) deleted straight after.
// always: for something you asked for as you (the Video section's recommendations, your subscriptions
// and Watch Later), whether or not the bot-check setting is on.
async function ytCookieFile({ always = false } = {}) {
  if ((!always && readSettings().ytBotCookies !== true) || !ytmAccountInfo().signedIn) return null;
  const all = [...await ytSes().cookies.get({ domain: 'youtube.com' }), ...await ytSes().cookies.get({ domain: 'google.com' })];
  if (!all.some((c) => c.name === 'SAPISID' || c.name === '__Secure-3PAPISID')) return null;
  const now = Math.floor(Date.now() / 1000);
  const lines = ['# Netscape HTTP Cookie File', '# (Nabbit: for one yt-dlp run, deleted after)'];
  for (const c of all) {
    if (!c.name || /[\t\n]/.test(`${c.name}${c.value}`)) continue;
    const dom = c.hostOnly ? String(c.domain).replace(/^\./, '') : (String(c.domain).startsWith('.') ? c.domain : `.${c.domain}`);
    lines.push([dom, c.hostOnly ? 'FALSE' : 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE', Math.round(c.expirationDate || now + 86400 * 30), c.name, c.value].join('\t'));
  }
  const f = path.join(app.getPath('temp'), `nabbit-yt-${crypto.randomBytes(8).toString('hex')}.txt`);
  fs.writeFileSync(f, `${lines.join('\n')}\n`, { mode: 0o600 });
  return f;
}
// run(extraArgs) once; stopped by the bot check (and allowed): once more as you.
async function ytWithSignin(run) {
  try { return await run([]); } catch (e) {
    if (!YT_BOT_RE.test(String(e && e.message))) throw e;
    const f = await ytCookieFile().catch(() => null);
    if (!f) throw e;
    try { return await run(['--cookies', f]); } finally { fs.rm(f, { force: true }, () => {}); }
  }
}
// How long a song took to start, and where (Spotify's match, yt-dlp's lookup, its beginning arriving):
// a slow start (over 4 s) is written to video-log.txt, so the slow part can be seen.
const streamTimes = new Map(); // page url → { lookup (ms), how }
// ---------- A token from YouTube's own player, for quicker starts (an experiment) ----------
// yt-dlp looks songs up as YouTube's TV app: it needs no proof that a real player is asking, but makes
// you wait out an ad (a few seconds) before the song's address works. YouTube's own web player proves
// itself with a "PO token" (made by its BotGuard check, and tied to your visitor id). Here a hidden,
// muted window opens one of YouTube's embedded players (in a storage of its own) and notes the token
// it makes and its visitor id, then closes: nothing is played or downloaded (its media requests are
// stopped). yt-dlp then looks songs up as YouTube's phone website with it. A token is used for 6 hours.
// Anything wrong (no token made, a lookup or a song refused 3 times) and it's left off for a day, the
// usual way carrying on; each step is written to video-log.txt. Settings: ytPot false turns it off.
const POT_PART = 'persist:nabbit-pot';
let potState = null, potJob = null, potFails = 0, potOffUntil = 0;
const potLog = (() => { const seen = new Map(); return (msg) => { const t = seen.get(msg); if (t && Date.now() - t < 3600e3) return; seen.set(msg, Date.now()); videoLog(`YouTube token: ${msg}`); }; })();
// Off unless Settings → ytPot is true: YouTube's embedded player didn't start in a hidden window (it shows
// an ad first, and asked for no song), and making the window for each song slowed lookups down.
const potOn = () => readSettings().ytPot === true && Date.now() >= potOffUntil && !ytBotHeld();
// The token to use now, or null (one is made in the background when there's none or it's old).
function potNow() {
  if (!potOn()) return null;
  if (!potState || Date.now() - potState.at > 6 * 3600e3) { potMake(); return potState && Date.now() - potState.at < 7 * 3600e3 ? potState : null; }
  return potState;
}
function potMiss(why) {
  potFails++;
  potLog(`didn't work (${why})`);
  if (potFails >= 3) { potOffUntil = Date.now() + 86400e3; potState = null; potFails = 0; potLog('left off for a day after 3 misses; songs are looked up the usual way'); }
}
function potMake() {
  if (potJob || !potOn()) return potJob;
  potJob = new Promise((resolve) => {
    const { session } = require('electron');
    const ses = session.fromPartition(POT_PART);
    ses.setUserAgent(chromeUA());
    const w = new BrowserWindow({ show: false, width: 640, height: 360, webPreferences: { partition: POT_PART, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
    w.webContents.setAudioMuted(true);
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    let done = false, fromPlayer = null, src = '';
    const seen = []; // what the page asked for (for the log, when nothing's found)
    const finish = async (token) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let visitor = '';
      if (token) { try { visitor = String(await w.webContents.executeJavaScript("(window.ytcfg && ytcfg.get && (ytcfg.get('VISITOR_DATA') || (ytcfg.get('INNERTUBE_CONTEXT') || {}).client && ytcfg.get('INNERTUBE_CONTEXT').client.visitorData)) || ''", true) || ''); } catch { visitor = ''; } }
      try { ses.webRequest.onBeforeRequest(null); } catch { /* fine */ }
      if (!w.isDestroyed()) w.destroy();
      // (written URL-safe, as yt-dlp takes it: a token from an address may come in plain base64)
      const tok = token ? String(token).trim().replace(/\+/g, '-').replace(/\//g, '_') : '';
      if (tok && /^[\w=.-]{20,}$/.test(tok)) {
        potState = { token: tok, visitor: /^[\w%=-]{8,}$/.test(visitor) ? visitor : '', at: Date.now() };
        potLog(`made one (${tok.length} characters, from ${src || '?'})${potState.visitor ? '' : ', but no visitor id with it'}`);
      } else (token ? potMiss : potLog)(token ? `found something that isn't a token (${String(token).length} characters: ${String(token).slice(0, 12).replace(/[^\w+/=.-]/g, '?')}…, from ${src || '?'})` : `YouTube's player didn't make one (it asked for ${seen.join(', ') || 'nothing'})`);
      resolve(potState);
    };
    const timer = setTimeout(() => { if (fromPlayer) { src = 'the player request'; finish(fromPlayer); } else { potMiss('none made in 25 s'); finish(null); } }, 25000);
    ses.webRequest.onBeforeRequest((d, cb) => {
      try {
        // Everything else the page asks for goes ahead (noted for the log, the first few).
        if (!/googlevideo\.com|youtube\.com\/youtubei\/v1\/player/.test(d.url)) {
          if (seen.length < 14) { try { const u = new URL(d.url); seen.push(`${u.hostname}${u.pathname.slice(0, 24)}`); } catch { /* fine */ } }
          cb({});
          return;
        }
        if (/googlevideo\.com/.test(d.url)) {
          // The song's own requests carry the token as "pot": noted, and stopped (nothing downloaded).
          const u = new URL(d.url);
          const t = u.searchParams.get('pot');
          if (seen.length < 14) seen.push(`media${u.searchParams.has('sabr') ? ' (sabr)' : ''}${t ? ' with pot' : ''}`);
          cb({ cancel: true });
          if (t) { src = 'the media request'; finish(t); }
          return;
        }
        // The player's request also carries one (serviceIntegrityDimensions): kept in case the song's don't.
        const body = d.uploadData && d.uploadData[0] && d.uploadData[0].bytes ? d.uploadData[0].bytes.toString('utf8') : '';
        const m = /"poToken"\s*:\s*"([^"]{20,})"/.exec(body);
        if (seen.length < 14) seen.push(`player${m ? ' with poToken' : ''}`);
        if (m) fromPlayer = m[1];
      } catch { /* fine */ }
      cb({});
    });
    // An embeddable, ever-present video (YouTube's first): any would do.
    w.loadURL('https://www.youtube.com/embed/jNQXAC9IVRw?autoplay=1&mute=1&controls=0').catch(() => { if (!done) { potMiss("the player page didn't load"); finish(null); } });
  }).finally(() => { potJob = null; });
  return potJob;
}
app.whenReady().then(() => setTimeout(() => { if (readSettings().ytPot === true) potMake(); }, 20000));
// This PC's clock against the internet's, for YouTube's waits as well as Discord's time bar.
app.whenReady().then(() => setTimeout(() => dcCheckClock(), 8000));
const fastAsked = new Map(); // page url → when it was last looked up (the VR app's way first)
ipcMain.handle('stream-open', async (_e, url, quality, opts = {}) => {
  const t0 = Date.now();
  try {
    const r = await streamOpenOnce(url, quality, opts);
    ytBotUntil = 0;
    { const lk = streamTimes.get(String(url)); if (lk && lk.how === 'mweb+token' && lk.at >= t0) { if (potFails) potFails = 0; potLog('working: songs start without the wait'); } }
    const ms = Date.now() - t0;
    if (ms > 4000 && !r.cached) {
      const lk = [...streamTimes.entries()].reverse().find(([, v]) => v && v.at >= t0) || streamTimes.get(String(url));
      const m = (opts && opts.meta) || {};
      const look = lk ? (lk[1] || lk) : null;
      videoLog(`Slow start: ${(ms / 1000).toFixed(1)} s · ${m.artist || '?'} - ${m.title || url}\n${look ? `yt-dlp lookup ${(look.lookup / 1000).toFixed(1)} s (${look.how}); ${look.wait ? `YouTube's wait ${(look.wait / 1000).toFixed(1)} s; ` : ''}${look.relooks ? `refused and looked up again ${look.relooks}×; ` : ''}` : ''}the rest (matching, the beginning downloading) ${(((ms - (look ? look.lookup + (look.wait || 0) : 0))) / 1000).toFixed(1)} s${r.partial ? ' · started while downloading' : r.local ? ' · downloaded whole first' : ''}`);
    }
    if (streamTimes.size > 50) streamTimes.delete(streamTimes.keys().next().value);
    return r;
  } catch (e) {
    if (YT_BOT_RE.test(e.message)) ytBotUntil = Date.now() + 15 * 60e3;
    const m = (opts && opts.meta) || {};
    if (/^Stopped$/.test(String(e.message || ''))) throw e; // (you moved on before it started: not a failure)
    const lk = streamTimes.get(String(url));
    if (lk && lk.how === 'mweb+token' && lk.at >= t0 - 60e3 && /answered 40[13]/.test(e.message)) potMiss('a song was refused (403)');
    const via = lk && lk.at >= t0 - 60e3 ? `\nLooked up ${lk.how === 'android_vr' ? 'the fast way (android_vr)' : 'the usual way'}${lk.fmt ? `, format ${lk.fmt}` : ''}${lk.wait ? `, waited ${(lk.wait / 1000).toFixed(1)} s for YouTube` : ', no wait given'}` : '';
    videoLog(`Streaming: ${m.artist || '?'} - ${m.title || url}\n${url}\n${e.message}${via}${e.tail ? `\n${e.tail}` : ''}`);
    throw e;
  }
});
async function streamOpenOnce(url, quality, opts = {}) {
  const o = opts || {};
  url = String(url || '');
  // Download first (the default): the whole song into the temp folder, then it plays from there.
  const download = readSettings().playDownload !== false;
  const onProgress = (percent) => send('stream-progress', { url, percent });
  // A cached song: its details and picture from when it was saved (no lookup needed).
  const open = async (u) => {
    stageWatch.set(u, url);
    const now = stageNow.get(u); // already being looked up (hovered): where that's got to
    if (now) send('stream-stage', { url, ...now });
    let r;
    try { r = await getStreamer().open(u, STREAM_Q(quality), { fresh: !!o.fresh, download, onProgress }); } finally { if (stageWatch.get(u) === url) stageWatch.delete(u); }
    const kept = streamMetaRead(r.key);
    return { ...r, meta: r.meta || kept.meta, art: kept.art };
  };
  // A song you picked the right one for ("Not this?" on the cover).
  if (!drmSwap.has(url) && picksRead().has(url)) drmSwap.set(url, picksRead().get(url));
  if (drmSwap.has(url)) { const sw = drmSwap.get(url); if (sw.url === url) return open(url); return { ...(await open(sw.url)), replaced: sw }; }
  // A Spotify song: the same song from YouTube Music (Spotify's own audio isn't played).
  if (isSpotifyUrl(url)) {
    send('stream-stage', { url, stage: 'match', from: 'Spotify' });
    const sw = await spSwap(url, o.meta || {});
    if (!sw) throw new Error("This Spotify song isn't on YouTube Music, and no upload of it was found on YouTube or SoundCloud. Add your own copy to your Music folder to play it.");
    return { ...(await open(sw.url)), replaced: sw };
  }
  // A music video: the album's track instead, when YouTube Music has it. Working that out asks YouTube
  // Music first (a second or so, the first time): the song itself is looked up meanwhile, since it's
  // nearly always the one that plays (a song found to be a music video: that lookup goes unused).
  if (ytVideoId(url) && !videoSwap.has(ytVideoId(url)) && !ytmSwapCache.get(ytVideoId(url)).hit) { try { getStreamer().warm(url, STREAM_Q(quality)).catch(() => {}); } catch { /* fine */ } }
  const alb = await albumVersion(url, o.meta || {});
  if (alb) { try { return { ...(await open(alb.url)), replaced: alb }; } catch (e) { console.warn('Album version failed, playing the video:', e.message); } }
  try {
    try {
      return await open(url);
    } catch (e1) {
      // SoundCloud answers too many lookups in a row with 403 for a while: wait and ask again (twice)
      // before taking the track as blocked.
      if (!isSoundCloud(url) || isDrm(e1) || !isScBlocked(e1)) throw e1;
      let last = e1;
      for (const wait of [3000, 8000]) {
        await new Promise((ok) => setTimeout(ok, wait));
        try { return await open(url); } catch (e2) { last = e2; if (isDrm(e2) || !isScBlocked(e2)) break; }
      }
      throw last;
    }
  } catch (e) {
    console.warn('Stream:', url, e.message);
    // DRM-protected on SoundCloud: play the same song from YouTube Music instead, if it's there.
    const drmd = isDrm(e), blocked = !drmd && isScBlocked(e);
    if ((drmd || blocked) && isSoundCloud(url)) {
      // Title and artist from the queue, else from the link (soundcloud.com/<artist>/<track-name>).
      const slug = /soundcloud\.com\/([^/?#]+)\/([^/?#]+)/i.exec(url);
      const words = (x) => decodeURIComponent(x || '').replace(/[-_]+/g, ' ').trim();
      const m = o.meta || {};
      const title = m.title || (slug && words(slug[2])), artist = m.artist || (slug && words(slug[1]));
      const row = title ? await findSong({ kind: 'track', title, artist, duration: Number(m.duration) || null }, { soundcloud: false }) : null;
      if (row) {
        const swap = { ...row, why: drmd ? 'drm' : 'blocked' };
        if (drmd) drmSwap.set(url, swap); // a refusal may pass: SoundCloud is asked again next time
        return { ...(await open(row.url)), replaced: swap };
      }
      throw new Error(drmd ? "SoundCloud's copy is DRM-protected, and it isn't on YouTube Music or YouTube."
        : "SoundCloud refused this track (HTTP 403) three times over 11 seconds: it may be blocked in your country, private or removed, or SoundCloud is limiting lookups for a while. It isn't on YouTube Music or YouTube either. Try again in a minute.");
    }
    throw e;
  }
}
// The lists' badges (src/stream-badges.js): where each song stands, without looking anything up.
// The link that actually plays (your pick, Spotify's match, a music video's album track), as far as it's
// known already; a Spotify song not matched yet → null (it isn't anywhere).
function playUrlKnown(url) {
  if (picksRead().has(url)) return (picksRead().get(url) || {}).url || url;
  if (drmSwap.has(url)) return (drmSwap.get(url) || {}).url || url;
  if (isSpotifyUrl(url)) { const k = spMatchesRead().get(url); return k && k.url ? k.url : null; }
  const id = ytVideoId(url);
  if (id && readSettings().preferAlbumTracks !== false) {
    const v = videoSwap.get(id);
    if (v && typeof v.then !== 'function') return v.url || url;
    const kept = ytmSwapCache.get(id);
    if (kept.hit) return kept.value && kept.value.url ? kept.value.url : url;
  }
  return url;
}
ipcMain.handle('stream-status', (_e, urls) => {
  const list = (Array.isArray(urls) ? urls : []).filter((u) => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 5000);
  const real = new Map(list.map((u) => [u, playUrlKnown(u)]));
  const st = getStreamer().status([...new Set([...real.values()].filter(Boolean))], STREAM_Q());
  const out = {};
  for (const [u, p] of real) out[u] = p ? st[p] || null : null;
  return out;
});
// Something changed (a song saved, looked up, dropped): the lists ask again, at most every 0.4 s.
let badgesTimer = 0;
function badgesDirty() {
  if (badgesTimer) return;
  badgesTimer = setTimeout(() => { badgesTimer = 0; send('stream-badges-dirty'); }, 400);
}
// Looking a song up ahead (hovering it, the top search results): at most 3 at a time and 40 a minute,
// so sweeping the pointer down a long list doesn't send YouTube a burst (its bot check).
let warmRunning = 0; const warmTimes = [];
ipcMain.handle('stream-warm', async (_e, url, quality) => {
  // 'busy': not now (too many at once, or YouTube checking this connection): asked again later.
  if (ytBotHeld() || warmRunning >= 3) return 'busy';
  const now = Date.now();
  while (warmTimes.length && now - warmTimes[0] > 60e3) warmTimes.shift();
  if (warmTimes.length >= 40) return 'busy';
  warmTimes.push(now); warmRunning++;
  try { url = String(url || ''); if (isSpotifyUrl(url)) { const sw = await spSwap(url); if (!sw) return false; url = sw.url; } return await getStreamer().warm(url, STREAM_Q(quality)); } catch { return false; } finally { warmRunning--; }
});
ipcMain.handle('stream-prefetch', async (_e, url, quality) => {
  if (ytBotHeld()) return null; // (YouTube's bot check: nothing fetched ahead for a while)
  try {
    const alb = isSpotifyUrl(url) ? await spSwap(String(url)) : await albumVersion(String(url || '')); // fetched ahead as it will play
    if (isSpotifyUrl(url) && !alb) return null;
    const r = await getStreamer().prefetch(alb ? alb.url : String(url || ''), STREAM_Q(quality), { download: readSettings().playDownload !== false, rate: bgRate() });
    if (!r || !r.key) return r;
    const kept = streamMetaRead(r.key);
    return { ...r, meta: kept.meta || r.meta || null, art: kept.art };
  } catch { return null; }
});
// The next songs in the queue to keep fetched ahead (up to 10): the others' temporary files go.
ipcMain.handle('stream-keep-ahead', (_e, urls) => {
  if (!Array.isArray(urls)) return;
  // A music video fetched ahead as its album track: that one is kept.
  const keep = urls.map(String).flatMap((u) => { const v = isSpotifyUrl(u) ? drmSwap.get(u) : videoSwap.get(ytVideoId(u)); return v && v.url ? [u, v.url] : [u]; });
  getStreamer().keepAhead(keep, STREAM_Q(null));
});
ipcMain.handle('stream-lyrics', async (_e, meta = {}) => {
  const m = { artist: meta.artist || null, title: meta.title || null, album: meta.album || null, duration: Number(meta.duration) || null };
  if (!m.title) return null;
  try { return await music.findLyrics((url, o) => net.fetch(url, { ...o, signal: AbortSignal.timeout(10000) }), m, LRCLIB_UA); } catch { return null; }
});
ipcMain.handle('stream-release', () => { if (stream) stream.release(); });
// DJ mode with songs from the Music Downloader: which song is playing, and the one a mix still fades out.
ipcMain.handle('stream-adopt', (_e, key) => { if (stream) stream.adopt(key == null ? null : String(key)); });
ipcMain.handle('stream-hold', (_e, key, on) => { if (!stream) return; if (on) stream.hold(String(key)); else stream.unhold(String(key)); });
app.on('will-quit', () => { if (stream) stream.close(); }); // the temporary songs go with the app
ipcMain.handle('stream-cache-info', () => getStreamer().info());
ipcMain.handle('stream-cache-clear', () => {
  getStreamer().clear();
  try { for (const n of fs.readdirSync(streamMetaDir())) fs.rmSync(path.join(streamMetaDir(), n), { force: true }); } catch { /* none */ }
  return getStreamer().info();
});

// A song link → the usual card; an album / playlist link → the album view (track list).
ipcMain.handle('mu-info', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url.trim())) throw new Error('Enter a link starting with http:// or https://');
  url = url.trim();
  // DRM services (Spotify, Apple Music, TIDAL, Deezer…): yt-dlp won't, and Nabbit doesn't get around DRM.
  // Fallback: read what the link is and open the same music from YouTube Music.
  if (drm.siteName(url)) return drmFallback(url);
  try {
    return await muInfo(url);
  } catch (e) {
    if (isDrm(e) && !isSoundCloud(url)) return drmFallback(url);
    throw e;
  }
});
async function muInfo(url) {
  const single = /[?&]v=|youtu\.be\//i.test(url) && !/\/playlist\?/i.test(url);
  // A YouTube Music playlist is read from www.youtube.com: yt-dlp gets every song there, while the
  // music.youtube.com page stops at the first 100. (Its songs still play and save from YouTube Music.)
  // (Not albums, OLAK5uy_…: they're short, and YouTube Music names them better.)
  const list = !single && /^https?:\/\/music\.youtube\.com\/(playlist|browse\/VL)/i.test(url) && !/OLAK5uy_/.test(url) && /(?:[?&]list=|\/browse\/VL)([\w-]+)/.exec(url);
  const readUrl = list ? `https://www.youtube.com/playlist?list=${list[1]}` : url;
  let json = await ytDlpJson(readUrl, single ? ['--no-playlist'] : ['--flat-playlist'], 60000, { shared: 'music' });
  // SoundCloud sets list only track links when flat: look the tracks up properly for titles and art.
  if (json._type === 'playlist' && music.needsFullListing(json)) {
    json = await ytDlpJson(url, music.FULL_LISTING_ARGS, 240000, { shared: 'music' });
  }
  if (json._type === 'playlist') {
    const album = music.albumInfo(json);
    if (!album.count) throw new Error('That album or playlist has no playable tracks.');
    // (Its address stays the www one: downloading it takes every song from there too.)
    return { kind: 'album', album };
  }
  const id = downloaderInfo.youtubeId(json);
  const votes = id ? await rydVotes(id) : null;
  return { kind: 'track', info: downloaderInfo.buildInfo(json, votes) };
}

// What a DRM service's link is: its public page / API (no account), see downloader/drm.js.
async function drmMeta(url) {
  const kind = drm.kindFromUrl(url);
  const site = drm.siteName(url);
  if (site === 'Spotify') {
    // Your Liked Songs: only you can see them, so they're read the way the Spotify tab reads them (your sign-in).
    const ref = spotify.parseRef(url);
    if (ref && ref.type === 'liked') {
      let all = [];
      try { all = await spTracks(url); } catch (e) { throw new Error(e.message === 'signed-out' ? 'sign in to Spotify in the Spotify tab to download your Liked Songs' : e.message); }
      if (!all.length) throw new Error('no Liked Songs came back: sign in to Spotify in the Spotify tab, then try again');
      return { kind: 'playlist', title: 'Liked Songs', artist: '', thumbnail: null, tracks: all.map((t) => ({ title: t.title, artist: String(t.artist || '').split(/,\s*/)[0], artists: t.artist || '', duration: t.duration || null })) };
    }
    const m = /spotify\.com\/(?:intl-\w+\/)?(?:embed\/)?(track|album|playlist)\/([A-Za-z0-9]+)/.exec(url);
    if (!m) throw new Error('Use a Spotify song, album or playlist link.');
    const meta = drm.parseSpotify(await slskInputDeps.fetchText(`https://open.spotify.com/embed/${m[1]}/${m[2]}`), m[1]);
    // Spotify's public page lists 100 songs at most: the whole list, read the way the Spotify tab reads
    // it (your sign-in when you have one; a public list from the web player when you don't).
    if (m[1] !== 'track' && (meta.tracks || []).length >= 95) {
      {
        try {
          const all = await spTracks(spotify.urlOf(m[1], m[2]));
          if (all.length > meta.tracks.length) meta.tracks = all.map((t) => ({ title: t.title, artist: t.artist, duration: t.duration || null }));
        } catch (e) { console.warn('Spotify list:', e.message); }
      }
      if (meta.tracks.length <= 100) meta.limited = true; // (probably more: say so)
    }
    return meta;
  }
  if (site === 'Deezer') {
    let u = url;
    if (/deezer\.page\.link/i.test(u)) { const r = await net.fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(15000) }); u = r.url; }
    const m = /deezer\.com\/(?:[a-z]{2}\/)?(track|album|playlist)\/(\d+)/.exec(u);
    if (!m) throw new Error('Use a Deezer song, album or playlist link.');
    const r = await net.fetch(`https://api.deezer.com/${m[1]}/${m[2]}`, { signal: AbortSignal.timeout(15000) });
    return drm.parseDeezer(await r.json(), m[1]);
  }
  void kind;
  return drm.parsePage(await slskInputDeps.fetchText(url), url);
}
// Each song of a list on YouTube Music, a few at a time. → [row | null]
async function findEachOnYtm(tracks) {
  const out = new Array(tracks.length).fill(null);
  let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (i < tracks.length) {
      const k = i++;
      const t = tracks[k];
      try { out[k] = await findSong({ kind: 'track', title: t.title, artist: t.artist, duration: t.duration || null }); } catch { /* not found */ }
    }
  }));
  return out;
}
async function drmFallback(url) {
  const site = drm.siteName(url) || new URL(url).hostname.replace(/^www\./, '');
  let meta;
  try { meta = await drmMeta(url); } catch (e) {
    throw new Error(`${site} uses DRM, so Nabbit can't download from it, and it couldn't read what this link is (${e.message}). Search for the song or album instead.`);
  }
  const via = { from: site, kind: meta.kind, title: meta.title, artist: meta.artist };
  if (meta.kind === 'track') {
    const row = await findSong({ kind: 'track', title: meta.title, artist: meta.artist, duration: meta.duration || null });
    if (!row) throw new Error(`${site} uses DRM, and “${[meta.artist, meta.title].filter(Boolean).join(' - ')}” isn't on YouTube Music, YouTube or SoundCloud.`);
    return { ...(await muInfo(row.url)), via: { ...via, fan: row.fan || null }, hint: row };
  }
  if (meta.kind === 'album') {
    const row = ytmRow(await findOnYtm({ kind: 'album', title: meta.title, artist: meta.artist, count: (meta.tracks || []).length || null }).catch(() => null));
    if (row) return { ...(await muInfo(row.url)), via, hint: row };
  }
  // A playlist (or an album YouTube Music doesn't have as one): every song found one by one.
  const tracks = (meta.tracks || []).slice(0, 10000);
  if (!tracks.length) throw new Error(`${site} uses DRM, and its page didn't list the songs. Search for them instead.`);
  const rows = await findEachOnYtm(tracks);
  const entries = tracks.map((t, i) => ({ index: i + 1, url: rows[i] ? rows[i].url : null, title: rows[i] ? rows[i].title : t.title,
    artist: rows[i] ? rows[i].artist : t.artist, duration: (rows[i] && rows[i].duration) || t.duration || null }));
  const found = entries.filter((e) => e.url).length;
  if (!found) throw new Error(`${site} uses DRM, and none of these songs are on YouTube Music.`);
  return { kind: 'album', via: { ...via, found, total: entries.length, limited: !!meta.limited }, album: {
    title: meta.title || 'Playlist', artist: meta.artist || null, year: null, thumbnail: meta.thumbnail || (rows.find(Boolean) || {}).thumbnail || null,
    count: entries.length, duration: entries.reduce((n, e) => n + (e.duration || 0), 0) || null, entries, webpageUrl: url,
    kind: meta.kind === 'album' ? 'Album' : 'Playlist', byTrack: true } };
}

// The same song / album on YouTube Music (search row) or null. want: { kind: 'track'|'album', title, artist, duration, count }
// Names in another writing are searched as someone in that language would: YouTube Music in English
// gives Japanese songs romanised names ("Fukashigi no Carte"), in Japanese their own (不可思議のカルテ).
function ytmLangsFor(...texts) {
  const t = texts.join(' ');
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(t)) return [{ hl: 'ja', gl: 'JP' }];
  if (/\p{Script=Hangul}/u.test(t)) return [{ hl: 'ko', gl: 'KR' }];
  if (/\p{Script=Han}/u.test(t)) return [{ hl: 'ja', gl: 'JP' }, { hl: 'zh-TW', gl: 'TW' }];
  if (/\p{Script=Cyrillic}/u.test(t)) return [{ hl: 'ru', gl: 'RU' }];
  if (/[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Greek}]/u.test(t)) return [{ hl: 'en', gl: 'US' }];
  return [];
}
// ---------- YouTube Music lookups, kept (userData/ytm-cache-<name>.json) ----------
// The same song looked up again (played again, skipped back to, its Related or versions opened) is
// answered from disk, not the network. A hit is kept `ttl`, a miss (nothing found) `missTtl`, the newest
// `max`; written a few seconds after a change.
// (One quit listener for all of them, written if a change is still waiting.)
const diskCaches = [];
app.on('will-quit', () => { for (const f of diskCaches) f(); });
function diskCache(name, { ttl = 14 * 864e5, missTtl = 2 * 864e5, max = 3000 } = {}) {
  const file = () => path.join(app.getPath('userData'), `ytm-cache-${name}.json`);
  let map = null, timer = null;
  const load = () => {
    if (map) return map;
    map = new Map();
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file(), 'utf8')) || {})) map.set(k, v); } catch { /* fresh */ }
    return map;
  };
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fs.promises.writeFile(file(), JSON.stringify(Object.fromEntries(load()))).catch(() => {}); }, 3000);
  };
  diskCaches.push(() => { if (timer && map) { clearTimeout(timer); try { fs.writeFileSync(file(), JSON.stringify(Object.fromEntries(map))); } catch { /* not kept */ } } });
  return {
    // → { hit: true, value } (value may be null: a remembered miss), or { hit: false }.
    get(key) {
      const e = load().get(key);
      if (!e) return { hit: false };
      if (Date.now() - e.at > (e.v == null ? missTtl : ttl)) { map.delete(key); save(); return { hit: false }; }
      return { hit: true, value: e.v };
    },
    set(key, v) {
      const m = load();
      m.delete(key);
      m.set(key, { at: Date.now(), v: v == null ? null : v });
      while (m.size > max) m.delete(m.keys().next().value);
      save();
    },
  };
}
const ytmFindCache = diskCache('find');
// ---------- Google Takeout: your YouTube Music playlists, library and plays (takeout.js) ----------
// You pick the Takeout .zip (or the folder it unpacked to). Only the small files are read: the
// playlists' CSVs, the library's songs and the watch history (from a .zip, Windows' own tar takes just
// those out, into a temporary folder deleted after). Takeout lists songs by id only, so their names,
// artists and covers are asked of YouTube Music 50 at a time. → { playlists: [{ name, items }],
// plays: { … }, counts } for the window to keep (src/takeout-ui.js).
const takeout = require('./takeout');
ipcMain.handle('takeout-import', async (_e, how = 'zip') => {
  const pick = await dialog.showOpenDialog(win, how === 'folder'
    ? { title: 'The unpacked Google Takeout folder', properties: ['openDirectory'] }
    : { title: 'Your Google Takeout .zip', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Google Takeout', extensions: ['zip', 'tgz', 'csv', 'json'] }] });
  if (pick.canceled || !pick.filePaths.length) return null;
  const say = (text) => send('takeout-progress', text);
  let tmp = null;
  try {
    let files = [];
    const walk = (dir, depth = 0) => { if (depth > 7) return; let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } for (const d of ents) { const f = path.join(dir, d.name); if (d.isDirectory()) walk(f, depth + 1); else if (/\.(csv|json)$/i.test(d.name)) files.push(f); } };
    for (const p of pick.filePaths) {
      if (how === 'folder') walk(p);
      else if (/\.(zip|tgz)$/i.test(p)) {
        say('Opening the Takeout…');
        tmp = tmp || fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-takeout-'));
        const tar = isWin ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
        await new Promise((ok, no) => execFile(tar, ['-xf', p, '-C', tmp, '--include', '*.csv', '--include', '*watch-history.json'], { windowsHide: true, timeout: 600000 }, (e) => (e ? no(new Error("Couldn't open the .zip")) : ok())));
        walk(tmp);
      } else files.push(p);
    }
    const f = takeout.pickFiles(files);
    if (!f.playlists.length && !f.library && !f.history) throw new Error("No YouTube Music playlists, library or history in it. In Google Takeout, include \"YouTube and YouTube Music\" (its history as JSON).");
    const read = (p) => fs.readFileSync(p, 'utf8');
    const lists = f.playlists.map((p) => takeout.playlistCsv(read(p), p)).filter(Boolean);
    const lib = f.library ? takeout.librarySongs(read(f.library)) : [];
    let hist = [];
    if (f.history) { try { hist = takeout.musicHistory(JSON.parse(read(f.history))); } catch { hist = []; } }
    if (lib.length) lists.push({ name: 'YouTube Music library', ids: lib.map((x) => x.id) });
    // Names: what the library and history say, then YouTube Music for the rest.
    const known = new Map();
    for (const x of hist) known.set(x.id, { title: x.title, artist: x.artist });
    for (const x of lib) known.set(x.id, { title: x.title, artist: x.artist, album: x.album });
    const want = [...new Set([...lists.flatMap((l) => l.ids), ...hist.map((x) => x.id)])].filter((id) => !(known.get(id) || {}).thumbnail);
    const ask = async (req) => {
      if (ytmAccountInfo().signedIn) { try { return await ytmAuthed(req); } catch { /* as nobody */ } }
      const r = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(20000) });
      return r.ok ? r.json() : null;
    };
    for (let i = 0; i < want.length && i < 20000; i += 150) {
      say(`Naming songs… ${Math.min(want.length, i + 150).toLocaleString()} of ${want.length.toLocaleString()}`);
      await Promise.all([0, 50, 100].map(async (o) => {
        const ids = want.slice(i + o, i + o + 50);
        if (!ids.length) return;
        const got = ytmusic.parseQueue(await ask(ytmusic.queueRequest(ids)).catch(() => null));
        for (const [id, m] of got) known.set(id, { ...(known.get(id) || {}), ...Object.fromEntries(Object.entries(m).filter(([, v]) => v != null && v !== '')) });
      }));
    }
    const item = (id) => { const m = known.get(id) || {}; return { url: takeout.songUrl(id), title: m.title || '', artist: m.artist || '', artistLinks: m.artistLinks || [], album: m.album || '', albumUrl: m.albumUrl || '', duration: m.duration || 0, thumbnail: m.thumbnail || '', ...(m.explicit ? { explicit: true } : {}) }; };
    const playlists = lists.map((l) => ({ name: l.name, items: l.ids.map(item).filter((x) => x.title) }));
    const plays = takeout.playsFrom(hist, known);
    say('');
    return { playlists, plays, counts: { playlists: playlists.length, songs: playlists.reduce((n, l) => n + l.items.length, 0), plays: hist.length } };
  } finally { if (tmp) fs.rm(tmp, { recursive: true, force: true }, () => {}); }
});
// ---------- Lyrics translated and romanized (src/lyrics-extra.js, when you ask for them) ----------
// Through Google Translate's free web address (the one its own page uses; no key, so it may stop working
// one day): each line translated into your language, and the original written in Latin letters (Japanese,
// Korean, Chinese, Russian, Greek …). The lines go together, a few thousand letters at a time, and come
// back in the same order; if Google joins or splits lines, they're asked one by one instead.
// → { lang (the lyrics' language), translation: [line …], romanization: [line …] } or null. Kept a week.
const lyrXCache = diskCache('lyrics-x', { ttl: 7 * 864e5, missTtl: 3600e3, max: 400 });
async function gtx(text, to) {
  const res = await net.fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(to)}&dt=t&dt=rm&dj=1`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: `q=${encodeURIComponent(text)}`, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Google Translate answered ${res.status}`);
  const j = await res.json();
  const sents = Array.isArray(j.sentences) ? j.sentences : [];
  return {
    lang: String(j.src || ''),
    trans: sents.map((x) => (typeof x.trans === 'string' ? x.trans : '')).join(''),
    roman: sents.map((x) => (typeof x.src_translit === 'string' ? x.src_translit : '')).join(''),
  };
}
// Your own translator (Settings → Lyrics translation), for the translation (Google still writes the
// romanization: they don't): DeepL with your key, or a LibreTranslate server. → [line …] in order.
async function deeplLines(lines, to, key) {
  const host = /:fx$/.test(key) ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
  const out = [];
  for (let k = 0; k < lines.length; k += 50) {
    const body = new URLSearchParams();
    for (const x of lines.slice(k, k + 50)) body.append('text', x);
    body.append('target_lang', to.toUpperCase() === 'EN' ? 'EN-US' : to.toUpperCase() === 'PT' ? 'PT-BR' : to.toUpperCase());
    const r = await net.fetch(`${host}/v2/translate`, { method: 'POST', headers: { Authorization: `DeepL-Auth-Key ${key}`, 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(20000) });
    if (r.status === 403) throw new Error('DeepL refused the key (check it in Settings → Lyrics translation)');
    if (r.status === 456) throw new Error("DeepL: this month's free characters are used up");
    if (!r.ok) throw new Error(`DeepL answered ${r.status}`);
    const j = await r.json();
    for (const x of j.translations || []) out.push(String(x.text || ''));
  }
  return out;
}
async function libreLines(lines, to, url, key) {
  const r = await net.fetch(`${url.replace(/\/+$/, '')}/translate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: lines, source: 'auto', target: to, format: 'text', ...(key ? { api_key: key } : {}) }), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`LibreTranslate answered ${r.status}`);
  const j = await r.json();
  const t = j.translatedText;
  return Array.isArray(t) ? t.map(String) : [String(t || '')];
}
const lyrTrOpts = () => {
  const s = readSettings();
  const service = ['google', 'deepl', 'libre'].includes(s.lyrTrService) ? s.lyrTrService : 'google';
  return { service, key: dec(s.lyrTrKey), url: /^https?:\/\/\S+$/i.test(s.lyrTrUrl || '') ? s.lyrTrUrl : '', to: /^[a-z]{2,3}$/.test(s.lyrTrTo || '') ? s.lyrTrTo : '' };
};
ipcMain.handle('lyrics-tr-get', () => { const o = lyrTrOpts(); return { service: o.service, hasKey: !!readSettings().lyrTrKey, url: o.url, to: o.to }; });
ipcMain.handle('lyrics-tr-set', async (_e, o = {}) => {
  const patch = {};
  if (['google', 'deepl', 'libre'].includes(o.service)) patch.lyrTrService = o.service;
  if (typeof o.key === 'string') patch.lyrTrKey = o.key.trim() ? await enc(o.key.trim().slice(0, 200)) : '';
  if (typeof o.url === 'string') patch.lyrTrUrl = /^https?:\/\/\S+$/i.test(o.url.trim()) ? o.url.trim() : '';
  if (typeof o.to === 'string') patch.lyrTrTo = /^[a-z]{2,3}$/.test(o.to) ? o.to : '';
  writeSettings(patch);
  const x = lyrTrOpts();
  return { service: x.service, hasKey: !!readSettings().lyrTrKey, url: x.url, to: x.to };
});
ipcMain.handle('lyrics-translate', async (_e, lines, to) => {
  const L = (Array.isArray(lines) ? lines : []).slice(0, 400).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 300));
  const opt = lyrTrOpts();
  to = opt.to || (/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(String(to || '')) ? String(to) : 'en');
  if (!L.some(Boolean)) return null;
  const own = (opt.service === 'deepl' && opt.key) || (opt.service === 'libre' && opt.url) ? opt.service : '';
  const key = crypto.createHash('sha1').update(`${own}|${to}|${L.join('\n')}`).digest('hex');
  const kept = lyrXCache.get(key);
  if (kept.hit) return kept.value;
  // Lines in groups of up to ~3000 letters (blank lines left out and put back after).
  const idx = L.map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
  const groups = [];
  let cur = [], size = 0;
  for (const i of idx) { if (cur.length && size + L[i].length > 3000) { groups.push(cur); cur = []; size = 0; } cur.push(i); size += L[i].length + 1; }
  if (cur.length) groups.push(cur);
  const translation = L.map(() => ''), romanization = L.map(() => '');
  let lang = '';
  try {
    for (const g of groups) {
      const r = await gtx(g.map((i) => L[i]).join('\n'), to);
      lang = lang || r.lang;
      const tr = r.trans.replace(/\n$/, '').split('\n'), rm = r.roman ? r.roman.replace(/\n$/, '').split('\n') : [];
      if (tr.length === g.length && (!rm.length || rm.length === g.length)) {
        g.forEach((i, k) => { translation[i] = (tr[k] || '').trim(); romanization[i] = (rm[k] || '').trim(); });
      } else {
        // Lines joined or split: one at a time (a few together).
        for (let k = 0; k < g.length; k += 4) {
          await Promise.all(g.slice(k, k + 4).map(async (i) => { const one = await gtx(L[i], to).catch(() => null); if (one) { translation[i] = one.trans.trim(); romanization[i] = one.roman.trim(); } }));
        }
      }
    }
  } catch (e) { console.warn('Lyrics translation:', e.message); if (!own) return null; }
  // Your own translator for the translation itself (Google's romanization kept).
  let by = 'Google';
  if (own) {
    const idxs = L.map((x, i) => (x ? i : -1)).filter((i) => i >= 0);
    try {
      const got = own === 'deepl' ? await deeplLines(idxs.map((i) => L[i]), to, opt.key) : await libreLines(idxs.map((i) => L[i]), to, opt.url, opt.key);
      if (got.length === idxs.length) { idxs.forEach((i, k) => { translation[i] = (got[k] || '').trim(); }); by = own === 'deepl' ? 'DeepL' : 'LibreTranslate'; }
    } catch (e) { console.warn('Lyrics translation:', e.message); if (!translation.some(Boolean)) return { lang, to, translation, romanization, error: e.message }; }
  }
  const out = { lang, to, translation, romanization, by };
  lyrXCache.set(key, out);
  return out;
});
// ---------- Discord bot (discord-bot.js; Settings → Music → Sharing → Discord bot) ----------
// Your own bot, run here while Nabbit is open. The token is kept encrypted like your other keys; the
// setup wizard picks it up from the clipboard when you copy it in the developer portal.
const dbotLib = require('./discord-bot');
let dbot = null, dbotStatus = { state: 'off', error: null, checks: {} }, dbotWatch = 0, dbotWatchUntil = 0;
// (also kept in userData\discord-bot-log.txt, the last 200 lines: what Discord said when something didn't work)
const dbotLog = (m) => {
  console.warn('Discord bot:', m);
  try {
    const f = path.join(app.getPath('userData'), 'discord-bot-log.txt');
    let old = '';
    try { old = fs.readFileSync(f, 'utf8'); } catch { /* new */ }
    fs.writeFileSync(f, `${old.split('\n').slice(-200).join('\n')}${new Date().toISOString()} ${String(m).replace(/[A-Za-z0-9_-]{23,30}\.[A-Za-z0-9_-]{5,8}\.[A-Za-z0-9_-]{27,45}/g, '[token]')}\n`);
  } catch { /* not kept */ }
};
function dbotTell() { if (win && !win.isDestroyed()) win.webContents.send('dbot-status', dbotPublic()); }
function dbotPublic() { const s = readSettings(); return { blocked: (s.dbotBlocked || []).length, join: s.dbotJoin || 'ask', requests: s.dbotRequests || 'ask', recap: s.dbotRecap !== false, sotd: s.dbotSotd !== false, on: !!s.dbotOn, hasToken: !!s.dbotToken, watching: !!dbotWatch, portal: dbotLib.PORTAL, ...dbotStatus }; }
// Its avatar: your Nabbit as he looks (his outfit and colours: the 512 px picture made for Discord, by
// nabbit-pet.js), else the Nabbit icon. That's what it starts with and the app's icon (a PNG); once
// bot-look.js has sent his pixel pictures, the bot's avatar is his head blinking and its banner him and
// his pet standing about (GIFs, made here).
function dbotAvatarFile() { try { if (fs.statSync(dcAvatarFile()).size > 100) return dcAvatarFile(); } catch { /* not made yet */ } return path.join(__dirname, 'src', 'assets', 'icon.png'); }
function dbotAvatar() { try { return `data:image/png;base64,${fs.readFileSync(dbotAvatarFile()).toString('base64')}`; } catch { return null; } }
const dbotSheetFile = () => path.join(app.getPath('userData'), 'discord-bot-sheet.png');
const dbotGifFile = (k) => path.join(app.getPath('userData'), `discord-bot-${k}.gif`);
const dbotGif = (k) => { try { return fs.readFileSync(dbotGifFile(k)); } catch { return null; } };
const sha12 = (...bufs) => { const h = crypto.createHash('sha1'); for (const b of bufs) if (b) h.update(b); return h.digest('hex').slice(0, 12); };
// What it should look like now: { avatar (data URI), banner (data URI or null), icon (PNG data URI), hash }.
function dbotLookNow() {
  let png = null;
  try { png = fs.readFileSync(dbotAvatarFile()); } catch { /* none */ }
  const av = dbotGif('avatar'), bn = dbotGif('banner');
  if (!png && !av) return null;
  return {
    avatar: av ? `data:image/gif;base64,${av.toString('base64')}` : `data:image/png;base64,${png.toString('base64')}`,
    banner: bn ? `data:image/gif;base64,${bn.toString('base64')}` : null,
    icon: png ? `data:image/png;base64,${png.toString('base64')}` : null,
    hash: sha12(av || png, bn), iconHash: png ? sha12(png) : '',
  };
}
ipcMain.on('dbot-look', (_e, o = {}) => {
  try {
    const out = {};
    for (const [k, max, scale] of [['avatar', { w: 64, h: 64, frames: 12 }, 0], ['banner', { w: 160, h: 64, frames: 16 }, 8]]) {
      const sp = dbotLib.lookCheck(o[k], max);
      if (!sp) { dbotLog(`look: the ${k} didn't come through`); return; }
      // The avatar about 512 px across, the banner 960 × 384: each of his pixels a crisp square.
      out[k] = badgeGif.encode({ ...sp, scale: scale || Math.max(1, Math.floor(512 / sp.w)) });
    }
    let changed = false;
    for (const k of ['avatar', 'banner']) {
      const old = dbotGif(k);
      if (old && old.equals(out[k])) continue;
      fs.writeFileSync(dbotGifFile(k), out[k]);
      changed = true;
    }
    // Him and his pet on a clear background, for friends' apps when listening together.
    if (typeof o.sheet === 'string' && o.sheet.startsWith('data:image/png;base64,') && o.sheet.length < 200000) fs.writeFileSync(dbotSheetFile(), Buffer.from(o.sheet.slice(22), 'base64'));
    if (changed) setTimeout(dbotAvatarSync, 5000);
  } catch (e) { dbotLog(`look: ${e.message}`); }
});
// His look changed (or the bot still has an older one): the bot's avatar and banner and the app's icon
// follow, at most every 10 minutes (Discord limits how often a profile can change).
let dbotAvTimer = 0, dbotAvAt = 0;
function dbotAvatarSync() {
  clearTimeout(dbotAvTimer);
  if (!dbot || dbotStatus.state !== 'online') return;
  const L = dbotLookNow();
  if (!L) return;
  const s = readSettings();
  if (s.dbotAvatarHash === L.hash && (!L.iconHash || s.dbotIconHash === L.iconHash)) return;
  const wait = dbotAvAt + 10 * 60000 - Date.now();
  if (wait > 0) { dbotAvTimer = setTimeout(dbotAvatarSync, wait + 1000); return; }
  dbotAvAt = Date.now();
  const b = dbot;
  (async () => {
    if (s.dbotAvatarHash !== L.hash) {
      try {
        await b.rest.req('PATCH', '/users/@me', { avatar: L.avatar, ...(L.banner ? { banner: L.banner } : {}) });
        writeSettings({ dbotAvatarHash: L.hash });
        dbotLog(`profile: your Nabbit as he looks now${L.banner ? ' (avatar and banner)' : ''}`);
      } catch (e) {
        dbotLog(`profile: ${e.status || ''} ${e.message}`);
        // A banner turned down (too big, or not allowed): the avatar on its own.
        if (L.banner && e.status === 400) {
          try { await b.rest.req('PATCH', '/users/@me', { avatar: L.avatar }); writeSettings({ dbotAvatarHash: L.hash }); dbotLog('profile: avatar only'); } catch (e2) { dbotLog(`avatar: ${e2.status || ''} ${e2.message}`); }
        }
        if (e.status === 429 || e.status === 400) dbotAvTimer = setTimeout(dbotAvatarSync, 10 * 60000);
      }
    }
    // The app's icon (a still picture: Discord takes no GIF there).
    if (L.icon && readSettings().dbotIconHash !== L.iconHash) {
      try { await b.rest.req('PATCH', '/applications/@me', { icon: L.icon }); writeSettings({ dbotIconHash: L.iconHash }); } catch (e) { dbotLog(`app icon: ${e.message}`); }
    }
    if (dbot === b && b.refresh) b.refresh();
  })();
}
// Its bio (the app's description): your level, top artist this week, since when, and your files.
// Made on start and every 30 minutes; sent only when it changed.
function dbotBioNow() {
  const a = acctRead();
  let level = 0;
  try { level = xpLib.levelOf(xpLoad().xp).level; } catch { /* no XP yet */ }
  // This week: the last 7 days of history, by time listened.
  const weekAgo = Date.now() - 7 * 86400000, by = new Map();
  let since = 0;
  const years = histYears();
  for (const y of years.slice(0, 2)) for (const e of histRead(y)) {
    if (e.t >= weekAgo && e.artist) { const k = String(e.artist).split(/\s*(?:,|;|&| feat\.? | ft\.? | x )\s*/i)[0].trim(); if (k) by.set(k, (by.get(k) || 0) + (e.s || 0)); }
  }
  if (years.length) { const first = histRead(years[years.length - 1]); for (const e of first) if (e.t && (!since || e.t < since)) since = e.t; }
  if (a && a.created && (!since || a.created < since)) since = a.created;
  const top = [...by.entries()].sort((x, y) => y[1] - x[1])[0];
  // Your files: as Local Files counts them.
  let files = null;
  try {
    const tr = Object.values(libLoad().tracks || {});
    if (tr.length) files = { albums: new Set(tr.map((t) => `${t.album || ''}|${t.albumArtist || t.artist || ''}`)).size, songs: tr.length, bytes: tr.reduce((n, t) => n + (t.size || 0), 0), secs: tr.reduce((n, t) => n + (t.duration || 0), 0) };
  } catch { /* no library */ }
  return dbotLib.bioText({ owner: a && a.user, level, topArtist: top && top[0], since, files, fmtLong: playerCore.fmtLong, hidden: dbotHidden() });
}
let dbotBioTimer = 0;
function dbotBioSync() {
  clearTimeout(dbotBioTimer);
  if (!dbot || dbotStatus.state !== 'online') return;
  dbotBioTimer = setTimeout(dbotBioSync, 30 * 60000);
  const b = dbot, now = b.app && b.app.description;
  if (!dbotLib.ourBio(now)) return; // one you wrote yourself stays
  let text;
  try { text = dbotBioNow(); } catch (e) { dbotLog(`bio: ${e.message}`); return; }
  if (text === now) return;
  b.rest.req('PATCH', '/applications/@me', { description: text })
    .then(() => { if (b.app) b.app.description = text; dbotLog('bio: updated'); })
    .catch((e) => dbotLog(`bio: ${e.status || ''} ${e.message}`));
}
// Sharing what you play: the same switch as your Discord status (Settings → Discord: Off hides it here too).
const dbotHidden = () => readSettings().discordMode === 'off';
// The dot and what's under its name: Listening to <artist>, with the song and album under it. (No custom
// status: Discord shows that as a bubble over the banner, on his pet; and a bot gets only one of them.)
// Online while you play; idle (the moon) when paused; nothing when nothing's on.
function dbotPresence() {
  if (!dbot) return;
  const n = nowState;
  if (n && n.has && n.title && !dbotHidden()) {
    const cut = (x, k = 128) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, k);
    // The artist as its name (what the member list shows under the bot's name); the song and album
    // under it on the profile's Listening to card.
    const who = cut(n.artist) || cut(n.title);
    dbot.presence({ name: who, type: 2, state: cut(n.artist ? [n.title, n.album].filter(Boolean).join(' — ') : n.album) || undefined }, n.playing ? 'online' : 'idle');
  } else dbot.presence(null, n && n.has && n.playing ? 'online' : 'idle');
}
// The listening history between two times (ms), from the year files they fall in.
function dbotHist(from, to) {
  const out = [];
  for (let y = new Date(from).getFullYear(); y <= new Date(to).getFullYear(); y++) for (const e of histRead(y)) if (e.t >= from && e.t < to) out.push(e);
  return out;
}
const dayStart = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
// Song of the day: yesterday's most played (worked out once a day). Settings: dbotSotd (on unless off).
const dbotSotdCache = { day: 0, v: null };
function dbotSotd() {
  if (readSettings().dbotSotd === false) return null;
  const today = dayStart(), y0 = dayStart(today - 12 * 3600000);
  if (dbotSotdCache.day !== today) { dbotSotdCache.day = today; try { dbotSotdCache.v = dbotLib.songOfDay(dbotHist(y0, today), y0); } catch { dbotSotdCache.v = null; } }
  return dbotSotdCache.v;
}
// ---------- The now-playing card (#now-playing in every server it's in that has one) ----------
// One message per server, edited as you play (a board of everyone's Nabbits, not a stream of posts):
// the song, its cover, playing / paused, and Offline when Nabbit closes. Kept in settings dbotCards
// { guildId: { ch, msg, cover } }; a card someone deleted is posted again.
let dbotCardTimer = 0, dbotCardBusy = null, dbotCardAgain = false, dbotSongAt = 0, dbotSongId = '', dbotOfflineAt = 0;
const dbotCardNo = new Map(); // server → when it was told it may not post there (tried again after 10 minutes: the Nabbits role may come)
// The song's cover as a small JPEG: { hash, data } or { url } (one already online), or null.
const dbotCoverCache = { key: '', v: null };
async function dbotCover(n) {
  const c = n && n.cover;
  if (!c) return null;
  if (dbotCoverCache.key === c) return dbotCoverCache.v;
  let v = null;
  try {
    let buf = null;
    if (c.startsWith('data:image/')) buf = Buffer.from(c.slice(c.indexOf(',') + 1), 'base64');
    else if (c.startsWith('nbcover://')) { const r = await net.fetch(c); if (r.ok) buf = Buffer.from(await r.arrayBuffer()); }
    else if (/^https:\/\//.test(c)) v = { url: c };
    if (buf) {
      let img = nativeImage.createFromBuffer(buf);
      if (!img.isEmpty()) {
        const sz = img.getSize();
        if (sz.width > 320) img = img.resize({ width: 320, quality: 'best' });
        const data = img.toJPEG(88);
        v = { data, hash: sha12(data) };
      }
    }
  } catch (e) { dbotLog(`cover: ${e.message}`); }
  dbotCoverCache.key = c; dbotCoverCache.v = v;
  return v;
}
function dbotCardState() {
  const n = nowState;
  if (!dbot || !n || !n.has || !n.title) return { state: 'idle', now: null };
  if (n.id !== dbotSongId) { dbotSongId = n.id; dbotSongAt = Date.now() - Math.max(0, (n.position || 0) * 1000); }
  return { state: n.playing ? 'playing' : 'paused', now: { title: n.title, artist: n.artist, album: n.album } };
}
// The card's buttons: ⏯ ⏭ ❤ and Request a song, then listen to it yourself.
function dbotCardRows(listen, state, offline) {
  const ctl = offline ? null : dbotLib.controlRow(state, { requests: readSettings().dbotRequests !== 'off' });
  return [ctl, listen].filter(Boolean);
}
// Brings every card up to date (a moment after a change, so skipping through songs is one edit).
function dbotCards(soon = 2500) {
  clearTimeout(dbotCardTimer);
  dbotCardTimer = setTimeout(() => { dbotCardsNow().catch((e) => dbotLog(`card: ${e.message}`)); }, soon);
}
async function dbotCardsNow(offline = false) {
  if (dbotCardBusy) { dbotCardAgain = true; return dbotCardBusy; }
  const b = dbot;
  if (!b || dbotStatus.state !== 'online') return null;
  dbotCardBusy = (async () => {
    const hidden = dbotHidden();
    const { state, now } = offline ? { state: 'offline', now: hidden ? null : dbotCardState().now } : dbotCardState();
    const cover = state === 'offline' || !now || hidden ? null : await dbotCover(nowState);
    const a = acctRead();
    const cards = { ...(readSettings().dbotCards || {}) };
    for (const { guildId, channelId } of b.channelsNamed('now-playing')) {
      if (Date.now() - (dbotCardNo.get(guildId) || 0) < 10 * 60000) continue;
      const have = cards[guildId] && cards[guildId].ch === channelId ? cards[guildId] : null;
      if (!have && (!now || offline || hidden)) continue; // (nothing to show yet: posted once something plays)
      const thumb = cover ? (cover.url || 'attachment://cover.jpg') : null;
      const embed = dbotLib.cardEmbed({ owner: a && a.user, avatarUrl: b.avatarUrl, now, state, since: offline ? Date.now() : state === 'playing' ? dbotSongAt : 0, thumb, sotd: hidden ? null : dbotSotd(), along: dbotTogLine(), hidden });
      const row = offline || hidden ? null : dbotLib.listenRow(now);
      // A new cover goes up as the card's attachment (replacing the last); the same one stays.
      const newFile = cover && cover.data && (!have || have.cover !== cover.hash);
      const body = { embeds: [embed], components: dbotCardRows(row, state, offline), allowed_mentions: { parse: [] }, ...(newFile ? { attachments: [{ id: 0, filename: 'cover.jpg' }] } : !cover || cover.url ? { attachments: [] } : {}) };
      const files = newFile ? [{ name: 'cover.jpg', data: cover.data, type: 'image/jpeg' }] : null;
      try {
        let m;
        if (have) {
          try { m = await b.rest.req('PATCH', `/channels/${channelId}/messages/${have.msg}`, body, { files }); } catch (e) {
            if (e.status !== 404) throw e;
            m = null; // deleted: a new one
          }
        }
        if (!m) {
          if (!now || offline) { delete cards[guildId]; continue; }
          // (a brand-new card needs its cover sent again)
          const nb = cover && cover.data ? { ...body, attachments: [{ id: 0, filename: 'cover.jpg' }] } : body;
          m = await b.rest.req('POST', `/channels/${channelId}/messages`, nb, { files: cover && cover.data ? [{ name: 'cover.jpg', data: cover.data, type: 'image/jpeg' }] : null });
        }
        const thumbUrl = m && m.embeds && m.embeds[0] && m.embeds[0].thumbnail ? m.embeds[0].thumbnail.url : null;
        cards[guildId] = { ch: channelId, msg: m.id, cover: cover ? cover.hash || cover.url : (have && have.cover) || '', thumb: thumbUrl };
      } catch (e) {
        dbotLog(`card in ${guildId}: ${e.status || ''} ${e.message}`);
        if (e.status === 403) dbotCardNo.set(guildId, Date.now()); // not allowed to post there (no Nabbits role yet?)
      }
    }
    writeSettings({ dbotCards: cards });
  })().finally(() => { dbotCardBusy = null; if (dbotCardAgain && !offline) { dbotCardAgain = false; dbotCards(500); } });
  return dbotCardBusy;
}
// The week in music: posted in #now-playing once a week (settings dbotRecap: on unless off; the first a
// week after the bot starts), and /recap any time.
function dbotRecapNow(from, to) {
  const a = acctRead();
  return dbotLib.recapEmbed(dbotLib.listenStats(dbotHist(from, to), from, to), { owner: a && a.user, avatarUrl: dbot && dbot.avatarUrl, from, to });
}
let dbotRecapTimer = 0;
async function dbotRecapCheck() {
  clearTimeout(dbotRecapTimer);
  dbotRecapTimer = setTimeout(dbotRecapCheck, 3600000);
  const b = dbot, s = readSettings();
  if (!b || dbotStatus.state !== 'online' || s.dbotRecap === false) return;
  const to = dayStart();
  if (!s.dbotRecapAt) { writeSettings({ dbotRecapAt: to }); return; }
  if (to - s.dbotRecapAt < 7 * 86400000) return;
  const from = to - 7 * 86400000, embed = dbotRecapNow(from, to);
  writeSettings({ dbotRecapAt: to });
  if (!/listened/.test(embed.description) || dbotHidden()) return; // (nothing played, or not sharing: no post)
  for (const { guildId, channelId } of b.channelsNamed('now-playing')) {
    if (Date.now() - (dbotCardNo.get(guildId) || 0) < 10 * 60000) continue;
    try { await b.rest.req('POST', `/channels/${channelId}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } }); dbotLog('recap: posted'); } catch (e) { dbotLog(`recap in ${guildId}: ${e.status || ''} ${e.message}`); }
  }
}
// Nabbit closing (or the bot turned off): the cards say Offline. Quitting waits for that (3 s at most).
let dbotQuitDone = false;
app.on('before-quit', (e) => {
  if (dbotQuitDone || !dbot || dbotStatus.state !== 'online' || (!Object.keys(readSettings().dbotCards || {}).length && !dbotTog)) return;
  e.preventDefault();
  dbotQuitDone = true;
  clearTimeout(dbotCardTimer);
  Promise.race([Promise.all([dbotTogEnd('closed'), Promise.resolve(dbotCardBusy).then(() => dbotCardsNow(true))]), new Promise((r) => setTimeout(r, 3000))]).catch(() => {}).finally(() => app.quit());
});
// Asking the player something (bot-actions.js): → its answer, or null after 10 s.
const dbotAsks = new Map();
let dbotAskN = 0;
function dbotAsk(what, arg, wait = 10000) {
  if (!win || win.isDestroyed()) return Promise.resolve(null);
  const id = ++dbotAskN;
  return new Promise((res) => {
    const t = setTimeout(() => { dbotAsks.delete(id); res(null); }, wait);
    dbotAsks.set(id, (v) => { clearTimeout(t); dbotAsks.delete(id); res(v); });
    win.webContents.send('dbot-ask', { id, what, arg });
  });
}
ipcMain.on('dbot-answer', (_e, id, out) => { const f = dbotAsks.get(id); if (f) f(out && typeof out === 'object' ? out : null); });
const dbotRemote = (cmd) => { if (win && !win.isDestroyed()) win.webContents.send('remote-cmd', { cmd, arg: 0 }); };
const songLine = (x) => (x ? `**${String(x.title).slice(0, 120)}**${x.artist ? ` — ${String(x.artist).slice(0, 80)}` : ''}` : '');
// Song requests (the 🙋 button on a card): a form, then a card in Nabbit (Settings → Discord bot: ask me,
// straight into the queue, or off). Whoever asked hears back (their answer, edited: 15 minutes at most).
const dbotReqs = new Map(); // rid → { user, q, hook, at }
const dbotReqLast = new Map(); // user id → when they last asked
let dbotReqN = 0;
async function dbotReqTell(r, text) { if (r.tell) { r.tell(text); return; } try { await dbot.rest.req('PATCH', `/webhooks/${r.hook.appId}/${r.hook.token}/messages/@original`, { content: text }); } catch { /* too late */ } }
async function dbotReqDo(r, how) {
  const got = await dbotAsk('find-play', { q: r.q, how });
  if (got) dbotReqTell(r, `✅ ${how === 'next' ? 'Playing next' : 'Added to the queue'}: ${songLine(got)}`);
  else dbotReqTell(r, `🤷 Couldn't find “${r.q.slice(0, 100)}”.`);
}
ipcMain.on('dbot-request-answer', (_e, rid, how) => {
  if (typeof rid === 'string' && rid.startsWith('f:')) { // (a friend request: Accept / No)
    const id = rid.slice(2);
    const x = (readSettings().dbotFriendIn || {})[id];
    if (!x) return;
    if (how === 'yes') { dbotFriendAdd(id, x.name, x.sheet); dbotFSend('friendok', {}, [id], dbotSheet()); dbotTogToast(`🤝 You and ${x.name} are friends`); setTimeout(dbotFriendsPoll, 2000); } else { fPatch('dbotFriendIn', (o) => { delete o[id]; }); dbotFSend('friendno', {}, [id]); }
    dbotFTell();
    return;
  }
  const j = dbotJoinReqs.get(rid);
  if (j) {
    dbotJoinReqs.delete(rid);
    if (!dbot) return;
    if (how === 'yes' || how === 'always') {
      if (how === 'always') writeSettings({ dbotTrusted: [...new Set([...(readSettings().dbotTrusted || []), j.id])].slice(-100) });
      dbotTogAccept(j);
    } else dbotTogSend('no', {}, [j.id], j.channel);
    return;
  }
  const r = dbotReqs.get(rid);
  if (!r || !dbot) return;
  dbotReqs.delete(rid);
  if (how === 'next' || how === 'end') dbotReqDo(r, how);
  else dbotReqTell(r, '🙅 Not this time.');
});
setInterval(() => { for (const [rid, r] of dbotReqs) if (Date.now() - r.at > 14 * 60000) { dbotReqs.delete(rid); if (win && !win.isDestroyed()) win.webContents.send('dbot-request', { rid, gone: true }); } }, 60000).unref();
async function dbotPlPlay(ctx, shuffle) {
  if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
  const r = await dbotAsk('pl-play', { id: String(ctx.customId).split(':')[1], shuffle });
  await ctx.reply(r && r.ok ? (shuffle ? '🔀 Shuffling it.' : '▶️ Playing it.') : 'That playlist is empty or gone.', { ephemeral: true });
}
const dbotOwnerName = () => { const a = acctRead(); return (a && a.user) || 'its owner'; };
// Listening along: your player is the host's till you leave.
async function dbotAlongHeld(ctx) { if (dbotTog && dbotTog.role === 'guest' && !dbotTog.pending) { await ctx.reply(`🔒 You're listening along with ${dbotTog.hostName}: \`/leave\` first.`, { ephemeral: true }); return true; } return false; }
const dbotOnlyOwner = (ctx) => ctx.reply(`Only ${dbotOwnerName()} can control this Nabbit.${readSettings().dbotRequests !== 'off' ? ' Use 🙋 **Request a song** on its card.' : ''}`, { ephemeral: true });
// ---------- Friends (the Friends button by the logo: friends.js) ----------
// Each friend is their Nabbit (its bot's id): asked with + Add a friend, they say yes or no. Friends
// ask each other's Nabbits, in #nabbit-sync (the Nabbit server's, else any shared), for:
//   a quick status (every 75 s, one message to all: what's on, level, listening along), the full
//   profile when you open one (profile.json + their picture), a playlist's songs, a song request, a
//   song for a shared playlist. Each message is deleted a little after it's read.
// What yours shows is up to Settings → Discord bot → Friends can see (dbotFriendShow), and Show what
// I'm listening to (dbotHidden). Settings: dbotFriends { id: { name, since, sheet } }, dbotFriendIn
// (asking you) / dbotFriendOut (you asked) { id: { name, at } }.
const dbotFStatus = new Map(); // id → { online, seen, lite, full, fullAt }
let dbotFPoll = 0;
const fShow = () => ({ playing: true, stats: true, top: true, playlists: true, room: true, hidden: [], join: true, request: true, ...(readSettings().dbotFriendShow || {}) });
const fList = () => readSettings().dbotFriends || {};
function dbotFriendCh() {
  if (!dbot) return null;
  const ng = readSettings().dbotNabbitGuild, all = dbot.channelsNamed('nabbit-sync');
  return all.find((c) => c.guildId === ng) || all[0] || null;
}
// A message to friends' Nabbits, deleted after ttl ms (they've read it by then).
async function dbotFSend(verb, data, to, files = null, ttl = 30000) {
  const ch = dbotFriendCh();
  if (!ch) return null;
  const m = await dbotTogSend(verb, data, to, ch.channelId, files);
  if (m && ttl) setTimeout(() => { if (dbot) dbot.rest.req('DELETE', `/channels/${ch.channelId}/messages/${m.id}`).catch(() => {}); }, ttl).unref();
  return m;
}
function dbotFTell() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('friends', dbotFriendsView());
}
function dbotFriendsView() {
  const s = readSettings(), fr = fList();
  const friends = Object.entries(fr).map(([id, f]) => {
    const st = dbotFStatus.get(id) || {};
    return { id, name: f.name, sheet: (st.full && st.full.sheet) || f.sheet || '', since: f.since, unread: ((chatStore()[id] || {}).unread) || 0, online: !!st.online, seen: st.seen || 0, lite: st.lite || null, full: st.full || null };
  }).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return {
    on: !!dbot && dbotStatus.state === 'online', me: dbot ? { code: dbot.id, name: dbotMyName() } : null, hasChannel: !!dbotFriendCh(),
    friends, incoming: Object.entries(s.dbotFriendIn || {}).map(([id, x]) => ({ id, ...x })), outgoing: Object.entries(s.dbotFriendOut || {}).map(([id, x]) => ({ id, ...x })),
    show: fShow(), along: dbotTog ? { role: dbotTog.role, host: dbotTog.host || '', guests: dbotTog.role === 'host' ? [...dbotTog.guests.keys()] : [] } : null,
  };
}
const fPatch = (k, fn) => { const o = { ...(readSettings()[k] || {}) }; fn(o); writeSettings({ [k]: o }); };
function dbotFriendAdd(id, name, sheet) {
  fPatch('dbotFriends', (o) => { o[id] = { name: String(name || 'A Nabbit').slice(0, 80), since: (o[id] && o[id].since) || Date.now(), sheet: sheet || (o[id] && o[id].sheet) || '' }; });
  fPatch('dbotFriendIn', (o) => { delete o[id]; });
  fPatch('dbotFriendOut', (o) => { delete o[id]; });
}
// What your Nabbit shows a friend. lite: a status (fits in a message); else the whole profile.
function dbotMyProfile(lite) {
  const sh = fShow(), n = nowState, hidden = dbotHidden() || !sh.playing;
  const p = { lv: 0, s: n && n.has ? (n.playing ? 'playing' : 'paused') : 'idle' };
  try { p.lv = xpLib.levelOf(xpLoad().xp).level; } catch { /* none */ }
  if (n && n.has && n.title && !hidden) {
    const pos = dbotNowPos();
    Object.assign(p, { t: String(n.title).slice(0, 150), a: String(n.artist || '').slice(0, 120), al: String(n.album || '').slice(0, 120), pos: Math.round((pos && pos.position) || 0), len: Math.round(n.duration || 0) });
  }
  if (dbotTog) p.along = dbotTog.role === 'guest' ? `with ${dbotTog.hostName}` : dbotTog.guests.size ? `${dbotTog.guests.size} along` : '';
  p.join = !!sh.join && readSettings().dbotJoin !== 'off';
  p.req = !!sh.request && readSettings().dbotRequests !== 'off';
  if (lite) return p;
  const a = acctRead();
  let since = 0;
  try { const ys = histYears(); if (ys.length) for (const e of histRead(ys[ys.length - 1])) if (e.t && (!since || e.t < since)) since = e.t; } catch { /* none */ }
  if (a && a.created && (!since || a.created < since)) since = a.created;
  const full = { ...p, name: dbotMyName(), since };
  if (sh.stats) {
    try {
      const tr = Object.values(libLoad().tracks || {});
      full.stats = { albums: new Set(tr.map((t) => `${t.album || ''}|${t.albumArtist || t.artist || ''}`)).size, songs: tr.length, bytes: tr.reduce((x, t) => x + (t.size || 0), 0), secs: tr.reduce((x, t) => x + (t.duration || 0), 0) };
    } catch { /* none */ }
  }
  if (sh.room !== false && readSettings().room) full.room = readSettings().room;
  if (sh.top && !dbotHidden()) {
    try { const to = Date.now(); full.top = dbotLib.listenStats(dbotHist(to - 7 * 86400000, to), 0, Infinity).topArtists.map((x) => ({ n: x.name, plays: x.plays })); } catch { /* none */ }
  }
  return full;
}
async function dbotMyPlaylists() {
  const sh = fShow();
  if (!sh.playlists) return [];
  const r = await dbotAsk('pl-names', { q: '' }, 3000);
  const collab = readSettings().dbotCollab || [];
  return ((r && r.list) || []).filter((x) => !sh.hidden.includes(x.id)).slice(0, 25).map((x) => ({ id: x.id, name: x.name, count: x.count, collab: collab.includes(x.id) }));
}
// Every friend's status: one ask to them all; whoever doesn't answer in 12 s is offline.
async function dbotFriendsPoll() {
  clearTimeout(dbotFPoll);
  dbotFPoll = setTimeout(dbotFriendsPoll, 75000);
  const ids = Object.keys(fList());
  if (!dbot || dbotStatus.state !== 'online' || !ids.length) return;
  const at = Date.now();
  for (let k = 0; k < ids.length; k += 20) await dbotFSend('ask', { lite: true }, ids.slice(k, k + 20));
  setTimeout(() => {
    let changed = false;
    for (const id of ids) { const st = dbotFStatus.get(id); if (st && st.online && (st.seen || 0) < at) { st.online = false; changed = true; } if (!st) { dbotFStatus.set(id, { online: false, seen: 0 }); changed = true; } }
    if (changed) dbotFTell();
  }, 12000).unref();
}
const fUrl = (x) => (/^https:\/\/(cdn|media)\.discordapp\.(com|net)\//.test(x || '') ? x : '');
const fJson = async (d, name) => { const u = attUrl(d, name); if (!u) return null; try { const r = await net.fetch(u); return r.ok ? await r.json() : null; } catch { return null; } };
const fWaits = new Map(); // `${id}:${verb}` → resolve (an answer we're waiting for)
const fWait = (id, verb, ms = 12000) => new Promise((res) => { const k = `${id}:${verb}`; const t = setTimeout(() => { fWaits.delete(k); res(null); }, ms); fWaits.set(k, (v) => { clearTimeout(t); fWaits.delete(k); res(v); }); });
const fDone = (id, verb, v) => { const f = fWaits.get(`${id}:${verb}`); if (f) f(v); };
// A friends message (true: it was one, handled).
function dbotFriendMsg(m, d, from, name) {
  const v = m.verb;
  if (!['friend', 'friendok', 'friendno', 'unfriend', 'ask', 'profile', 'plask', 'pl', 'pladd', 'req', 'reqd', 'msg', 'msgok', 'msgre'].includes(v)) return false;
  const s = readSettings(), fr = fList(), isFriend = !!fr[from], blocked = (s.dbotBlocked || []).includes(from);
  if (blocked) return true;
  if (v === 'friend') {
    if (isFriend) { dbotFSend('friendok', {}, [from], dbotSheet()); return true; }
    if ((s.dbotFriendOut || {})[from]) { dbotFriendAdd(from, name, attUrl(d, 'sheet.png')); dbotFSend('friendok', {}, [from], dbotSheet()); dbotTogToast(`🤝 You and ${name} are friends`); dbotFTell(); return true; }
    if (Object.keys(s.dbotFriendIn || {}).length >= 20) return true;
    fPatch('dbotFriendIn', (o) => { o[from] = { name, at: Date.now(), sheet: attUrl(d, 'sheet.png'), owner: String(m.data.owner || '').slice(0, 60) }; });
    if (win && !win.isDestroyed()) { win.webContents.send('dbot-request', { rid: `f:${from}`, kind: 'friend', user: name }); if (!win.isFocused()) win.flashFrame(true); }
    dbotFTell();
    return true;
  }
  if (v === 'friendok') { if ((s.dbotFriendOut || {})[from] || isFriend) { dbotFriendAdd(from, name, attUrl(d, 'sheet.png')); dbotTogToast(`🤝 ${name} said yes: you're friends`); dbotFTell(); dbotFriendsPoll(); } return true; }
  if (v === 'friendno') { fPatch('dbotFriendOut', (o) => { delete o[from]; }); dbotFTell(); return true; }
  if (v === 'unfriend') { fPatch('dbotFriends', (o) => { delete o[from]; }); dbotFStatus.delete(from); dbotFTell(); return true; }
  if (!isFriend) return true; // (the rest: friends only)
  if (v === 'ask') {
    if (m.data.lite) dbotFSend('profile', { lite: dbotMyProfile(true) }, [from]);
    else (async () => {
      const doc = { ...dbotMyProfile(false), playlists: await dbotMyPlaylists() };
      dbotFSend('profile', { full: true }, [from], [{ name: 'profile.json', data: Buffer.from(JSON.stringify(doc)), type: 'application/json' }, ...(dbotSheet() || [])]);
    })();
    return true;
  }
  if (v === 'profile') {
    const st = dbotFStatus.get(from) || {};
    st.online = true; st.seen = Date.now();
    if (m.data.lite && typeof m.data.lite === 'object') st.lite = m.data.lite;
    dbotFStatus.set(from, st);
    chatFlush(from); // (they're on: anything of yours still waiting goes)
    if (m.data.full) fJson(d, 'profile.json').then((doc) => {
      if (doc && typeof doc === 'object') { st.full = { ...doc, sheet: fUrl(attUrl(d, 'sheet.png')) }; st.lite = doc; st.fullAt = Date.now(); if (st.full.sheet) fPatch('dbotFriends', (o) => { if (o[from]) o[from].sheet = st.full.sheet; }); }
      dbotFTell(); fDone(from, 'profile', st.full);
    });
    else dbotFTell();
    return true;
  }
  if (v === 'plask') {
    const id = String(m.data.id || '');
    (async () => {
      const shared = (await dbotMyPlaylists()).some((x) => x.id === id);
      const r = shared ? await dbotAsk('pl-tracks', { id }, 5000) : null;
      dbotFSend('pl', { id, ok: !!r }, [from], r ? [{ name: 'pl.json', data: Buffer.from(JSON.stringify(r)), type: 'application/json' }] : null);
    })();
    return true;
  }
  if (v === 'pl') { (m.data.ok ? fJson(d, 'pl.json') : Promise.resolve(null)).then((doc) => fDone(from, 'pl', doc)); return true; }
  if (v === 'pladd') {
    const id = String(m.data.id || ''), q = String(m.data.q || '').slice(0, 150);
    if (!(s.dbotCollab || []).includes(id) || !q) { dbotFSend('reqd', { text: 'That playlist isn\'t open for adding.' }, [from]); return true; }
    dbotAsk('pl-add', { id, q, who: name }).then((got) => dbotFSend('reqd', { text: got ? `➕ Added ${got.title} to the playlist` : `🤷 Couldn't find “${q}”` }, [from]));
    return true;
  }
  if (v === 'req') {
    const q = String(m.data.q || '').replace(/\s+/g, ' ').trim().slice(0, 150), mode = s.dbotRequests || 'ask';
    if (!q) return true;
    if (!fShow().request || mode === 'off') { dbotFSend('reqd', { text: `${dbotMyName()} isn't taking requests right now.` }, [from]); return true; }
    const r = { user: name, q, at: Date.now(), tell: (text) => dbotFSend('reqd', { text }, [from]) };
    if (mode === 'auto') { dbotReqDo(r, 'end'); return true; }
    if (dbotReqs.size >= 5) { r.tell('They have a few requests waiting already: try again in a bit.'); return true; }
    const rid = ++dbotReqN;
    dbotReqs.set(rid, r);
    r.tell(`🙋 Asked ${dbotMyName()}. You'll hear back here.`);
    dbotAsk('find', { q }).then((found) => { if (win && !win.isDestroyed()) { win.webContents.send('dbot-request', { rid, user: name, q, found }); if (!win.isFocused()) win.flashFrame(true); } });
    return true;
  }
  if (v === 'reqd') { const tx = String(m.data.text || '').slice(0, 200); if (tx) dbotTogToast(`${name}: ${tx}`); fDone(from, 'reqd', tx); return true; }
  // Chat: a message (always answered, so they stop resending it; shown once), their got-it, a reaction.
  if (v === 'msg') {
    dbotFSend('msgok', { mid: String(m.data.mid || '').slice(0, 40) }, [from], null, 15000);
    const st = chatStore(), got = chatLib.addTheirs(st, from, m.data);
    if (got) {
      chatSave();
      if (win && !win.isDestroyed()) { win.webContents.send('friends-chat', { id: from, name, msg: got }); if (!win.isFocused()) win.flashFrame(true); }
      dbotFTell();
    }
    return true;
  }
  if (v === 'msgok') { if (chatLib.delivered(chatStore(), from, String(m.data.mid || ''))) { chatSave(); chatTell(from); } return true; }
  if (v === 'msgre') { if (chatLib.react(chatStore(), from, String(m.data.mid || ''), 'them', String(m.data.e || ''))) { chatSave(); chatTell(from); } return true; }
  return true;
}
// ---------- Chat (friends.js's Chat tab; src/friend-chat.js keeps the rules) ----------
const chatLib = require('./src/friend-chat.js');
const chatFile = () => path.join(app.getPath('userData'), 'friend-chat.json');
let chatData = null, chatSaveT = 0;
const chatSentAt = new Map(); // message id → when it last went (so a resend waits a bit)
function chatStore() {
  if (!chatData) { try { chatData = JSON.parse(fs.readFileSync(chatFile(), 'utf8')) || {}; } catch { chatData = {}; } if (typeof chatData !== 'object' || Array.isArray(chatData)) chatData = {}; }
  return chatData;
}
function chatSave() {
  clearTimeout(chatSaveT);
  chatSaveT = setTimeout(() => { try { const f = chatFile(); fs.writeFileSync(`${f}.tmp`, JSON.stringify(chatData || {})); fs.renameSync(`${f}.tmp`, f); } catch (e) { console.warn('Chat save:', e.message); } }, 400);
}
const chatTell = (id) => { if (win && !win.isDestroyed()) win.webContents.send('friends-chat', { id, update: true }); };
// Yours that haven't reached them yet: sent (again) now, if the bot's on.
function chatFlush(id) {
  if (!fOk() || !fList()[id]) return;
  const now = Date.now();
  for (const m of chatLib.due(chatStore(), id, now, chatSentAt)) { chatSentAt.set(m.id, now); dbotFSend('msg', chatLib.wire(m), [id], null, 60000); }
  chatSave();
}
setInterval(() => { for (const id of Object.keys(chatStore())) if ((dbotFStatus.get(id) || {}).online) chatFlush(id); }, 30000).unref();
// The app's side (friends.js).
const fOk = () => !!dbot && dbotStatus.state === 'online';
ipcMain.handle('friends-get', () => dbotFriendsView());
// Your own profile, as friends see it (what Friends can see allows), with your picture.
ipcMain.handle('friends-me', async () => {
  const doc = { ...dbotMyProfile(false), playlists: fShow().playlists ? await dbotMyPlaylists() : undefined };
  let sheet = '';
  try { sheet = `data:image/png;base64,${fs.readFileSync(dbotSheetFile()).toString('base64')}`; } catch { /* not made yet */ }
  return { ...doc, name: dbotMyName(), sheet, code: dbot ? dbot.id : '', online: fOk() };
});
ipcMain.handle('friends-candidates', async () => {
  // The Nabbits in the Nabbit server (its members that are bots), not you and not friends already.
  if (!fOk()) return { list: [], why: 'Your Nabbit isn\'t online.' };
  const ng = readSettings().dbotNabbitGuild, fr = fList();
  if (!ng) return { list: [], why: 'Your Nabbit isn\'t in the Nabbit server yet.' };
  try {
    const ms = await dbot.rest.req('GET', `/guilds/${ng}/members?limit=1000`);
    return { list: (ms || []).filter((x) => x.user && x.user.bot && x.user.id !== dbot.id && !fr[x.user.id]).map((x) => ({ id: x.user.id, name: x.nick || x.user.global_name || x.user.username })).slice(0, 200) };
  } catch (e) { return { list: [], why: e.status === 403 ? 'Discord won\'t list the server\'s members for your Nabbit: add them with their friend code.' : e.message }; }
});
ipcMain.handle('friends-add', async (_e, code) => {
  if (!fOk()) return { error: 'Your Nabbit isn\'t online (Settings → Discord bot).' };
  const id = String(code || '').trim().replace(/[<@!>]/g, '');
  if (!/^\d{15,25}$/.test(id)) return { error: 'A friend code is the long number under their Friends panel.' };
  if (id === dbot.id) return { error: 'That\'s your own code.' };
  if ((readSettings().dbotBlocked || []).includes(id)) return { error: 'You blocked that Nabbit.' };
  let u = null;
  try { u = await dbot.rest.req('GET', `/users/${id}`); } catch { /* no such */ }
  if (!u || !u.bot) return { error: 'No Nabbit has that code.' };
  if (!dbotFriendCh()) return { error: 'Your Nabbit has no #nabbit-sync to talk in (join the Nabbit server).' };
  const name = String(u.global_name || u.username || 'A Nabbit').slice(0, 80);
  if ((readSettings().dbotFriendIn || {})[id]) { dbotFriendAdd(id, name); dbotFSend('friendok', {}, [id], dbotSheet()); dbotFTell(); return { ok: true, name, friends: true }; }
  fPatch('dbotFriendOut', (o) => { o[id] = { name, at: Date.now() }; });
  const m = await dbotFSend('friend', { owner: (acctRead() && acctRead().user) || '' }, [id], dbotSheet(), 120000);
  dbotFTell();
  return m ? { ok: true, name } : { error: 'Couldn\'t post in #nabbit-sync: does your Nabbit have the Nabbits role?' };
});
ipcMain.handle('friends-answer', (_e, id, yes) => {
  const x = (readSettings().dbotFriendIn || {})[id];
  if (!x) return dbotFriendsView();
  if (yes) { dbotFriendAdd(id, x.name, x.sheet); dbotFSend('friendok', {}, [id], dbotSheet()); dbotTogToast(`🤝 You and ${x.name} are friends`); setTimeout(dbotFriendsPoll, 2000); } else { fPatch('dbotFriendIn', (o) => { delete o[id]; }); dbotFSend('friendno', {}, [id]); }
  dbotFTell();
  return dbotFriendsView();
});
ipcMain.handle('friends-remove', (_e, id, block) => {
  fPatch('dbotFriends', (o) => { delete o[id]; });
  fPatch('dbotFriendOut', (o) => { delete o[id]; });
  fPatch('dbotFriendIn', (o) => { delete o[id]; });
  dbotFStatus.delete(id);
  if (fOk()) dbotFSend('unfriend', {}, [id]);
  if (block) { writeSettings({ dbotBlocked: [...new Set([...(readSettings().dbotBlocked || []), id])].slice(-200) }); dbotTogKick(id, true); }
  dbotFTell();
  return dbotFriendsView();
});
ipcMain.handle('friends-profile', async (_e, id) => {
  if (!fOk() || !fList()[id]) return null;
  const st = dbotFStatus.get(id);
  if (st && st.full && Date.now() - (st.fullAt || 0) < 20000) return st.full;
  const wait = fWait(id, 'profile');
  await dbotFSend('ask', { lite: false }, [id]);
  return wait;
});
ipcMain.handle('friends-playlist', async (_e, id, plId) => {
  if (!fOk() || !fList()[id]) return null;
  const wait = fWait(id, 'pl');
  await dbotFSend('plask', { id: String(plId) }, [id]);
  return wait;
});
ipcMain.handle('friends-pl-play', async (_e, id, plId, shuffle) => {
  if (!fOk() || !fList()[id]) return { error: 'Not a friend' };
  if (dbotTog && dbotTog.role === 'guest' && !dbotTog.pending) return { error: `You're listening along with ${dbotTog.hostName}: leave first.` };
  const wait = fWait(id, 'pl');
  await dbotFSend('plask', { id: String(plId) }, [id]);
  const doc = await wait;
  if (!doc || !Array.isArray(doc.tracks)) return { error: 'They didn\'t answer (offline, or it isn\'t shared any more).' };
  dbotAsk('play-found', { list: doc.tracks.slice(0, 200), shuffle: !!shuffle, name: doc.name }, 2000);
  return { ok: true, count: doc.tracks.length };
});
ipcMain.handle('friends-pl-add', async (_e, id, plId, q) => {
  if (!fOk() || !fList()[id]) return { error: 'Not a friend' };
  const wait = fWait(id, 'reqd', 20000);
  await dbotFSend('pladd', { id: String(plId), q: String(q || '').slice(0, 150) }, [id]);
  return { text: (await wait) || 'No answer (they may be offline).' };
});
ipcMain.handle('friends-request', async (_e, id, q) => {
  if (!fOk() || !fList()[id]) return { error: 'Not a friend' };
  const wait = fWait(id, 'reqd', 15000);
  await dbotFSend('req', { q: String(q || '').slice(0, 150) }, [id]);
  return { text: (await wait) || 'No answer (they may be offline).' };
});
ipcMain.handle('friends-join', async (_e, id) => {
  if (!fOk() || !fList()[id]) return { error: 'Not a friend' };
  const ch = dbotFriendCh();
  if (!ch) return { error: 'No #nabbit-sync to talk in.' };
  const err = await dbotTogJoin(id, fList()[id].name, ch);
  return err ? { error: err } : { ok: true };
});
// Chat: a friend's messages (opening it reads them), sending, reacting, clearing.
ipcMain.handle('friends-chat-get', (_e, id, read) => {
  const t = chatStore()[String(id)] || { m: [], unread: 0 };
  if (read && t.unread) { t.unread = 0; chatSave(); dbotFTell(); }
  return { msgs: t.m, emotes: chatLib.EMOTES, max: chatLib.TEXT_MAX };
});
ipcMain.handle('friends-chat-send', (_e, id, d) => {
  id = String(id);
  if (!fList()[id]) return { error: 'Only friends can chat' };
  const b = chatLib.body(d);
  if (!b) return { error: 'Nothing to send' };
  const m = chatLib.addMine(chatStore(), id, b);
  chatSave();
  if (fOk()) { chatSentAt.set(m.id, Date.now()); dbotFSend('msg', chatLib.wire(m), [id], null, 60000); }
  return { msg: m, queued: !fOk() || !(dbotFStatus.get(id) || {}).online };
});
ipcMain.handle('friends-chat-react', (_e, id, mid, e) => {
  id = String(id);
  if (!chatLib.react(chatStore(), id, String(mid), 'me', String(e || ''))) return { error: 'Can\'t react to that' };
  chatSave();
  if (fOk() && fList()[id]) dbotFSend('msgre', { mid: String(mid), e: String(e || '') }, [id], null, 30000);
  return { ok: true };
});
ipcMain.handle('friends-chat-clear', (_e, id) => { delete chatStore()[String(id)]; chatSave(); dbotFTell(); return { ok: true }; });
ipcMain.handle('friends-show', (_e, o = {}) => {
  const cur = fShow(), next = { ...cur };
  for (const k of ['playing', 'stats', 'top', 'playlists', 'room', 'join', 'request']) if (typeof o[k] === 'boolean') next[k] = o[k];
  if (typeof o.plHide === 'string') next.hidden = [...new Set([...cur.hidden, o.plHide])].slice(-200);
  if (typeof o.plShow === 'string') next.hidden = cur.hidden.filter((x) => x !== o.plShow);
  writeSettings({ dbotFriendShow: next });
  return dbotFriendsView();
});
// ---------- Together (the Nabbits in #nabbit-sync: discord-bot.js syncMsg / parseSync) ----------
// As the host: { role: 'host', guild, channel, guests: Map(bot id → name), votes: Set, voteFor }.
// As a listener: { role: 'guest', guild, channel, host (bot id), hostName, pending, last (ms) }.
// Nothing is streamed: each Nabbit plays its own copy (bot-actions.js sync-to).
let dbotTog = null, dbotTogLast = '', dbotTogBeat = 0, dbotTogBusy = false, dbotTogNext = null;
const dbotJoinReqs = new Map(); // rid → { id, name, guild, channel }
function dbotTogLine() {
  const t = dbotTog;
  if (!t) return '';
  if (t.role === 'host') return t.guests.size ? `👥 ${t.guests.size} listening along` : '';
  return t.pending ? '' : `🎧 Listening along with ${t.hostName}`;
}
const dbotMyName = () => dbotLib.botName(acctRead() && acctRead().user);
// files: [{ name, data, type }] sent with it (your Nabbit's picture, the crew list).
async function dbotTogSend(verb, data, to, channel = dbotTog && dbotTog.channel, files = null) {
  if (!dbot || !channel) return null;
  const body = dbotLib.syncMsg(verb, data, to);
  if (files && files.length) body.attachments = files.map((f, i) => ({ id: i, filename: f.name }));
  try { return await dbot.rest.req('POST', `/channels/${channel}/messages`, body, { files }); } catch (e) { dbotLog(`together ${verb}: ${e.status || ''} ${e.message}`); return null; }
}
// Your Nabbit's picture (bot-look.js sheet), to send with join / welcome.
const dbotSheet = () => { try { return [{ name: 'sheet.png', data: fs.readFileSync(dbotSheetFile()), type: 'image/png' }]; } catch { return null; } };
const attUrl = (d, name) => { const a = ((d && d.attachments) || []).find((x) => x && x.filename === name); return a && /^https:\/\/(cdn|media)\.discordapp\.(com|net)\//.test(a.url) ? a.url : ''; };
// Who's listening together, to this app (bot-crew.js: their Nabbits on the play bar) and, as the host,
// to everyone (crew.json: { host: { id, name, sheet }, guests: [...] }).
function dbotCrewTell(list) {
  const t = dbotTog;
  if (!win || win.isDestroyed()) return;
  if (!t) { win.webContents.send('dbot-crew', { role: '', crew: [] }); dbotAsk('sync-stop', null, 1000); return; }
  if (t.role === 'host') win.webContents.send('dbot-crew', { role: 'host', crew: [...t.guests].map(([id, name]) => ({ id, name, sheet: t.sheets.get(id) || '', role: 'guest' })) });
  else win.webContents.send('dbot-crew', { role: 'guest', host: t.pending ? '' : t.hostName, crew: list || t.crew || [] });
}
function dbotCrewSend() {
  const t = dbotTog;
  dbotCrewTell();
  if (!t || t.role !== 'host' || !t.guests.size) return;
  const doc = { host: { id: dbot.id, name: dbotMyName(), sheet: t.mySheet || '' }, guests: [...t.guests].map(([id, name]) => ({ id, name, sheet: t.sheets.get(id) || '' })) };
  dbotTogSend('crew', {}, [...t.guests.keys()], t.channel, [{ name: 'crew.json', data: Buffer.from(JSON.stringify(doc)), type: 'application/json' }]).then((m) => {
    if (!m) return;
    const old = t.crewMsg;
    t.crewMsg = m.id;
    if (old) dbot.rest.req('DELETE', `/channels/${t.channel}/messages/${old}`).catch(() => {});
  });
}
const dbotNowPos = () => (nowState ? { ...nowState, position: (nowState.position || 0) + (nowState.playing ? (Date.now() - nowStateAt) / 1000 : 0) } : null);
// The host's song to every listener (the last one deleted, so the channel stays empty).
// A new song, with listeners: the host pauses at its start till each listener has it loaded (they say
// 'ready'), 10 s at most, then everyone starts together.
let dbotHold = null; // { title, need: Set(guest ids), paused, timer }
function dbotHoldStart() {
  const t = dbotTog;
  dbotHoldEnd(false);
  if (!t || t.role !== 'host' || !t.guests.size || !nowState || !nowState.title) return;
  dbotHold = { title: nowState.title, need: new Set(t.guests.keys()), paused: true, timer: setTimeout(() => dbotHoldEnd(true, 'waited 10 s'), 10000) };
  dbotAsk('hold', { on: true, n: t.guests.size }, 2000); // (held even while it's still loading)
  dbotLog(`hold: ${nowState.title} · waiting for ${t.guests.size}`);
}
function dbotHoldEnd(resume = true, why = '') {
  const h = dbotHold;
  if (!h) return;
  dbotLog(`hold: over (${why || (resume ? 'everyone ready' : 'replaced')}, ${h.need.size} not ready)`);
  dbotHold = null;
  clearTimeout(h.timer);
  if (resume && h.paused) dbotAsk('hold', { on: false }, 2000);
}
// Where it is exactly: asked of the player right before sending (its last report can be seconds old),
// with how long a post takes to reach Discord (half the last one's round trip) so listeners can add it.
let dbotTogUp = 150;
async function dbotTogSync() {
  clearTimeout(dbotTogBeat);
  const t = dbotTog;
  if (!t || t.role !== 'host' || !t.guests.size) return;
  dbotTogBeat = setTimeout(dbotTogSync, 15000); // (and every 15 s: they keep in step and know you're there)
  if (t.voteFor !== (nowState && nowState.id)) { t.votes = new Set(); t.voteFor = nowState && nowState.id; }
  const p = await dbotAsk('pos', null, 1500);
  const st = dbotLib.syncState(p ? { ...nowState, position: p.t, playing: p.playing } : dbotNowPos());
  if (p) { st.rate = Math.round((p.rate || 1) * 1000) / 1000; if (p.slider) st.slider = p.slider; }
  if (dbotHold) st.playing = false; // (waiting for the listeners: they load it paused too)
  st.up = Math.round(dbotTogUp);
  const t0 = Date.now();
  dbotTogSend('sync', st, [...t.guests.keys()]).then((m) => {
    if (!m) return;
    dbotTogUp = Math.max(30, Math.min(1500, (Date.now() - t0) / 2));
    const old = dbotTogLast;
    dbotTogLast = m.id;
    if (old) dbot.rest.req('DELETE', `/channels/${t.channel}/messages/${old}`).catch(() => {});
  });
}
function dbotTogEnd(why = '') {
  const t = dbotTog;
  if (!t) return Promise.resolve();
  dbotTog = null;
  clearTimeout(dbotTogBeat);
  dbotTogLast = '';
  dbotTogSkew = Infinity;
  dbotHoldEnd(true);
  dbotAsk('sync-stop', null, 1000);
  dbotCards(500);
  setImmediate(() => dbotCrewTell());
  if (t.role === 'host') return t.guests.size ? dbotTogSend('bye', { why }, [...t.guests.keys()], t.channel) : Promise.resolve();
  return dbotTogSend('leave', {}, [t.host], t.channel);
}
function dbotTogToast(text) { if (win && !win.isDestroyed()) win.webContents.executeJavaScript(`window.Player && window.Player.toast(${JSON.stringify(text)})`).catch(() => {}); }
function dbotTogAccept(r) {
  if (!dbotTog) dbotTog = { role: 'host', guild: r.guild, channel: r.channel, guests: new Map(), sheets: new Map(), votes: new Set(), voteFor: '', mySheet: '', crewMsg: '' };
  const t = dbotTog;
  t.guests.set(r.id, r.name);
  if (r.sheet) t.sheets.set(r.id, r.sheet);
  dbotTogSend('welcome', { host: dbotMyName(), state: dbotLib.syncState(dbotNowPos()) }, [r.id], t.channel, dbotSheet()).then((m) => { const u = attUrl(m, 'sheet.png'); if (u) t.mySheet = u; dbotCrewSend(); });
  dbotTogToast(`🎧 ${r.name} is listening along`);
  dbotCards(500);
  dbotTogSync();
  setTimeout(() => dbotTogQueue(true), 1500);
}
// The host's queue to its listeners (queue.json: the next 50), whenever it changes (looked at every 4 s).
let dbotTogQKey = '', dbotTogQTimer = 0;
async function dbotTogQueue(force = false) {
  clearTimeout(dbotTogQTimer);
  const t = dbotTog;
  if (!t || t.role !== 'host' || !t.guests.size) { dbotTogQKey = ''; return; }
  dbotTogQTimer = setTimeout(dbotTogQueue, 4000);
  const up = await dbotAsk('upnext', { n: 50 }, 2000);
  if (!up) return;
  const list = up.list.slice(0, 50);
  const key = JSON.stringify(list);
  if (key === dbotTogQKey && !force) return;
  dbotTogQKey = key;
  const m = await dbotTogSend('queue', { n: up.more }, [...t.guests.keys()], t.channel, [{ name: 'queue.json', data: Buffer.from(key), type: 'application/json' }]);
  if (m) { const old = t.queueMsg; t.queueMsg = m.id; if (old) dbot.rest.req('DELETE', `/channels/${t.channel}/messages/${old}`).catch(() => {}); }
}
ipcMain.on('dbot-seeked', () => { if (dbotTog && dbotTog.role === 'host') dbotTogSync(); });
// Asking to listen along (/join, or Join on a friend's profile): '' when asked, else why not.
async function dbotTogJoin(id, name, ch) {
  if (!dbot) return 'Your Nabbit isn\'t online.';
  if (id === dbot.id) return 'That\'s your own Nabbit.';
  if (dbotTog && dbotTog.role === 'host' && dbotTog.guests.size) return 'Others are listening along with you: leave first to end that.';
  if ((readSettings().dbotBlocked || []).includes(id)) return 'You blocked that Nabbit (Settings → Discord bot to unblock).';
  if (dbotTog) await dbotTogEnd();
  dbotTog = { role: 'guest', guild: ch.guildId, channel: ch.channelId, host: id, hostName: name, pending: true, last: Date.now() };
  const m = await dbotTogSend('join', { owner: (acctRead() && acctRead().user) || '' }, [id], ch.channelId, dbotSheet());
  if (!m) { dbotTog = null; return 'Couldn\'t post in #nabbit-sync: does your Nabbit have the Nabbits role?'; }
  return '';
}
// Off they go (kicked, or blocked too: then they can't ask again).
function dbotTogKick(id, block) {
  const t = dbotTog;
  if (block) writeSettings({ dbotBlocked: [...new Set([...(readSettings().dbotBlocked || []), id])].slice(-200), dbotTrusted: (readSettings().dbotTrusted || []).filter((x) => x !== id) });
  if (!t || t.role !== 'host' || !t.guests.has(id)) return;
  const name = t.guests.get(id);
  t.guests.delete(id); t.sheets.delete(id);
  dbotTogSend('bye', { why: block ? 'blocked' : 'kicked' }, [id], t.channel);
  dbotTogToast(`${name} ${block ? 'is blocked' : 'was kicked'}`);
  if (!t.guests.size) { dbotTog = null; clearTimeout(dbotTogBeat); dbotTogLast = ''; }
  dbotCards(500);
  dbotCrewSend();
}
ipcMain.on('dbot-crew-act', (_e, id, act) => {
  const t = dbotTog;
  if (!t || typeof id !== 'string') return;
  if (t.role === 'host' && (act === 'kick' || act === 'block')) { dbotTogKick(id, act === 'block'); return; }
  if (t.role === 'guest' && (act === 'leave' || act === 'block')) {
    if (act === 'block' && id === t.host) writeSettings({ dbotBlocked: [...new Set([...(readSettings().dbotBlocked || []), id])].slice(-200) });
    dbotTogEnd('left').then(() => dbotCrewTell());
    dbotTogToast(act === 'block' ? `Left and blocked ${t.hostName}` : `Stopped listening along with ${t.hostName}`);
  }
});
// As a listener: follow the host's song (one at a time; the newest wins).
// How long ago (s) a host's message was sent, by Discord's own clock (its id carries when Discord made it):
// how much later it came than the quickest one so far (this PC's clock against Discord's, plus the
// least delay), plus the host's upload time. Neither PC's clock needs to be right.
let dbotTogSkew = Infinity;
function dbotTogAge(d, data) {
  const now = Date.now();
  let made = 0;
  try { made = Number((BigInt(d.id) >> 22n) + 1420070400000n); } catch { /* no id */ }
  let late = 0.05;
  if (made) { const off = now - made; if (off < dbotTogSkew) dbotTogSkew = off; late = Math.max(0, off - dbotTogSkew) / 1000 + 0.04; }
  return { age: late + Math.max(0, Math.min(1.5, (Number(data.up) || 150) / 1000)), recvAt: now };
}
async function dbotTogFollow(state) {
  if (dbotTogBusy) { dbotTogNext = state; return; }
  dbotTogBusy = true;
  try {
    if (state && state.title) {
      const r = await dbotAsk('sync-to', state, 20000);
      // A new song loaded (or not found): the host, waiting for its listeners, hears so.
      const t = dbotTog;
      if (r && r.changed && t && t.role === 'guest') dbotTogSend('ready', { t: String(state.title).slice(0, 200) }, [t.host]);
    }
    else if (nowState && nowState.playing) dbotRemote('playpause'); // (the host stopped)
  } finally {
    dbotTogBusy = false;
    if (dbotTogNext) { const n = dbotTogNext; dbotTogNext = null; dbotTogFollow(n); }
  }
}
// A message in #nabbit-sync (from another Nabbit, mentioning this one).
function dbotTogMessage(d) {
  const b = dbot;
  if (!b || !d || !d.author || !d.author.bot || d.author.id === b.id) return;
  if (!(d.mentions || []).some((u) => u.id === b.id)) return;
  if (!b.channelsNamed('nabbit-sync').some((c) => c.channelId === d.channel_id)) return;
  const m = dbotLib.parseSync(d.content);
  if (!m) return;
  const from = d.author.id, name = String(d.author.global_name || d.author.username || 'A Nabbit').slice(0, 80), t = dbotTog;
  if (dbotFriendMsg(m, d, from, name)) return; // (friends: requests, profiles, their playlists)
  // As the host (or not in one yet).
  if (m.verb === 'join') {
    if (t && t.role === 'guest') { dbotTogSend('no', { why: 'busy' }, [from], d.channel_id); return; }
    if (t && t.guests.has(from)) { dbotTogAccept({ id: from, name, guild: d.guild_id, channel: d.channel_id, sheet: attUrl(d, 'sheet.png') }); return; }
    if (t && t.guests.size >= 10) { dbotTogSend('no', { why: 'full' }, [from], d.channel_id); return; }
    const s = readSettings(), mode = s.dbotJoin || 'ask';
    if (mode === 'off') { dbotTogSend('no', { why: 'off' }, [from], d.channel_id); return; }
    if ((s.dbotBlocked || []).includes(from)) { dbotTogSend('no', { why: 'off' }, [from], d.channel_id); return; }
    const r = { id: from, name, guild: d.guild_id, channel: d.channel_id, sheet: attUrl(d, 'sheet.png') };
    if (mode === 'anyone' || (s.dbotTrusted || []).includes(from)) { dbotTogAccept(r); return; }
    const rid = `j${++dbotReqN}`;
    dbotJoinReqs.set(rid, { ...r, at: Date.now() });
    if (win && !win.isDestroyed()) { win.webContents.send('dbot-request', { rid, kind: 'join', user: name }); if (!win.isFocused()) win.flashFrame(true); }
    return;
  }
  if (t && t.role === 'host' && t.guests.has(from)) {
    if (m.verb === 'leave') { t.guests.delete(from); t.sheets.delete(from); dbotTogToast(`${name} stopped listening along`); if (!t.guests.size) { dbotTog = null; clearTimeout(dbotTogBeat); dbotTogLast = ''; } dbotCards(500); dbotCrewSend(); }
    else if (m.verb === 'add' && readSettings().dbotRequests !== 'off') {
      const q = String(m.data.q || '').slice(0, 150);
      if (q) dbotAsk('find-play', { q, how: 'end' }).then((got) => { if (got) dbotTogToast(`${String(m.data.who || name).slice(0, 60)} added ${got.title} to the queue`); });
    } else if (m.verb === 'ready') {
      const hd = dbotHold;
      dbotLog(`hold: ready from ${name} (${String(m.data.t || '').slice(0, 60)})${hd ? '' : ' (not waiting)'}`);
      if (hd && String(m.data.t || '') === String(hd.title).slice(0, 200)) { hd.need.delete(from); if (!hd.need.size) dbotHoldEnd(true); }
    } else if (m.verb === 'vote') {
      if (t.voteFor !== (nowState && nowState.id)) { t.votes = new Set(); t.voteFor = nowState && nowState.id; }
      t.votes.add(from);
      if (t.votes.size >= Math.ceil(t.guests.size / 2)) { t.votes = new Set(); dbotRemote('next'); dbotTogToast('⏭️ Skipped by vote'); }
    }
    return;
  }
  // As a listener: only from the host.
  if (t && t.role === 'guest' && from === t.host) {
    t.last = Date.now();
    if (m.verb === 'welcome') {
      if (m.data.state) Object.assign(m.data.state, dbotTogAge(d, m.data.state));
      t.pending = false; t.hostName = String(m.data.host || t.hostName).slice(0, 80);
      t.crew = [{ id: from, name: t.hostName, sheet: attUrl(d, 'sheet.png'), role: 'host' }];
      dbotTogToast(`🎧 Listening along with ${t.hostName}`); dbotCards(500); dbotCrewTell(); dbotTogFollow(m.data.state);
    } else if (m.verb === 'sync' && !t.pending) { dbotTogFollow({ ...m.data, ...dbotTogAge(d, m.data) });
    } else if (m.verb === 'queue' && !t.pending) {
      // The host's queue, to show here (and the next songs found ahead).
      const u = attUrl(d, 'queue.json');
      if (u) net.fetch(u).then((r) => (r.ok ? r.json() : null)).then((list) => {
        if (!Array.isArray(list) || dbotTog !== t) return;
        const clean = list.slice(0, 50).filter((x) => x && typeof x.title === 'string').map((x) => ({ title: String(x.title).slice(0, 200), artist: String(x.artist || '').slice(0, 150), album: String(x.album || '').slice(0, 150), duration: Math.max(0, Number(x.duration) || 0) }));
        dbotAsk('host-queue', { list: clean }, 1000);
      }).catch(() => {});
    } else if (m.verb === 'crew' && !t.pending) {
      // Who's there (the host and the others, not you), with their pictures.
      const u = attUrl(d, 'crew.json');
      if (u) net.fetch(u).then((r) => (r.ok ? r.json() : null)).then((doc) => {
        if (!doc || dbotTog !== t) return;
        const one = (x, role) => (x && typeof x.id === 'string' ? { id: x.id, name: String(x.name || 'A Nabbit').slice(0, 80), sheet: /^https:\/\/(cdn|media)\.discordapp\.(com|net)\//.test(x.sheet || '') ? x.sheet : '', role } : null);
        t.crew = [one(doc.host, 'host'), ...(Array.isArray(doc.guests) ? doc.guests.slice(0, 10).map((x) => one(x, 'guest')) : [])].filter((x) => x && x.id !== dbot.id);
        dbotCrewTell();
      }).catch(() => {});
    }
    else if (m.verb === 'no') { dbotTog = null; dbotCrewTell(); dbotTogToast(`${t.hostName} ${{ busy: 'is listening along with someone else', full: 'is full', off: 'isn\'t taking listeners' }[m.data.why] || 'said no'}`); }
    else if (m.verb === 'bye') { dbotTog = null; dbotCrewTell(); dbotTogToast(m.data.why === 'kicked' || m.data.why === 'blocked' ? `${t.hostName} took you off listening along` : `${t.hostName} ended listening together`); dbotCards(500); }
  }
}
// A listener whose host has gone quiet (4 minutes): on its own again.
setInterval(() => { const t = dbotTog; if (t && t.role === 'guest' && Date.now() - t.last > (t.pending ? 3 : 4) * 60000) { dbotTog = null; dbotCrewTell(); dbotTogToast(t.pending ? `${t.hostName} didn't answer` : `${t.hostName} went quiet: listening together ended`); dbotCards(500); } }, 30000).unref();
const dbotHandlers = {
  // /add-my-nabbit (in #add-my-nabbit): a request card for the mods, with a Let it in button that opens
  // Discord's Authorize page for this server, already picked, with no server-wide permissions.
  async 'add-my-nabbit'(ctx) {
    if (!ctx.isOwner) { await ctx.reply('Only this Nabbit\'s owner can ask for it to be let in.', { ephemeral: true }); return; }
    if (!ctx.guildId) { await ctx.reply('Use it in the server you want your Nabbit in (in #add-my-nabbit).', { ephemeral: true }); return; }
    if (dbot && dbot.inGuild(ctx.guildId)) { await ctx.reply('Your Nabbit is in this server already.', { ephemeral: true }); return; }
    const me = dbotStatus.bot || {};
    await ctx.reply({
      embeds: [{
        title: `${me.name || 'A Nabbit'} wants in`, color: 0xd93636,
        description: `<@${ctx.user.id}>'s Nabbit would like to join.\n\n**Mods:** click **Let it in** and then Authorize. It gets no server-wide permissions: what it can do comes from the Nabbits role (\`/setup\`).`,
        thumbnail: me.avatar ? { url: me.avatar } : undefined,
        footer: { text: `Bot id ${dbot ? dbot.id : '?'}` },
      }],
      components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Let it in', url: dbotLib.inviteUrl(dbot.appId, { guildId: ctx.guildId }) }] }],
      allowed_mentions: { parse: [] },
    });
  },
  // /setup (admins, the server's own Nabbit): the channels and the Nabbits role.
  async setup(ctx) {
    if (!ctx.guildId) { await ctx.reply('Run it in the server to set up.', { ephemeral: true }); return; }
    if (!dbot || !dbot.inGuild(ctx.guildId)) { await ctx.reply('Add your own Nabbit to this server first (Settings → Discord bot → Add to server), then run /setup again.', { ephemeral: true }); return; }
    await ctx.defer({ ephemeral: true });
    try {
      const cfg = await dbotLib.setupServer(dbot.rest, ctx.guildId, dbot.id);
      writeSettings({ dbotServers: { ...(readSettings().dbotServers || {}), [ctx.guildId]: cfg } });
      await ctx.edit(`Set up: <#${cfg.channels['add-my-nabbit']}> for join requests, <#${cfg.channels['now-playing']}> for everyone's cards, and a hidden #nabbit-sync. Each Nabbit you let in gets the **Nabbits** role (from your Nabbit, while it's online).\n\nTip: the role can only post in those channels; check that @everyone can't post elsewhere if you'd rather Nabbits stay there.`);
    } catch (e) {
      await ctx.edit(e.status === 403 ? 'Discord said no: give your Nabbit the **Manage Channels** and **Manage Roles** permissions (and put its role above the Nabbits role), then run /setup again.' : `Couldn't set up: ${e.message}`);
    }
  },
  // /np: the now-playing card, wherever you are (its cover as on your cards).
  async np(ctx) {
    if (!ctx.isOwner) { await ctx.reply('That\'s for this Nabbit\'s owner. (Its card is in #now-playing.)', { ephemeral: true }); return; }
    if (dbotHidden()) { await ctx.reply('🔒 You\'re not sharing what you play (Settings → Discord: Off).', { ephemeral: true }); return; }
    const { state, now } = dbotCardState(), a = acctRead();
    let thumb = null;
    if (now) {
      const c = await dbotCover(nowState).catch(() => null);
      if (c && c.url) thumb = c.url;
      else if (c && c.hash) { const k = Object.values(readSettings().dbotCards || {}).find((x) => x.cover === c.hash && x.thumb); if (k) thumb = k.thumb; }
    }
    await ctx.reply({ embeds: [dbotLib.cardEmbed({ owner: a && a.user, avatarUrl: dbot && dbot.avatarUrl, now, state, since: state === 'playing' ? dbotSongAt : 0, thumb })], allowed_mentions: { parse: [] } });
  },
  // /play [song]: that song now (your files first, then YouTube Music), or carry on.
  async play(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    if (await dbotAlongHeld(ctx)) return;
    const q = String(ctx.options.song || '').trim();
    if (!q) {
      if (nowState && nowState.has && !nowState.playing) dbotRemote('playpause');
      await ctx.reply(nowState && nowState.has ? `▶️ ${songLine(nowState)}` : 'Nothing to carry on with: try `/play` with a song.', { ephemeral: !ctx.guildId });
      return;
    }
    await ctx.defer();
    const got = await dbotAsk('find-play', { q, how: 'play' });
    await ctx.edit(got ? `▶️ Playing ${songLine(got)}${got.local ? '' : ' *(YouTube Music)*'}` : `🤷 Couldn't find “${q.slice(0, 100)}”.`);
  },
  async pause(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    if (await dbotAlongHeld(ctx)) return;
    if (nowState && nowState.playing) dbotRemote('playpause');
    await ctx.reply(nowState && nowState.has ? '⏸️ Paused.' : 'Nothing\'s playing.', { ephemeral: true });
  },
  async skip(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    if (await dbotAlongHeld(ctx)) return;
    if (!nowState || !nowState.has) { await ctx.reply('Nothing\'s playing.', { ephemeral: true }); return; }
    const was = nowState.id;
    dbotRemote('next');
    // (a moment for the next song to start, to say what it is)
    for (let k = 0; k < 20 && nowState && nowState.id === was; k++) await new Promise((r) => setTimeout(r, 150));
    await ctx.reply(nowState && nowState.id !== was ? `⏭️ Now: ${songLine(nowState)}` : '⏭️ Skipped.', { ephemeral: true });
  },
  // /queue [add]: what's up next, or a song added to the end.
  async queue(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const add = String(ctx.options.add || '').trim();
    if (add) {
      if (await dbotAlongHeld(ctx)) return;
      await ctx.defer();
      const got = await dbotAsk('find-play', { q: add, how: 'end' });
      await ctx.edit(got ? `➕ Added to the queue: ${songLine(got)}` : `🤷 Couldn't find “${add.slice(0, 100)}”.`);
      return;
    }
    const up = (await dbotAsk('upnext', { n: 10 })) || { list: [], more: 0 };
    const lines = up.list.map((x, i) => `${i + 1}. ${songLine(x)}`);
    if (up.more > up.list.length) lines.push(`*…and ${(up.more - up.list.length).toLocaleString('en-US')} more*`);
    await ctx.reply({ embeds: [{ author: { name: dbotLib.botName(acctRead() && acctRead().user), ...(dbot.avatarUrl ? { icon_url: dbot.avatarUrl } : {}) },
      description: `${nowState && nowState.has ? `${nowState.playing ? '▶️' : '⏸️'} ${songLine(nowState)}\n\n` : ''}**Up next**\n${lines.join('\n') || '*Nothing queued.*'}`.slice(0, 4000), color: 0xd93636 }], allowed_mentions: { parse: [] } });
  },
  // The card's ⏯ ⏭ ❤ (its owner only).
  async ctl(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    if (await dbotAlongHeld(ctx)) return;
    const k = String(ctx.customId).split(':')[1];
    if (k === 'pp') dbotRemote('playpause');
    else if (k === 'next') dbotRemote('next');
    else if (k === 'like') { const was = nowState && nowState.liked; dbotRemote('like'); await ctx.reply(was ? `💔 Unloved ${songLine(nowState)}` : `❤️ Loved ${songLine(nowState)}`, { ephemeral: true }); return; }
    await ctx.ack();
  },
  // 🙋 Request a song: the form (anyone; one request a minute each, five waiting at most).
  async req(ctx) {
    const mode = readSettings().dbotRequests || 'ask';
    if (mode === 'off') { await ctx.reply('Requests are off for this Nabbit.', { ephemeral: true }); return; }
    if (dbotReqs.size >= 5) { await ctx.reply(`${dbotOwnerName()} has a few requests waiting already: try again in a bit.`, { ephemeral: true }); return; }
    const last = dbotReqLast.get(ctx.user.id) || 0;
    if (Date.now() - last < 60000) { await ctx.reply('One request a minute, please.', { ephemeral: true }); return; }
    await ctx.modal(dbotLib.requestForm());
  },
  async reqform(ctx) {
    const q = String(ctx.fields.q || '').replace(/\s+/g, ' ').trim().slice(0, 150);
    if (!q) { await ctx.reply('Type a song to ask for.', { ephemeral: true }); return; }
    const mode = readSettings().dbotRequests || 'ask';
    if (mode === 'off') { await ctx.reply('Requests are off for this Nabbit.', { ephemeral: true }); return; }
    dbotReqLast.set(ctx.user.id, Date.now());
    const who = (ctx.it.member && ctx.it.member.nick) || ctx.user.global_name || ctx.user.username || 'Someone';
    const r = { user: who, q, hook: ctx.hook, at: Date.now() };
    if (mode === 'auto' || ctx.isOwner) { await ctx.reply('🔎 Looking for it…', { ephemeral: true }); await dbotReqDo(r, 'end'); return; }
    await ctx.reply(`🙋 Asked ${dbotOwnerName()} for “${q}”. You'll see here if it's played.`, { ephemeral: true });
    const rid = ++dbotReqN;
    dbotReqs.set(rid, r);
    const found = await dbotAsk('find', { q });
    if (win && !win.isDestroyed()) { win.webContents.send('dbot-request', { rid, user: who, q, found }); if (!win.isFocused()) win.flashFrame(true); }
  },
  // /song: the song playing in detail, and your history with it.
  async song(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const t = await dbotAsk('song');
    if (!t) { await ctx.reply('Nothing\'s playing.', { ephemeral: true }); return; }
    // Plays, time and first play, from the history (all years).
    const k = (x) => `${String(x.title || '').toLowerCase()}|${dbotLib.firstArtist(x.artist).toLowerCase()}`, me = k(t);
    let plays = 0, secs = 0, first = 0;
    for (const y of histYears()) for (const e of histRead(y)) if (k(e) === me) { plays++; secs += e.s || 0; if (!first || e.t < first) first = e.t; }
    const f = [];
    const mmss = (x) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, '0')}`;
    if (t.album) f.push({ name: 'Album', value: `${t.album.slice(0, 200)}${t.year ? ` (${t.year})` : ''}`, inline: true });
    if (t.genre) f.push({ name: 'Genre', value: t.genre.slice(0, 100), inline: true });
    if (t.duration) f.push({ name: 'Length', value: mmss(t.duration), inline: true });
    if (t.local) f.push({ name: 'File', value: [t.codec, t.bits ? `${t.bits}-bit` : '', t.rate ? `${(t.rate / 1000).toFixed(1).replace(/\.0$/, '')} kHz` : '', t.kbps ? `${t.kbps} kbps` : '', t.channels === 1 ? 'mono' : '', t.size ? `${(t.size / 1e6).toFixed(1)} MB` : ''].filter(Boolean).join(' · ') || 'Your file', inline: false });
    else f.push({ name: 'Source', value: 'Streaming', inline: true });
    f.push({ name: 'You', value: plays ? `${plays.toLocaleString('en-US')} play${plays === 1 ? '' : 's'} · ${Math.round(secs / 60).toLocaleString('en-US')} min · first <t:${Math.floor(first / 1000)}:D>${t.loved ? ' · ❤️' : ''}` : `First time${t.loved ? ' · ❤️' : ''}`, inline: false });
    await ctx.reply({ embeds: [{ title: t.title.slice(0, 250), description: t.artist ? `by **${t.artist.slice(0, 200)}**` : undefined, fields: f, color: 0xd93636,
      ...(nowState && /^https:/.test(nowState.cover || '') ? { thumbnail: { url: nowState.cover } } : {}) }], allowed_mentions: { parse: [] } });
  },
  // /lyrics: the song's lyrics (only to you), the line it's on in bold.
  async lyrics(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    await ctx.defer({ ephemeral: true });
    const [t, l] = [await dbotAsk('song'), await dbotAsk('lyrics')];
    if (!t) { await ctx.edit('Nothing\'s playing.'); return; }
    if (!l || (!l.instrumental && !l.lines.some((x) => x.trim()))) { await ctx.edit(`No lyrics found for ${songLine(t)}.`); return; }
    if (l.instrumental) { await ctx.edit(`${songLine(t)} is instrumental.`); return; }
    // Around the line it's on when the whole thing is too long (Discord: 4,000 characters).
    const md = (x) => x.replace(/([\\*_`~|])/g, '\\$1');
    const lines = l.lines.map((x, i) => (i === l.at && x.trim() ? `**▸ ${md(x)}**` : md(x)));
    let text = lines.join('\n');
    if (text.length > 3900) {
      const from = Math.max(0, l.at - 8), out = [];
      let n = from ? 2 : 0;
      for (const x of lines.slice(from)) { if (n + x.length + 1 > 3880) break; out.push(x); n += x.length + 1; }
      text = `${from ? '…\n' : ''}${out.join('\n')}${from + out.length < lines.length ? '\n…' : ''}`;
    }
    await ctx.edit({ embeds: [{ title: t.title.slice(0, 250), description: text, color: 0xd93636, footer: { text: [t.artist, { tags: 'From the file\'s tags', lrc: 'From a .lrc file', lrclib: 'From LRCLIB' }[l.source]].filter(Boolean).join(' · ').slice(0, 200) } }] });
  },
  // /whatsthis: Song ID listens to what's playing on this PC (a video, a radio stream, a mix).
  async whatsthis(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    await ctx.defer();
    const r = await dbotAsk('songid', null, 45000);
    if (!r) { await ctx.edit('🤷 Song ID didn\'t answer.'); return; }
    if (r.error) { await ctx.edit(`🤷 ${r.error}`); return; }
    const x = r.song;
    await ctx.edit(`🔍 That's ${songLine(x)}${x.album ? ` · *${x.album.slice(0, 100)}*` : ''}${x.year ? ` (${x.year})` : ''}`);
  },
  // /similar: songs like this one (YouTube Music's "You might also like"), the ones you have marked,
  // and a menu to queue one.
  async similar(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const t = await dbotAsk('song');
    if (!t) { await ctx.reply('Nothing\'s playing.', { ephemeral: true }); return; }
    await ctx.defer();
    let rel = null;
    try { rel = await ytmRelated({ title: t.title, artist: t.artist, url: t.url, duration: t.duration }); } catch (e) { await ctx.edit(`🤷 YouTube Music didn't answer (${e.message}).`); return; }
    const sec = ((rel && rel.sections) || []).find((x) => x.kind === 'songs');
    const items = sec ? sec.items.filter((x) => x && x.title).slice(0, 10) : [];
    if (!items.length) { await ctx.edit(`🤷 Nothing similar found for ${songLine(t)}.`); return; }
    const have = ((await dbotAsk('have', { list: items })) || {}).have || [];
    const lines = items.map((x, i) => `${i + 1}. ${songLine(x)}${have[i] ? ' 📁' : ''}`);
    await ctx.edit({
      embeds: [{ title: `Like ${t.title.slice(0, 200)}`, description: `${lines.join('\n')}${have.some(Boolean) ? '\n\n📁 in your files' : ''}`.slice(0, 4000), color: 0xd93636 }],
      components: [{ type: 1, components: [{ type: 3, custom_id: 'simq', placeholder: 'Add one to the queue…', options: items.map((x, i) => ({ label: String(x.title).slice(0, 100), description: String(x.artist || '').slice(0, 100) || undefined, value: `${i}|${[x.artist, x.title].filter(Boolean).join(' ')}`.slice(0, 100) })) }] }],
      allowed_mentions: { parse: [] },
    });
  },
  async simq(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const v = String(((ctx.it.data && ctx.it.data.values) || [])[0] || '').replace(/^\d+\|/, '');
    if (!v) { await ctx.ack(); return; }
    await ctx.reply('🔎 Looking for it…', { ephemeral: true });
    const got = await dbotAsk('find-play', { q: v, how: 'end' });
    await ctx.edit(got ? `➕ Added to the queue: ${songLine(got)}` : `🤷 Couldn't find it.`);
  },
  // /album: the album playing (your files), its tracklist, the song on now marked.
  async album(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const al = await dbotAsk('album');
    if (!al) { await ctx.reply('Nothing with an album is playing.', { ephemeral: true }); return; }
    const mmss = (x) => `${Math.floor(x / 60)}:${String(Math.round(x % 60)).padStart(2, '0')}`;
    const discs = new Set(al.tracks.map((t) => t.disc)).size > 1;
    const md = (x) => String(x).replace(/([\\*_`~|])/g, '\\$1');
    const lines = al.tracks.map((t, i) => `${t.now ? '▶️' : `\`${String(t.n || i + 1).padStart(2, ' ')}\``} ${t.now ? `**${md(t.title)}**` : md(t.title)}${t.artist && t.artist !== al.artist ? ` — ${md(t.artist)}` : ''} · ${mmss(t.duration)}`);
    if (discs) { let d = 0; al.tracks.forEach((t, i) => { if (t.disc !== d) { d = t.disc; lines[i] = `**Disc ${d}**\n${lines[i]}`; } }); }
    let desc = al.local ? lines.join('\n') : '*Streaming: the tracklist shows for albums in your files.*';
    if (desc.length > 3900) desc = `${desc.slice(0, 3890)}\n…`;
    await ctx.reply({ embeds: [{ title: `💿 ${al.album.slice(0, 240)}`, description: desc, color: 0xd93636,
      author: { name: `${al.artist}${al.year ? ` · ${al.year}` : ''}`.slice(0, 250) },
      ...(al.tracks.length ? { footer: { text: `${al.tracks.length} songs · ${playerCore.fmtLong(al.secs)}` } } : {}),
      ...(nowState && /^https:/.test(nowState.cover || '') ? { thumbnail: { url: nowState.cover } } : {}) }], allowed_mentions: { parse: [] } });
  },
  // /playlist name [collab]: one of your playlists, with Play / Shuffle (yours) and, when it's
  // collaborative, ➕ Add a song (anyone). Its name suggested as you type.
  async 'auto:playlist'(ctx) {
    if (!ctx.isOwner) return [];
    const r = await dbotAsk('pl-names', { q: ctx.typing }, 2500);
    return ((r && r.list) || []).map((p) => ({ name: `${p.name} (${p.count})`, value: p.id }));
  },
  async playlist(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const pl = await dbotAsk('pl-info', { id: String(ctx.options.name || '') });
    if (!pl) { await ctx.reply('No playlist by that name.', { ephemeral: true }); return; }
    if (typeof ctx.options.collab === 'boolean') {
      const set = new Set(readSettings().dbotCollab || []);
      if (ctx.options.collab) set.add(pl.id); else set.delete(pl.id);
      writeSettings({ dbotCollab: [...set].slice(-50) });
    }
    const collab = (readSettings().dbotCollab || []).includes(pl.id);
    const md = (x) => String(x).replace(/([\\*_`~|])/g, '\\$1');
    const lines = pl.items.map((x, i) => `${i + 1}. ${md(x.title).slice(0, 90)}${x.artist ? ` — ${md(x.artist).slice(0, 60)}` : ''}`);
    if (pl.count > pl.items.length) lines.push(`*…and ${(pl.count - pl.items.length).toLocaleString('en-US')} more*`);
    const b = (id, emoji, label, style = 2) => ({ type: 2, style, custom_id: id, emoji: { name: emoji }, label });
    await ctx.reply({
      embeds: [{ title: `🎶 ${pl.name.slice(0, 240)}`, description: (lines.join('\n') || '*Empty for now.*').slice(0, 4000), color: 0xd93636,
        author: { name: dbotLib.botName(acctRead() && acctRead().user), ...(dbot.avatarUrl ? { icon_url: dbot.avatarUrl } : {}) },
        footer: { text: `${pl.count.toLocaleString('en-US')} song${pl.count === 1 ? '' : 's'}${pl.secs ? ` · ${playerCore.fmtLong(pl.secs)}` : ''}${collab ? ' · Anyone can add songs' : ''}` } }],
      components: [{ type: 1, components: [b(`plplay:${pl.id}`, '▶️', 'Play'), b(`plshuf:${pl.id}`, '🔀', 'Shuffle'), ...(collab ? [b(`pladd:${pl.id}`, '➕', 'Add a song', 1)] : [])] }],
      allowed_mentions: { parse: [] },
    });
  },
  async plplay(ctx) { await dbotPlPlay(ctx, false); },
  async plshuf(ctx) { await dbotPlPlay(ctx, true); },
  async pladd(ctx) {
    const id = String(ctx.customId).split(':')[1];
    if (!(readSettings().dbotCollab || []).includes(id)) { await ctx.reply('This playlist isn\'t open for adding any more.', { ephemeral: true }); return; }
    if (!ctx.isOwner && Date.now() - (dbotReqLast.get(ctx.user.id) || 0) < 60000) { await ctx.reply('One song a minute, please.', { ephemeral: true }); return; }
    await ctx.modal({ ...dbotLib.requestForm(), custom_id: `pladdform:${id}`, title: 'Add a song to the playlist' });
  },
  async pladdform(ctx) {
    const id = String(ctx.customId).split(':')[1];
    if (!(readSettings().dbotCollab || []).includes(id)) { await ctx.reply('This playlist isn\'t open for adding any more.', { ephemeral: true }); return; }
    const q = String(ctx.fields.q || '').replace(/\s+/g, ' ').trim().slice(0, 150);
    if (!q) { await ctx.reply('Type a song to add.', { ephemeral: true }); return; }
    dbotReqLast.set(ctx.user.id, Date.now());
    await ctx.reply('🔎 Looking for it…', { ephemeral: true });
    const who = (ctx.it.member && ctx.it.member.nick) || ctx.user.global_name || ctx.user.username || 'Someone';
    const got = await dbotAsk('pl-add', { id, q, who });
    await ctx.edit(got ? `➕ Added ${songLine(got)} to the playlist.` : `🤷 Couldn't find “${q.slice(0, 100)}”.`);
  },
  // /join host:@their Nabbit: ask to listen along.
  async join(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const id = String(ctx.options.host || ''), u = ctx.it.data && ctx.it.data.resolved && ctx.it.data.resolved.users && ctx.it.data.resolved.users[id];
    if (!u || !u.bot) { await ctx.reply('Pick their **Nabbit** (the bot), not them.', { ephemeral: true }); return; }
    if (id === dbot.id) { await ctx.reply('That\'s your own Nabbit.', { ephemeral: true }); return; }
    const ch = dbot.channelsNamed('nabbit-sync').find((c) => c.guildId === ctx.guildId);
    if (!ch) { await ctx.reply('This server has no #nabbit-sync (an admin runs /setup), or your Nabbit can\'t see it yet.', { ephemeral: true }); return; }
    const name = String(u.global_name || u.username || 'their Nabbit').slice(0, 80);
    const err = await dbotTogJoin(id, name, ch);
    if (err) { await ctx.reply(err, { ephemeral: true }); return; }
    await ctx.reply(`🎧 Asked **${name}** to listen along. Your Nabbit follows its songs once it says yes (\`/leave\` to stop).`, { ephemeral: true });
  },
  async leave(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const t = dbotTog;
    if (!t) { await ctx.reply('You\'re not listening together.', { ephemeral: true }); return; }
    await dbotTogEnd('left');
    await ctx.reply(t.role === 'host' ? '👋 Ended it for everyone.' : `👋 Stopped listening along with ${t.hostName}.`, { ephemeral: true });
  },
  // /together [add]: who's listening along; or (as a listener) a song for the host's queue.
  async together(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const t = dbotTog, add = String(ctx.options.add || '').trim();
    if (add) {
      if (!t || t.role !== 'guest' || t.pending) { await ctx.reply(t && t.role === 'host' ? 'You\'re the host: use `/queue add:`.' : 'Join someone first (`/join host:`).', { ephemeral: true }); return; }
      await dbotTogSend('add', { q: add.slice(0, 150), who: (acctRead() && acctRead().user) || '' }, [t.host]);
      await ctx.reply(`➕ Asked ${t.hostName} to queue “${add.slice(0, 100)}”.`, { ephemeral: true });
      return;
    }
    if (!t) { await ctx.reply('Not listening together. `/join host:@their Nabbit` to listen along with a friend.', { ephemeral: true }); return; }
    if (t.role === 'host') { await ctx.reply(t.guests.size ? `👥 Listening along with you: ${[...t.guests.values()].map((x) => `**${x}**`).join(', ')}` : 'Nobody\'s listening along right now.', { ephemeral: true }); return; }
    await ctx.reply(t.pending ? `⏳ Waiting for ${t.hostName} to say yes.` : `🎧 Listening along with **${t.hostName}**.`, { ephemeral: true });
  },
  async voteskip(ctx) {
    if (!ctx.isOwner) { await dbotOnlyOwner(ctx); return; }
    const t = dbotTog;
    if (!t || t.role !== 'guest' || t.pending) { await ctx.reply(t && t.role === 'host' ? 'You\'re the host: just `/skip`.' : 'You\'re not listening along with anyone.', { ephemeral: true }); return; }
    await dbotTogSend('vote', {}, [t.host]);
    await ctx.reply('🗳️ Voted to skip. Half the listeners skips it.', { ephemeral: true });
  },
  // /recap: the last 7 days.
  async recap(ctx) {
    if (!ctx.isOwner) { await ctx.reply('That\'s for this Nabbit\'s owner.', { ephemeral: true }); return; }
    const to = Date.now();
    await ctx.reply({ embeds: [dbotRecapNow(to - 7 * 86400000, to)], allowed_mentions: { parse: [] } });
  },
  // /nabbit: whose Nabbit, and what it's doing.
  async nabbit(ctx) {
    const n = nowState, a = acctRead();
    const playing = n && n.has && n.title ? `${n.playing ? '▶' : '⏸'} **${n.title}**${n.artist ? ` · ${n.artist}` : ''}` : 'Nothing playing right now.';
    await ctx.reply({ embeds: [{ title: dbotLib.botName(a && a.user), description: `${playing}\n\nRunning on ${a && a.user ? `${a.user}'s` : 'its owner\'s'} PC, online while Nabbit is open.${ctx.isOwner ? '\n*(You own this one: the music commands, as they come, are yours.)*' : ''}`, color: 0xd93636, footer: { text: `Nabbit ${app.getVersion()}` } }] }, { ephemeral: !ctx.guildId });
  },
};
async function dbotStart() {
  dbotStop();
  const s = readSettings();
  const token = dec(s.dbotToken);
  if (!s.dbotOn || !token) { dbotStatus = { state: 'off', error: null, checks: {} }; dbotTell(); return dbotPublic(); }
  const a = acctRead();
  const me = dbotLib.createBot({
    fetch: (u, o) => net.fetch(u, { ...o, signal: AbortSignal.timeout(20000) }), WebSocket: globalThis.WebSocket, token, log: dbotLog,
    owner: a && a.user, avatar: dbotAvatar(), done: s.dbotDone || null, saveDone: (x) => writeSettings({ dbotDone: x }),
    handlers: dbotHandlers,
    nabbitGuild: s.dbotNabbitGuild || null, saveNabbitGuild: (g) => writeSettings({ dbotNabbitGuild: g }),
    onAccount: !!s.dbotAccount, saveAccount: () => writeSettings({ dbotAccount: true }),
    // A server set up with /setup: each newly let-in Nabbit (a bot) gets the Nabbits role.
    onEvent: (t, d) => {
      if (t === 'MESSAGE_CREATE') { dbotTogMessage(d); return; }
      if (t !== 'GUILD_MEMBER_ADD' || !d || !d.user || !d.user.bot) return;
      const cfg = (readSettings().dbotServers || {})[d.guild_id];
      if (!cfg || !cfg.roleId || d.user.id === me.id) return;
      me.rest.req('PUT', `/guilds/${d.guild_id}/members/${d.user.id}/roles/${cfg.roleId}`).then(() => dbotLog(`gave ${d.user.username} the Nabbits role`), (e) => dbotLog(`role for ${d.user.username}: ${e.message}`));
    },
    onStatus: (st) => { if (dbot !== me) return; const was = dbotStatus.state; dbotStatus = st; dbotTell(); if (st.state === 'online' && was !== 'online') { dbotPresence(); setTimeout(dbotAvatarSync, 3000); setTimeout(dbotBioSync, 8000); dbotCardNo.clear(); dbotCards(6000); setTimeout(dbotRecapCheck, 20000); setTimeout(dbotFriendsPoll, 10000); setTimeout(dbotFTell, 3000); } },
  });
  dbot = me;
  await me.start();
  return dbotPublic();
}
function dbotStop() { clearTimeout(dbotFPoll); clearTimeout(dbotBioTimer); clearTimeout(dbotRecapTimer); clearTimeout(dbotAvTimer); if (dbot) { const b = dbot; dbot = null; b.stop(); } dbotStatus = { ...dbotStatus, state: 'off', checks: { ...(dbotStatus.checks || {}), connected: false } }; }
app.whenReady().then(() => setTimeout(() => { if (readSettings().dbotOn) { secretsWarm().then(() => dbotStart()).catch(() => {}); } }, 5000));
ipcMain.handle('dbot-get', () => dbotPublic());
ipcMain.handle('dbot-set', async (_e, o = {}) => {
  const patch = {};
  if (typeof o.token === 'string') {
    const t = dbotLib.tokenLike(o.token);
    if (o.token.trim() && !t) throw new Error('That doesn\'t look like a bot token (Bot → Reset Token → Copy).');
    patch.dbotToken = t ? await enc(t) : '';
    if (t) patch.dbotOn = true;
  }
  if (typeof o.on === 'boolean') patch.dbotOn = o.on;
  if (typeof o.recap === 'boolean') { writeSettings({ dbotRecap: o.recap }); return dbotPublic(); }
  if (o.unblockAll === true) { writeSettings({ dbotBlocked: [] }); return dbotPublic(); }
  if (['ask', 'anyone', 'off'].includes(o.join)) { writeSettings({ dbotJoin: o.join }); return dbotPublic(); }
  if (['ask', 'auto', 'off'].includes(o.requests)) { writeSettings({ dbotRequests: o.requests }); dbotCards(500); return dbotPublic(); }
  if (typeof o.sotd === 'boolean') { writeSettings({ dbotSotd: o.sotd }); dbotSotdCache.day = 0; dbotCards(500); return dbotPublic(); }
  // Turned off: its cards say Offline first.
  if (o.on === false && dbot && dbotStatus.state === 'online') await Promise.race([Promise.all([dbotTogEnd('off'), dbotCardsNow(true)]), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
  writeSettings(patch);
  return dbotStart();
});
// The setup wizard: the developer portal in your browser, and the token picked up when you copy it.
ipcMain.handle('dbot-wizard', (_e, on) => {
  clearInterval(dbotWatch); dbotWatch = 0;
  if (on) {
    const { clipboard } = require('electron');
    let before = '';
    try { before = clipboard.readText(); } catch { /* none */ }
    dbotWatchUntil = Date.now() + 15 * 60000;
    dbotWatch = setInterval(async () => {
      if (Date.now() > dbotWatchUntil) { clearInterval(dbotWatch); dbotWatch = 0; dbotTell(); return; }
      let text = '';
      try { text = clipboard.readText(); } catch { return; }
      if (text === before) return;
      before = text;
      const t = dbotLib.tokenLike(text);
      if (!t) return;
      clearInterval(dbotWatch); dbotWatch = 0;
      writeSettings({ dbotToken: await enc(t), dbotOn: true });
      if (win && !win.isDestroyed()) win.webContents.send('dbot-token-found');
      // (copied once: off the clipboard, so it isn't pasted somewhere by mistake)
      try { if (clipboard.readText() === text) clipboard.writeText(''); } catch { /* leave it */ }
      dbotStart();
    }, 700);
    shell.openExternal(dbotLib.PORTAL);
  }
  dbotTell();
  return dbotPublic();
});
ipcMain.handle('dbot-invite', () => { const id = dbotStatus.appId || dbotLib.idFromToken(dec(readSettings().dbotToken)); if (!id) return false; shell.openExternal(dbotLib.inviteUrl(id)); return true; });
// Remove: its commands taken off Discord, the token forgotten (the bot itself stays in the portal).
ipcMain.handle('dbot-remove', async () => {
  if (dbot) { try { await dbot.removeCommands(); } catch { /* offline */ } }
  dbotStop();
  writeSettings({ dbotToken: '', dbotOn: false, dbotDone: null });
  dbotStatus = { state: 'off', error: null, checks: {} };
  dbotTell();
  return dbotPublic();
});
// ---------- Backup / restore (backup.js; Settings → Backup) ----------
const backup = require('./backup');
const bkDir = () => { const d = readSettings().backupDir; return typeof d === 'string' && path.isAbsolute(d) ? d : path.join(app.getPath('documents'), 'Nabbit', 'Backups'); };
const bkEvery = () => { const n = readSettings().backupEvery; return [0, 1, 7, 30].includes(n) ? n : 7; };
const bkInfo = () => ({ dir: bkDir(), every: bkEvery(), last: Number(readSettings().backupLast) || 0, lastFile: readSettings().backupLastFile || '' });
function bkWrite(file, local) {
  // (the library as it is now, not as last saved)
  if (lib) { clearTimeout(libSaveTimer); try { fs.writeFileSync(`${libFile()}.quit.tmp`, JSON.stringify(lib)); moveFile(`${libFile()}.quit.tmp`, libFile()); } catch { /* as saved */ } }
  const { buf, counts } = backup.make(app.getPath('userData'), local, { version: app.getVersion(), pc: require('os').hostname() });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, buf);
  fs.renameSync(`${file}.part`, file);
  writeSettings({ backupLast: Date.now(), backupLastFile: file });
  return { file, bytes: buf.length, ...counts };
}
ipcMain.handle('backup-info', () => bkInfo());
ipcMain.handle('backup-set', async (_e, o = {}) => {
  const patch = {};
  if ([0, 1, 7, 30].includes(Number(o.every))) patch.backupEvery = Number(o.every);
  if (o.pickDir) {
    const r = await dialog.showOpenDialog(win, { title: 'Where automatic backups go', defaultPath: bkDir(), properties: ['openDirectory', 'createDirectory'] });
    if (!r.canceled && r.filePaths[0]) patch.backupDir = r.filePaths[0];
  }
  writeSettings(patch);
  return bkInfo();
});
ipcMain.handle('backup-open-dir', () => { try { fs.mkdirSync(bkDir(), { recursive: true }); } catch { /* shown anyway */ } return shell.openPath(bkDir()); });
ipcMain.handle('backup-make', async (_e, local = {}) => {
  const r = await dialog.showSaveDialog(win, { title: 'Back up Nabbit', defaultPath: path.join(bkDir(), backup.autoName().replace(/ \d{4}(\.nabbit-backup)$/, '$1')), filters: [{ name: 'Nabbit backup', extensions: ['nabbit-backup'] }] });
  if (r.canceled || !r.filePath) return null;
  return bkWrite(r.filePath, local);
});
// The window asks now and then (with its own saved data); made when one is due.
ipcMain.handle('backup-auto', (_e, local = {}) => {
  const every = bkEvery();
  if (!every) return null;
  if (Date.now() - (Number(readSettings().backupLast) || 0) < every * 864e5 - 36e5) return null;
  try {
    const out = bkWrite(path.join(bkDir(), backup.autoName().replace('.nabbit-backup', ' (auto).nabbit-backup')), local);
    backup.prune(bkDir(), 5);
    return out;
  } catch (e) { console.warn('Automatic backup:', e.message); return { error: e.message }; }
});
let bkPicked = null;
ipcMain.handle('backup-inspect', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Restore a Nabbit backup', defaultPath: bkDir(), properties: ['openFile'], filters: [{ name: 'Nabbit backup', extensions: ['nabbit-backup'] }, { name: 'All files', extensions: ['*'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const doc = backup.read(fs.readFileSync(r.filePaths[0]));
  bkPicked = { file: r.filePaths[0], doc };
  return { file: r.filePaths[0], ...backup.summary(doc) };
});
// Restores the backup picked: your current state backed up first (… (before restore)), the files
// written, the window's saved data handed over at the next start (preload.js), and Nabbit restarts.
ipcMain.handle('backup-restore', (_e, local = {}, parts = null) => {
  // parts: some of settings, library, playlists, history, other, themes, window (the window's own data); null: all.
  const want = Array.isArray(parts) ? parts.filter((x) => typeof x === 'string') : null;
  if (!bkPicked) throw new Error('Pick a backup first.');
  const { doc } = bkPicked;
  let safety = '';
  try { safety = bkWrite(path.join(bkDir(), backup.autoName().replace('.nabbit-backup', ' (before restore).nabbit-backup')), local).file; } catch (e) { throw new Error(`Couldn't back up what's here first (${e.message}), so nothing was changed.`); }
  clearTimeout(libSaveTimer);
  lib = null;
  backup.restore(doc, app.getPath('userData'), want);
  if (!want || want.includes('window')) { try { fs.writeFileSync(path.join(app.getPath('userData'), 'restore-local.json'), JSON.stringify(doc.local || {})); } catch { /* the files are back anyway */ } }
  bkPicked = null;
  setTimeout(() => { for (const job of jobs.values()) { try { job.cancel(); } catch { /* gone */ } } app.relaunch(); app.exit(0); }, 600);
  return { safety };
});
// (sync, from preload.js before the page's scripts: the restored window data, once)
ipcMain.on('backup-pending-local', (e) => {
  const f = path.join(app.getPath('userData'), 'restore-local.json');
  let out = null;
  try { out = JSON.parse(fs.readFileSync(f, 'utf8')); fs.unlinkSync(f); } catch { out = null; }
  e.returnValue = out;
});
// ---------- Song identification (src/song-id.js): your own AudD / ACRCloud / AudioTag key ----------
const songid = require('./songid');
const sidOpts = () => {
  const s = readSettings();
  const svc = songid.SERVICES.includes(s.sidService) ? s.sidService : 'audiotag';
  return { svc, key: dec(s[`sidKey_${svc}`]), secret: dec(s.sidSecret), host: s.sidHost || '', secs: [8, 12, 15, 20].includes(s.sidSecs) ? s.sidSecs : 12 };
};
const sidPublic = () => { const s = readSettings(), o = sidOpts(); return { service: o.svc, hasKey: !!s[`sidKey_${o.svc}`], hasSecret: !!s.sidSecret, host: o.host, secs: o.secs }; };
ipcMain.handle('songid-get', () => sidPublic());
ipcMain.handle('songid-set', async (_e, o = {}) => {
  const patch = {};
  if (songid.SERVICES.includes(o.service)) patch.sidService = o.service;
  const svc = patch.sidService || sidOpts().svc; // (a key for each service)
  if (typeof o.key === 'string') patch[`sidKey_${svc}`] = o.key.trim() ? await enc(o.key.trim().slice(0, 300)) : '';
  if (typeof o.secret === 'string') patch.sidSecret = o.secret.trim() ? await enc(o.secret.trim().slice(0, 300)) : '';
  if (typeof o.host === 'string') patch.sidHost = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(o.host.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')) ? o.host.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : '';
  if ([8, 12, 15, 20].includes(Number(o.secs))) patch.sidSecs = Number(o.secs);
  writeSettings(patch);
  return sidPublic();
});
ipcMain.handle('songid-identify', async (_e, wav) => {
  if (!wav || !(wav.byteLength > 44) || wav.byteLength > 8e6) return { error: 'No sound was recorded' };
  const o = sidOpts();
  try { return await songid.identify({ ...o, wav: Buffer.from(wav), fetch: (u, x) => net.fetch(u, { ...x, signal: AbortSignal.timeout(45000) }) }); }
  catch (e) { return { error: /abort|timeout/i.test(e.message) ? 'The recognition service didn\'t answer' : `Couldn't reach the recognition service (${e.message})` }; }
});
// "This PC" listening: the renderer asks for the screen with system sound ("loopback"); only granted
// for a few seconds after song ID asks (songid-arm), and the picture is dropped right away.
let sidArmed = 0;
ipcMain.handle('songid-arm', () => { sidArmed = Date.now() + 5000; return true; });
app.whenReady().then(() => {
  try {
    const { session, desktopCapturer } = require('electron');
    session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
      if (Date.now() > sidArmed) { cb({}); return; }
      sidArmed = 0;
      desktopCapturer.getSources({ types: ['screen'] }).then((src) => cb(src[0] ? { video: src[0], audio: 'loopback' } : {})).catch(() => cb({}));
    });
  } catch (e) { console.warn('Song ID loopback:', e.message); }
});
// ---------- SponsorBlock: the non-music parts of a music video (src/player-mode.js skips them) ----------
// The community's list (sponsor.ajay.app) of a video's intros, skits and outros (its "music_offtopic"
// category). Asked by the first 4 characters of the video id's SHA-256 (SponsorBlock's private way: it
// never learns which video), the matching one picked out here. Kept 3 days (a video with none, 1 day).
// → [[start, end] …] in seconds, or [] (none, or SponsorBlock not answering).
const sbCache = diskCache('sponsorblock', { ttl: 3 * 864e5, missTtl: 864e5, max: 2000 });
const sbJobs = new Map();
ipcMain.handle('sponsor-segments', async (_e, id) => {
  id = String(id || '');
  if (!/^[\w-]{11}$/.test(id)) return [];
  const kept = sbCache.get(id);
  if (kept.hit) return kept.value || [];
  if (!sbJobs.has(id)) {
    sbJobs.set(id, (async () => {
      const pre = crypto.createHash('sha256').update(id).digest('hex').slice(0, 4);
      const res = await net.fetch(`https://sponsor.ajay.app/api/skipSegments/${pre}?categories=${encodeURIComponent('["music_offtopic"]')}`, { signal: AbortSignal.timeout(8000) });
      if (res.status === 404) { sbCache.set(id, null); return []; } // none for any video starting so
      if (!res.ok) return [];
      const all = await res.json();
      const mine = (Array.isArray(all) ? all : []).find((v) => v && v.videoID === id);
      const segs = ((mine && mine.segments) || [])
        .filter((g) => g && g.category === 'music_offtopic' && (!g.actionType || g.actionType === 'skip') && Array.isArray(g.segment))
        .map((g) => [Number(g.segment[0]), Number(g.segment[1])])
        .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b - a >= 1)
        .sort((x, y) => x[0] - y[0]);
      sbCache.set(id, segs.length ? segs : null);
      return segs;
    })().catch(() => []).finally(() => sbJobs.delete(id)));
  }
  return sbJobs.get(id);
});
const ytmSwapCache = diskCache('album-version', { ttl: 30 * 864e5, missTtl: 7 * 864e5 });
const ytmRelatedCache = diskCache('related', { ttl: 3 * 864e5, missTtl: 864e5, max: 300 });
const ytmJobs = new Map(); // the same lookup asked twice at once: one request

// ---------- A song's place on its album (track 3 of 11), from YouTube Music ----------
// The album: given (browse), the one YouTube Music plays the song from (its video), else found by
// artist and album name. Its track list (yt-dlp) then says where the song is: by its video, else by
// its title. → { n, total, album, albumArtist, year, browse } or null.
const albumTrackCache = new Map(); // album browse ID -> music.albumInfo
const trackNorm = (s) => String(s || '').toLowerCase().replace(/\((?:feat|ft|with)[^)]*\)|\[(?:feat|ft|with)[^\]]*\]|\s(?:feat|ft)\.?\s.*$/gi, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
async function albumTrackOf({ videoId = null, browse = null, artist = '', album = '', title = '' } = {}) {
  if (!browse && videoId) {
    try {
      const j = await ytJson(ytmusic.nextRequest(videoId));
      // (Its own entry in the queue: the other songs there have albums of their own.)
      let own = null;
      const walk = (n, d = 0) => {
        if (own || !n || typeof n !== 'object' || d > 40) return;
        if (n.videoId === videoId && /MPREb_/.test(JSON.stringify(n))) { own = n; return; }
        for (const v of Object.values(n)) walk(v, d + 1);
      };
      walk(j);
      browse = (/"browseId":"(MPREb_[\w-]+)"/.exec(JSON.stringify(own || {})) || [])[1] || null;
    } catch { /* by name instead */ }
  }
  if (!browse && album) {
    const r = ytmusic.searchRequest(`${artist} ${album}`.trim().slice(0, 200), 'albums');
    const res = await net.fetch(r.url, { ...r.init, signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const found = ytmusic.parseSearch(await res.json(), 'albums');
      const want = trackNorm(album), who = trackNorm(libCore.splitArtists ? libCore.splitArtists(artist)[0] : artist);
      const hit = found.find((x) => trackNorm(x.title) === want && (!who || trackNorm(x.artist).includes(who))) || found.find((x) => trackNorm(x.title) === want);
      browse = hit ? ytmusic.browseIdOf(hit.url) : null;
    }
  }
  if (!browse) return null;
  let info = albumTrackCache.get(browse);
  if (!info) {
    const json = await ytDlpJson(`https://music.youtube.com/browse/${browse}`, ['--flat-playlist'], 60000, { shared: false, bg: true });
    info = music.albumInfo(json);
    if (albumTrackCache.size > 50) albumTrackCache.delete(albumTrackCache.keys().next().value);
    albumTrackCache.set(browse, info);
  }
  const list = info.entries || [];
  let i = videoId ? list.findIndex((e) => e.id === videoId) : -1;
  if (i < 0 && title) i = list.findIndex((e) => trackNorm(e.title) === trackNorm(title));
  if (i < 0) return null;
  return { n: i + 1, total: list.length, album: info.title || '', albumArtist: info.artist || '', year: info.year ? String(info.year) : '', browse, entryTitle: list[i].title };
}
// A Music Downloader song from a plain YouTube video (no album: "Artist - Song ft. X", a video still
// for a cover): the same song on YouTube Music, and its details there. → { title, artist, album,
// albumArtist, year, track, cover } or null.
async function ytmSongDetails({ videoId = null, title = '', artist = '', duration = 0 } = {}) {
  let d = null;
  if (videoId) {
    try {
      const q = ytmusic.parseQueue(await ytJson(ytmusic.queueRequest([videoId]))).get(videoId);
      if (q && q.albumUrl) d = { vid: videoId, title: q.title, artist: q.artist, album: q.album, browse: ytmusic.browseIdOf(q.albumUrl), cover: q.thumbnail };
    } catch { /* searched for instead */ }
  }
  if (!d && title) {
    // Who it's by: an uploader is often a label or a channel ("RHINO", "…VEVO") with the artist in the
    // title ("America - A Horse With No Name (Official Audio)"): the title's artist and song tried first,
    // then the uploader's, then the title on its own.
    const clean = music.cleanTitle(title) || title;
    const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(clean);
    const tries = [];
    if (m) tries.push({ artist: m[1].trim(), title: m[2].trim() });
    if (artist) tries.push({ artist, title: clean });
    tries.push({ artist: '', title: clean });
    const seen = new Set();
    for (const t of tries) {
      const k = `${t.artist}\u0000${t.title}`.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      const row = await findOnYtm({ kind: 'track', title: t.title, artist: t.artist, duration }).catch(() => null);
      if (row && row.albumUrl) { d = { vid: ytVideoId(row.url), title: row.title, artist: row.artist, album: row.album, browse: ytmusic.browseIdOf(row.albumUrl), cover: row.thumbnail, year: row.year }; break; }
    }
  }
  if (!d || !d.browse) return null;
  const tr = await albumTrackOf({ videoId: d.vid, browse: d.browse, title: d.title }).catch(() => null);
  if (!tr) return null;
  return {
    title: d.title || tr.entryTitle, artist: d.artist || tr.albumArtist, album: tr.album || d.album, albumArtist: (tr.albumArtist && !/^(release|album|single|ep|playlist|music)$/i.test(tr.albumArtist) ? tr.albumArtist : '') || libCore.splitArtists(d.artist || '')[0] || '',
    year: tr.year || (d.year ? String(d.year) : ''), track: `${tr.n}/${tr.total}`, cover: d.cover || null,
  };
}
// Those details written into the song (its cover too, where the format holds one), the rest kept.
async function writeSongDetails(job, file, d) {
  const ext = path.extname(file).slice(1).toLowerCase();
  let cover = null;
  if (d.cover && ['flac', 'mp3', 'm4a'].includes(ext)) {
    try {
      const big = /googleusercontent|ggpht/.test(d.cover) ? d.cover.replace(/=w\d+-h\d+[^/]*$/, '=w1200-h1200-l90-rj') : d.cover;
      const r = await net.fetch(big, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`cover answered ${r.status}`);
      const raw = path.join(app.getPath('temp'), `nabbit-${job.id}-ytm-src`);
      fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
      cover = path.join(app.getPath('temp'), `nabbit-${job.id}-ytm-cover.jpg`);
      await new Promise((ok, no) => execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', raw, '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale='min(1200,iw)':-2", '-q:v', '2', cover], { windowsHide: true, timeout: 30000 }, (e) => (e ? no(e) : ok())));
      fs.rmSync(raw, { force: true });
    } catch (e) { cover = null; job.log(`Cover not changed: ${e.message}`); }
  }
  const tags = { title: d.title, artist: d.artist, album: d.album, album_artist: d.albumArtist, date: d.year, track: d.track };
  const tmp = path.join(path.dirname(file), `.nabbit-tags-${process.pid}-${Date.now()}.${ext}`);
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', file];
  if (cover) args.push('-i', cover, '-map', '0:a', '-map', '1:0', '-c', 'copy', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  else args.push('-map', '0', '-c', 'copy');
  args.push('-map_metadata', '0');
  for (const [k, v] of Object.entries(tags)) if (v) args.push('-metadata', `${k}=${v}`, '-metadata:s:a:0', `${k}=${v}`);
  if (ext === 'mp3') args.push('-id3v2_version', '3');
  args.push(tmp);
  try {
    await new Promise((ok, no) => execFile(FFMPEG, args, { windowsHide: true, timeout: 120000 }, (e, _o, err) => (e ? no(new Error(String(err || e.message).trim().split('\n').pop())) : ok())));
    moveFile(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
    if (cover) fs.rmSync(cover, { force: true });
  }
}
// The track number written into a file ("3/11"), its other tags kept.
async function writeTrackTag(p, track, more = {}) {
  const ext = path.extname(p);
  const tmp = path.join(path.dirname(p), `.nabbit-tags-${process.pid}-${Date.now()}${ext}`);
  try {
    await new Promise((ok, fail) => execFile(FFMPEG, cleanup.tagArgs(p, tmp, { track, ...more }), { windowsHide: true, timeout: 120000 }, (e, _o, err) => (e ? fail(new Error(String(err || e.message).trim().split('\n').pop())) : ok())));
    moveFile(tmp, p);
  } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } }
}
// Edit details → Find track number: for a song in the library. → { track: "3/11" }; a song with no
// album (from a plain YouTube video): its details from YouTube Music written in → { saved, … }.
ipcMain.handle('lib-track-find', async (_e, p) => {
  const t = libLoad().tracks[p];
  if (!t || !isFile(p)) throw new Error('That song isn’t in your library.');
  if (t.album && trackNorm(t.album) !== trackNorm(t.title)) {
    const r = await albumTrackOf({ artist: t.albumArtist || t.artist, album: t.album, title: t.title });
    if (!r) throw new Error(`Couldn't find “${t.title || path.basename(p)}” on “${t.album}” on YouTube Music.`);
    return { track: `${r.n}/${r.total}`, albumArtist: r.albumArtist || '' };
  }
  const d = await ytmSongDetails({ title: t.title || path.parse(p).name, artist: t.artist || '', duration: t.duration || 0 });
  if (!d) throw new Error(`Couldn't find “${t.title || path.basename(p)}” on YouTube Music.`);
  const st0 = fs.statSync(p);
  try { await writeSongDetails({ id: `lib${Date.now()}`, log: (m) => console.warn(m) }, p, d); } catch (e) {
    if (/EBUSY|EPERM|EACCES/.test(String(e.code || e.message))) throw new Error('The file is in use (playing, or open in another program). Stop it and try again.');
    throw e;
  }
  try { fs.utimesSync(p, st0.atime, new Date()); } catch { /* fine */ }
  const nt = libCore.trackFromProbe(p, await probeJson(p), fs.statSync(p));
  if (nt) { libLoad().tracks[p] = nt; libSave(); }
  // With its album known now: into its Artist\\Album folder (when it's in Nabbit's music folder).
  let now = p;
  try {
    const root = musicDownloadDir();
    if (musicLayoutOn() && musicLayout.inside(root, p)) {
      const { moved } = await fileSongs([p], root);
      if (moved.size) { repointPaths(moved); now = moved.get(p) || p; }
    }
  } catch (e) { console.warn('File song:', e.message); }
  send('lib-changed');
  return { saved: true, path: now, ...d };
});

async function findOnYtm(want) {
  // Answered from the kept lookups when it can be (the same song, artist, kind and about the same length).
  const ck = JSON.stringify([want.kind || 'track', String(want.title || '').toLowerCase().trim(), String(want.artist || '').toLowerCase().trim(), Math.round((Number(want.duration) || 0) / 5), Number(want.count) || 0]);
  const kept = ytmFindCache.get(ck);
  if (kept.hit) return kept.value;
  if (ytmJobs.has(ck)) return ytmJobs.get(ck);
  const job = findOnYtmLive(want).then((r) => { ytmFindCache.set(ck, r || null); return r; }).finally(() => ytmJobs.delete(ck));
  ytmJobs.set(ck, job);
  return job;
}
async function findOnYtmLive(want) {
  const split = better.splitTitle(String(want.title || ''), want.artist || null);
  const title = split.title ? music.searchTitle(split.title) : '', artist = split.artist;
  if (!title) return null;
  const type = want.kind === 'album' ? 'albums' : 'songs';
  const look = async (q, lang) => {
    const search = ytmusic.searchRequest(q.slice(0, 200), type, lang);
    const res = await net.fetch(search.url, { ...search.init, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    return better.pickMatch(ytmusic.parseSearch(await res.json(), type), { ...want, title, artist });
  };
  // "{artist} - {title}" finds the right release more reliably than the words run together.
  const both = `${artist ? `${artist} - ` : ''}${title}`;
  let hit = await look(both, null);
  if (hit) return hit;
  // In another writing: again in its language, then by the title alone (the artist may be credited
  // differently there: "物語シリーズ" is Kana Hanazawa on YouTube Music).
  for (const lang of ytmLangsFor(title, artist || '')) {
    hit = await look(both, lang) || (artist ? await look(title, lang) : null);
    if (hit) return hit;
  }
  return null;
}
// Not on YouTube Music: someone's upload of the song on YouTube, else on SoundCloud (a fan's re-upload,
// a lyric video; better.pickUpload). → a row like ytmRow's with fan: { title, channel, from } (the
// upload's own), or null. o.soundcloud false: not SoundCloud (the song came from there).
const fanFound = new Map(); // remembered for this run (a miss too)
async function findFanUpload(want, o = {}) {
  const split = better.splitTitle(String(want.title || ''), want.artist || null);
  const title = split.title ? music.searchTitle(split.title) : '', artist = split.artist || '';
  if (!title) return null;
  const sc = o.soundcloud !== false;
  const key = `${artist}|${title}|${Math.round(Number(want.duration) || 0)}|${sc}`.toLowerCase();
  if (fanFound.has(key)) return fanFound.get(key);
  const w = { title, artist, duration: Number(want.duration) || null, album: want.album || null };
  const row = (url, pick, from, thumb) => ({ url, title: split.title || want.title, artist: artist || pick.channel || null, kind: 'Video', thumbnail: thumb,
    artistLinks: [], albumUrl: null, year: null, duration: pick.duration || w.duration, fan: { title: pick.title, channel: pick.channel, from } });
  const job = (async () => {
    const youtube = async (q) => {
      const json = await ytDlpJson(`ytsearch10:${q.slice(0, 200)}`, ['--flat-playlist'], 60000, { shared: false }).catch(() => null);
      const p = json && better.pickUpload((json.entries || []).filter((e) => /^[\w-]{11}$/.test(e.id || '')).map((e) => ({ id: e.id, title: e.title, duration: Number(e.duration) || null, channel: e.channel || e.uploader || null })), w);
      return p && row(`https://www.youtube.com/watch?v=${p.id}`, p, 'YouTube', `https://i.ytimg.com/vi/${p.id}/hqdefault.jpg`);
    };
    // SoundCloud: anyone's upload, but not a 30-second preview (SoundCloud Go+).
    const soundcloud = async (q) => {
      const ok = (await soundcloudSearch(q.slice(0, 200), 'songs').catch(() => [])).filter((r) => !r.snip);
      const p = better.pickUpload(ok.map((r) => ({ id: r.url, title: r.title, duration: r.duration, channel: r.artist })), w);
      return p && row(p.id, p, 'SoundCloud', (ok.find((r) => r.url === p.id) || {}).thumbnail || null);
    };
    // "Artist - Song", then the song's name alone (the artist may be spelt differently there).
    return (await youtube(`${artist ? `${artist} - ` : ''}${title}`)) || (artist ? await youtube(title) : null)
      || (sc ? (await soundcloud(`${artist ? `${artist} ` : ''}${title}`)) || (artist ? await soundcloud(title) : null) : null);
  })();
  fanFound.set(key, job);
  return job;
}
// "Not this?" on the cover (a song played as another one: from YouTube Music, a fan upload, the album
// version): what else it could be, and the one you pick, remembered for that song from then on.
const picksFile = () => path.join(app.getPath('userData'), 'song-picks.json');
let picks = null, picksSave = null;
function picksRead() { if (!picks) { try { picks = new Map(Object.entries(JSON.parse(fs.readFileSync(picksFile(), 'utf8')) || {})); } catch { picks = new Map(); } } return picks; }
ipcMain.handle('swap-options', async (_e, o = {}) => {
  const split = better.splitTitle(String(o.title || ''), o.artist ? String(o.artist).split(/\s*[,;]\s*/)[0] : null);
  const title = split.title ? music.searchTitle(split.title) : '', artist = split.artist || '';
  if (!title) return [];
  const q = `${artist ? `${artist} - ` : ''}${title}`.slice(0, 200);
  const [songs, vids, scs] = await Promise.all([
    (async () => { const r = ytmusic.searchRequest(q, 'songs'); const res = await net.fetch(r.url, { ...r.init, signal: AbortSignal.timeout(15000) }); return res.ok ? ytmusic.parseSearch(await res.json(), 'songs') : []; })().catch(() => []),
    ytDlpJson(`ytsearch12:${q}`, ['--flat-playlist'], 60000, { shared: false }).then((j) => (j && j.entries) || []).catch(() => []),
    soundcloudSearch(`${artist ? `${artist} ` : ''}${title}`.slice(0, 200), 'songs').catch(() => []),
  ]);
  const out = [], seen = new Set();
  for (const r of songs.slice(0, 6)) { const id = ytVideoId(r.url); if (!id || seen.has(id)) continue; seen.add(id); out.push({ ...ytmRow(r), from: 'YouTube Music' }); }
  for (const e of vids) {
    if (!/^[\w-]{11}$/.test(e.id || '') || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push({ url: `https://www.youtube.com/watch?v=${e.id}`, title: e.title, artist: e.channel || e.uploader || null, duration: Number(e.duration) || null,
      thumbnail: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`, from: 'YouTube' });
  }
  // SoundCloud: anyone's upload (not a 30-second preview, not the song's own SoundCloud link).
  for (const r of scs.filter((x) => !x.snip && x.url !== o.url).slice(0, 6)) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    out.push({ url: r.url, title: r.title, artist: r.artist || null, duration: r.duration || null, thumbnail: r.thumbnail || null, from: 'SoundCloud' });
  }
  const now = drmSwap.get(String(o.url || '')) || picksRead().get(String(o.url || ''));
  const same = (x, y) => (ytVideoId(x) ? ytVideoId(x) === ytVideoId(y) : x === y);
  const yt = out.filter((r) => r.from !== 'SoundCloud').slice(0, 16), scOut = out.filter((r) => r.from === 'SoundCloud');
  return [...yt, ...scOut].map((r) => ({ ...r, current: !!(now && same(now.url, r.url)) }));
});
ipcMain.handle('swap-choose', (_e, o = {}) => {
  const url = String(o.url || ''), r = o.row || {};
  const id = ytVideoId(r.url);
  const scUrl = !id && isSoundCloud(r.url) ? String(r.url) : null;
  if (!url || (!id && !scUrl)) return false;
  const old = drmSwap.get(url) || {};
  const fanRow = r.from === 'YouTube' || r.from === 'SoundCloud';
  const swap = { url: scUrl || `https://www.youtube.com/watch?v=${id}`, title: fanRow ? String(o.title || r.title || '') : String(r.title || ''), artist: fanRow ? (o.artist || r.artist || null) : (r.artist || null),
    thumbnail: r.thumbnail || null, duration: Number(r.duration) || null, artistLinks: fanRow ? [] : (r.artistLinks || []), albumUrl: r.albumUrl || null, year: r.year || null,
    why: old.why && old.why !== 'video' ? old.why : 'picked', fan: fanRow ? { title: String(r.title || '').slice(0, 200), channel: r.artist || null, from: r.from } : null, picked: true };
  drmSwap.set(url, swap);
  const id0 = ytVideoId(url);
  if (id0) videoSwap.set(id0, swap.url === url ? null : { ...swap, why: 'video' });
  const m = picksRead();
  m.set(url, swap);
  while (m.size > 5000) m.delete(m.keys().next().value);
  clearTimeout(picksSave);
  picksSave = setTimeout(() => { try { fs.writeFileSync(picksFile(), JSON.stringify(Object.fromEntries(m))); } catch { /* not kept */ } }, 1500);
  if (isSpotifyUrl(url)) spMatchKeep(url, swap);
  return true;
});
// A song on YouTube Music, else a fan upload of it on YouTube or SoundCloud (an album: YouTube Music only). → row | null
async function findSong(want, o = {}) {
  const row = ytmRow(await findOnYtm(want).catch(() => null));
  if (row || want.kind === 'album') return row;
  return findFanUpload(want, o).catch(() => null);
}
const ytmRow = (row) => row && { url: row.url, title: row.title, artist: row.artist, kind: row.kind, thumbnail: row.thumbnail, artistLinks: row.artistLinks || [],
  albumUrl: row.albumUrl || null, year: row.year || null, duration: row.duration || null };
const isDrm = (e) => /\bDRM\b/i.test(String((e && e.message) || e || ''));
// SoundCloud refusing a track (403 / 404 from its API: blocked in this country, private, removed or
// held back for Go+): it's looked for on YouTube Music, like a DRM-protected one.
const isScBlocked = (e) => /HTTP Error 40[34]|Forbidden|geo.?restrict|not available (in|from) your (country|location)/i.test(String((e && e.message) || e || ''));
const isSoundCloud = (u) => /^https?:\/\/(?:[\w-]+\.)?soundcloud\.com\//i.test(String(u || ''));

// ---------- Spotify (Player → Spotify; spotify.js) ----------
// You sign Nabbit in to Spotify (in your browser, handed over by the extension, or in a Nabbit window),
// and Nabbit reads the Spotify web player in a hidden window of its own: your home page's mixes and
// shelves, your library, Liked Songs, and a playlist's songs when you open it. Only the names and song
// lists are kept (spotify-walk.js picks them out of what the page loads); the page is muted and its
// audio never played. Optionally also Spotify's Web API with a Client ID of your own. Songs play from
// your own copy, else the same song from YouTube Music.
const spWalk = require('./spotify-walk');
const SP_PART = 'persist:nabbit-spotify';
const spSes = () => require('electron').session.fromPartition(SP_PART);
const spWebFile = () => path.join(app.getPath('userData'), 'spotify-web.json');
const spMatchFile = () => path.join(app.getPath('userData'), 'spotify-matches.json');
let spWebStore = null;
function spWeb() {
  if (!spWebStore) { try { spWebStore = JSON.parse(fs.readFileSync(spWebFile(), 'utf8')) || {}; } catch { spWebStore = {}; } }
  return spWebStore;
}
const spWebOn = () => !!(accountsRead().spotifyWeb || {}).on;
function spTakeReport(p) {
  const me = (p && p.me) || spWeb().me || null;
  spWebStore = { ...spotify.mergeWeb(spWeb(), p), me };
  try { fs.writeFileSync(spWebFile(), JSON.stringify(spWebStore)); } catch { /* kept in memory */ }
  send('spotify-changed', { at: spWebStore.at });
}

// The hidden web player: what it loads is read through Chromium's own network log (DevTools protocol),
// so nothing is added to Spotify's page. One window, kept a few minutes after the last read.
let spWin = null, spIdle = null, spCur = null, spLine = Promise.resolve();
function spDescribe(url, body) {
  try {
    const u = new URL(url);
    if (!/(^|\.)spotify\.com$/.test(u.hostname) || !/\/pathfinder\/v\d+\/query/.test(u.pathname)) return null;
    let op = u.searchParams.get('operationName') || '', vars = {};
    try { vars = JSON.parse(u.searchParams.get('variables') || '{}'); } catch { vars = {}; }
    if (typeof body === 'string' && body) { try { const j = JSON.parse(body); op = j.operationName || op; vars = j.variables || vars; } catch { /* not JSON */ } }
    return { op, vars: vars && typeof vars === 'object' ? vars : {} };
  } catch { return null; }
}
function spTake(r, json) {
  const c = spCur;
  if (!c) return;
  c.last = Date.now();
  if (r.vars && 'offset' in r.vars) c.templates.set(r.op, r);
  const got = spWalk.walk(json, r.op, r.vars);
  if (c.ops.length < 200) c.ops.push(`${r.op} → ${got.lists.length} lists, ${Object.values(got.tracks).reduce((n, v) => n + v.items.length, 0)} songs`);
  for (const l of got.lists) {
    const old = c.lists.get(l.uri);
    c.lists.set(l.uri, old ? { ...old, ...Object.fromEntries(Object.entries(l).filter(([, v]) => v)), library: old.library || l.library } : l);
  }
  const at = Number(r.vars && r.vars.offset) || 0;
  for (const [uri, v] of Object.entries(got.tracks)) {
    const t = c.tracks[uri] || (c.tracks[uri] = { items: [], total: null });
    if (v.total != null) t.total = v.total;
    v.items.forEach((x, i) => { t.items[at + i] = x; });
  }
  if (got.me && !c.me) c.me = got.me;
  return got;
}
function spReader() {
  if (spWin && !spWin.isDestroyed()) return spWin;
  spSes().setUserAgent(chromeUA());
  const w = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { partition: SP_PART, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
  w.webContents.setAudioMuted(true);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const dbg = w.webContents.debugger;
  dbg.attach('1.3');
  dbg.sendCommand('Network.enable', { maxResourceBufferSize: 20e6, maxTotalBufferSize: 100e6 }).catch(() => {});
  const reqs = new Map();
  dbg.on('message', async (_e, method, p) => {
    if (method === 'Network.requestWillBeSent') {
      // The web player's own access token (it signs its requests with it): kept for reading a list
      // through Spotify's Web API when the page itself doesn't load the list (spWebTokenTracks).
      const hd = p.request.headers || {};
      const auth = hd.authorization || hd.Authorization;
      if (typeof auth === 'string' && /^Bearer\s+\S{20,}/.test(auth) && /(^|\.)spotify\.com\//.test(p.request.url.replace(/^https?:\/\//, '').replace(/^([^/]+).*$/, '$1/'))) spWebAuth = { auth, client: hd['client-token'] || hd['Client-Token'] || (spWebAuth && spWebAuth.client) || '', at: Date.now() };
      const d = spDescribe(p.request.url, p.request.postData);
      if (d) reqs.set(p.requestId, { ...d, url: p.request.url, method: p.request.method, headers: p.request.headers || {}, body: p.request.postData || null });
    } else if (method === 'Network.loadingFinished') {
      const r = reqs.get(p.requestId);
      if (!r) return;
      reqs.delete(p.requestId);
      try {
        const b = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId });
        spTake(r, JSON.parse(b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body));
      } catch { /* not readable */ }
    } else if (method === 'Network.loadingFailed') reqs.delete(p.requestId);
  });
  w.on('closed', () => { if (spWin === w) spWin = null; });
  spWin = w;
  return w;
}
const spSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Until nothing new has come for quiet ms (after something has), or max ms.
async function spQuiet(quiet, max) {
  const t0 = Date.now();
  while (Date.now() - t0 < max) {
    await spSleep(250);
    if (spCur.last && Date.now() - spCur.last > quiet) return true;
  }
  return false;
}
// The rest of a list: the page's own request again with the next offsets (100 at a time, else as many
// as the page asked for), from inside the page.
const SP_HEADERS = /^(authorization|client-token|app-platform|spotify-app-version|content-type|accept|accept-language)$/i;
let spWebAuth = null; // { auth: 'Bearer …', at }
// A playlist's or album's songs through Spotify's Web API, with the web player's own token (when the
// page loaded but its list didn't come through). → rows, or [] when it can't.
async function spWebTokenTracks(ref) {
  if (!spWebAuth || Date.now() - spWebAuth.at > 45 * 60000) return [];
  const tries = []; // (what was asked and answered: spotify-api-debug.json, for checking)
  const get = async (u) => {
    const headers = { Authorization: spWebAuth.auth, Accept: 'application/json', 'app-platform': 'WebPlayer' };
    if (spWebAuth.client) headers['client-token'] = spWebAuth.client;
    const r = await net.fetch(u, { headers, signal: AbortSignal.timeout(20000) });
    tries.push(`${r.status} ${u.replace(/\?.*$/, '')}`);
    if (!r.ok) { let t = ''; try { t = (await r.text()).slice(0, 300); } catch { /* none */ } tries.push(`  ${t}`); throw new Error(`Spotify answered ${r.status}`); }
    return r.json();
  };
  const out = [];
  try {
    if (ref.type === 'album') {
      const a = await get(`https://api.spotify.com/v1/albums/${ref.id}`);
      out.push(...spotify.albumTracks(a.tracks, { name: a.name, images: a.images }));
      let next = a.tracks && a.tracks.next;
      for (let n = 0; next && n < 20; n++) { const j = await get(next); out.push(...spotify.albumTracks(j, { name: a.name, images: a.images })); next = j.next; }
    } else {
      // /items (the newer name), else the older /tracks.
      for (const part of ['items', 'tracks']) {
        out.length = 0;
        let next = `https://api.spotify.com/v1/playlists/${ref.id}/${part}?limit=100&additional_types=track`;
        try {
          for (let n = 0; next && n < 100; n++) { const j = await get(next); out.push(...spotify.playlistItems(j)); next = j.next; }
        } catch (e) { if (out.length) break; continue; }
        if (out.length) break;
      }
    }
  } catch (e) { console.warn('Spotify (web player token):', e.message); }
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'spotify-api-debug.json'), JSON.stringify({ at: new Date().toISOString(), ref, got: out.length, client: !!spWebAuth.client, tries }, null, 1)); } catch { /* fine */ }
  return out;
}
// GET from Spotify's Web API with the web player's token ('me/tracks?limit=50' or a full address).
async function spWebApi(u) {
  if (!spWebAuth || Date.now() - spWebAuth.at > 45 * 60000) throw new Error('no-token');
  const headers = { Authorization: spWebAuth.auth, Accept: 'application/json', 'app-platform': 'WebPlayer' };
  if (spWebAuth.client) headers['client-token'] = spWebAuth.client;
  const r = await net.fetch(/^https:/.test(u) ? u : `https://api.spotify.com/v1/${u}`, { headers, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Spotify answered ${r.status}`);
  return r.json();
}
async function spWebPaged(first, parse, max = 5000) { return spPagedWith(spWebApi, first, parse, max); }
// Every page of a list: the first, then (knowing how many there are) the rest four at a time, kept in order.
async function spPagedWith(get, first, parse, max = 5000) {
  const j = await get(first);
  let out = parse(j);
  const total = j && j.total != null ? j.total : null;
  const limit = Number(j && j.limit) || 0;
  if (!(j && j.next)) return { items: out, total };
  if (!total || !limit) { // (no count: one after another, as before)
    let url = j.next;
    for (let n = 0; url && n < 120 && out.length < max; n++) { const k = await get(url); out = out.concat(parse(k)); url = k && k.next; }
    return { items: out, total };
  }
  const urls = [];
  for (let off = (Number(j.offset) || 0) + limit; off < Math.min(total, max); off += limit) { const u = new URL(j.next); u.searchParams.set('offset', String(off)); u.searchParams.set('limit', String(limit)); urls.push(u.toString()); }
  const pages = new Array(urls.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, async () => { while (i < urls.length) { const k = i++; pages[k] = parse(await get(urls[k])); } }));
  for (const p of pages) out = out.concat(p || []);
  return { items: out.slice(0, max), total };
}
// Your playlists, saved albums and Liked Songs with the web player's token (signed in on the web, no
// Client ID): the same shape as spApiHome, for when reading the page itself brings nothing.
async function spTokenHome() {
  const [pl, al, lk] = await Promise.all([
    spWebPaged('me/playlists?limit=50', (j) => spotify.apiPlaylists(j, (spWeb().me || {}).id), 300).catch(() => ({ items: [] })),
    spWebPaged('me/albums?limit=50', spotify.apiAlbums, 300).catch(() => ({ items: [] })),
    spWebApi('me/tracks?limit=50').then((j) => ({ items: spotify.savedTracks(j), total: j.total })).catch(() => ({ items: [] })),
  ]);
  if (!pl.items.length && !al.items.length && !lk.items.length) return null;
  return { at: Date.now(), connected: true, playlists: pl.items, albums: al.items, liked: spRemember(lk.items), likedTotal: lk.total || null };
}
async function spPageAll(target) {
  const fits = ([op, t]) => (target === 'liked' ? /tracks/i.test(op) && /librar/i.test(op)
    : target === 'library' ? /librar/i.test(op) && !/tracks|episodes/i.test(op) : t.vars.uri === target);
  // Liked Songs: Spotify now loads it like a playlist of its own (fetchPlaylist, a spotify:playlist: uri)
  // on the collection page, where it used to be a library query.
  const likedAsList = ([op, t]) => target === 'liked' && /^fetchPlaylist$/i.test(op) && /^spotify:playlist:/.test(String(t.vars.uri || ''));
  let pick = null;
  for (let i = 0; i < 40 && !pick; i++) {
    const all = [...spCur.templates.entries()].reverse();
    pick = all.find(fits) || (i >= 8 ? all.find(likedAsList) : null);
    if (!pick) await spSleep(250);
  }
  if (!pick) return false;
  const [, t] = pick;
  if (likedAsList(pick)) spCur.likedUri = t.vars.uri;
  const own = Math.max(10, Math.min(100, Number(t.vars.limit) || 25));
  const headers = Object.fromEntries(Object.entries(t.headers).filter(([k]) => SP_HEADERS.test(k)));
  let limit = 100, offset = 0, total = Infinity;
  for (let n = 0; n < 300 && offset < total; n++) {
    const vars = { ...t.vars, offset, limit };
    let url = t.url, body = t.body;
    if (body) { try { const b = JSON.parse(body); b.variables = vars; body = JSON.stringify(b); } catch { return false; } }
    else { const u = new URL(url); u.searchParams.set('variables', JSON.stringify(vars)); url = u.toString(); }
    const text = await spWin.webContents.executeJavaScript(`fetch(${JSON.stringify(url)}, ${JSON.stringify({ method: t.method, headers, body: body || undefined, credentials: 'include' })}).then((r) => (r.ok ? r.text() : null)).catch(() => null)`, true).catch(() => null);
    if (!text) { if (limit > own) { limit = own; continue; } break; }
    let json;
    try { json = JSON.parse(text); } catch { break; }
    const got = spTake({ op: t.op, vars, url, headers: t.headers, method: t.method, body }, json);
    const page = spWalk.listPage(json);
    if (page.total != null) total = page.total;
    // How far to go on: the songs this page brought for this list (the answer can hold other, shorter
    // lists whose counts would move it on too little, so pages overlapped).
    const mine = got && t.vars.uri && got.tracks[t.vars.uri] ? got.tracks[t.vars.uri].items.length : 0;
    const step = mine || page.count;
    if (!step) break;
    offset += step;
    await spSleep(250);
  }
  return offset >= total || total === Infinity;
}
const spWantUrl = (want) => (want === 'library' ? 'https://open.spotify.com/' : want === 'liked' ? 'https://open.spotify.com/collection/tracks'
  : `https://open.spotify.com/${want.split(':')[1]}/${want.split(':')[2]}`);
// Reads one page of the web player: 'library' (home page and your library), 'liked', or a list's
// address (spotify:playlist:<id>). One at a time. → whether it was read whole.
const spReading = new Map(); // want → its read (asked for twice: the same one)
function spRead(want) {
  if (spReading.has(want)) return spReading.get(want);
  const job = spLine.then(() => spReadNow(want)).finally(() => spReading.delete(want));
  spReading.set(want, job);
  spLine = job.catch(() => {});
  return job;
}
async function spReadNow(want) {
  // Not signed in: a public playlist or album can still be read (the web player shows those to anyone);
  // your home, library and Liked Songs need you signed in.
  const anon = !spWebOn();
  if (anon && !/^spotify:(playlist|album):/.test(want)) throw new Error('signed-out');
  clearTimeout(spIdle);
  // A fresh hidden window for every read: the one before keeps the pages it loaded in its network
  // log, which fills up after a read or two, and then nothing more can be read from it.
  if (spWin && !spWin.isDestroyed()) { try { spWin.webContents.debugger.detach(); } catch { /* gone */ } spWin.destroy(); }
  spWin = null;
  const w = spReader();
  spCur = { lists: new Map(), tracks: {}, templates: new Map(), last: 0, me: null, ops: [] };
  try {
    await w.loadURL(spWantUrl(want)).catch(() => {});
    await spQuiet(1500, 20000);
    // Sent to Spotify's sign-in page: the sign-in has run out.
    if (anon && /accounts\.spotify\.com|\/login/.test(w.webContents.getURL())) throw new Error('That list isn’t public.');
    if (!anon && (/accounts\.spotify\.com|\/login/.test(w.webContents.getURL()) || !(await spSes().cookies.get({ name: 'sp_dc' })).some((c) => c.value))) {
      const a = accountsRead(); if (a.spotifyWeb) { a.spotifyWeb.expired = true; a.spotifyWeb.on = false; accountsWrite(a); }
      throw new Error('signed-out');
    }
    const ok = await spPageAll(want);
    if (want === 'library') {
      // The home page's lower shelves load as you scroll: scrolled to the bottom a few times.
      // (stops early once a scroll brings nothing new)
      for (let i = 0; i < 5; i++) {
        const had = spCur.lists.size;
        await w.webContents.executeJavaScript(`(() => { for (const e of document.querySelectorAll('main, [data-overlayscrollbars-viewport], .main-view-container__scroll-node, [data-testid="home-page"], div')) if (e.scrollHeight > e.clientHeight + 50) e.scrollTop = e.scrollHeight; scrollTo(0, document.body.scrollHeight); return 1; })()`, true).catch(() => {});
        await spSleep(600);
        await spQuiet(700, 2500);
        if (i >= 1 && spCur.lists.size === had) break;
      }
    }
    // What was read, for checking (Spotify changes its page now and then): spotify-debug.json.
    try {
      fs.writeFileSync(path.join(app.getPath('userData'), 'spotify-debug.json'), JSON.stringify({ at: new Date().toISOString(), want, ok, url: w.webContents.getURL(), token: !!(spWebAuth && Date.now() - spWebAuth.at < 60000),
        ops: spCur.ops, lists: [...spCur.lists.values()].map((l) => `${l.type} ${l.title} | shelf: ${l.shelf || '-'}${l.library ? ' | library' : ''}`),
        tracks: Object.fromEntries(Object.entries(spCur.tracks).map(([k, v]) => [k, `${v.items.filter(Boolean).length}/${v.total}`])) }, null, 1));
    } catch { /* fine */ }
    const tracks = {};
    for (const [uri, v] of Object.entries(spCur.tracks)) {
      const items = v.items.filter(Boolean);
      // (A total smaller than what came is some other count: not this list's.)
      const total = v.total != null && v.total >= items.length ? v.total : null;
      if (items.length) tracks[uri] = { items, total, complete: total != null ? items.length >= total : ((uri === want || uri === spCur.likedUri) && ok) };
    }
    // Liked Songs read as its playlist: kept as Liked Songs (not as a playlist called that).
    if (want === 'liked' && spCur.likedUri && tracks[spCur.likedUri]) {
      tracks.liked = { ...tracks[spCur.likedUri], complete: ok || tracks[spCur.likedUri].complete };
      delete tracks[spCur.likedUri];
      for (const [k, l] of spCur.lists) if (l.uri === spCur.likedUri) spCur.lists.delete(k);
    }
    spTakeReport({ library: want === 'library' && ok && [...spCur.lists.values()].some((l) => l.library), lists: [...spCur.lists.values()], tracks, me: spCur.me });
    return ok;
  } finally {
    spCur = null;
    spIdle = setTimeout(() => { if (spWin && !spWin.isDestroyed()) spWin.destroy(); }, 3 * 60000);
  }
}
async function spWebSignedIn(cookies) {
  const ses = spSes();
  let n = 0;
  for (const c of cookies || []) {
    const domain = String(c.domain || '');
    if (!/(^|\.)spotify\.com$/i.test(domain.replace(/^\./, ''))) continue;
    try {
      await ses.cookies.set({ url: `https://${domain.replace(/^\./, '')}${c.path || '/'}`, name: c.name, value: c.value, domain: domain.startsWith('.') ? domain : undefined,
        path: c.path || '/', secure: c.secure !== false, httpOnly: !!c.httpOnly, expirationDate: c.expirationDate || Math.floor(Date.now() / 1000) + 365 * 86400,
        sameSite: ({ no_restriction: 'no_restriction', lax: 'lax', strict: 'strict' })[c.sameSite] || 'unspecified' });
      n++;
    } catch { /* that one's refused */ }
  }
  if (cookies && !n) return false;
  if (!(await ses.cookies.get({ name: 'sp_dc' })).some((c) => c.value)) return false;
  try { await ses.cookies.flushStore(); } catch { /* kept */ }
  const a = accountsRead();
  a.spotifyWeb = { on: true };
  accountsWrite(a);
  spRead('library').catch(() => {});
  return true;
}
ipcMain.handle('spotify-signin', async (_e, how) => {
  if (how === 'browser') return (await waitForBrowserSignin('spotify', 'https://open.spotify.com/')) || spAccountInfo();
  const ok = await signInWindow({
    partition: SP_PART, title: 'Sign in to Spotify', url: 'https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F',
    ready: async (ses) => ((await ses.cookies.get({ name: 'sp_dc' })).some((c) => c.value) ? true : null),
  });
  if (ok) await spWebSignedIn(null);
  return spAccountInfo();
});
ipcMain.handle('spotify-signout', async () => {
  const a = accountsRead(); delete a.spotifyWeb; accountsWrite(a);
  if (spWin && !spWin.isDestroyed()) spWin.destroy();
  try { await spSes().clearStorageData(); } catch { /* fine */ }
  spWebStore = {}; try { fs.rmSync(spWebFile(), { force: true }); } catch { /* none */ }
  return spAccountInfo();
});

// The Web API, signed in with your own Client ID (PKCE: no secret).
let spAccess = { token: null, exp: 0 };
const spAcc = () => accountsRead().spotify || null;
async function spToken() {
  const a = spAcc();
  if (!a || !a.refresh || !a.clientId) throw new Error('signed-out');
  if (spAccess.token && Date.now() < spAccess.exp - 60000) return spAccess.token;
  const r = await net.fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: spotify.refreshBody(a.clientId, dec(a.refresh)), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (r.status === 400 || r.status === 401) { const all = accountsRead(); delete all.spotify; accountsWrite(all); throw new Error('signed-out'); }
    throw new Error(`Spotify answered ${r.status}.`);
  }
  spAccess = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  if (j.refresh_token) { const rt = await enc(j.refresh_token); const all = accountsRead(); if (all.spotify) { all.spotify.refresh = rt; accountsWrite(all); } }
  return spAccess.token;
}
async function spApi(p, { retry = true } = {}) {
  const url = /^https:\/\//.test(p) ? p : `${spotify.API}/${p}`;
  if (!url.startsWith(spotify.API)) throw new Error('Not a Spotify address.');
  const r = await net.fetch(url, { headers: { Authorization: `Bearer ${await spToken()}` }, signal: AbortSignal.timeout(20000) });
  if (r.status === 401 && retry) { spAccess = { token: null, exp: 0 }; return spApi(p, { retry: false }); }
  if (r.status === 429 && retry) { await new Promise((ok) => setTimeout(ok, Math.min(10, Number(r.headers.get('retry-after')) || 2) * 1000)); return spApi(p, { retry: false }); }
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = (j && j.error && (j.error.message || j.error)) || `Spotify answered ${r.status}.`;
    throw Object.assign(new Error(/premium/i.test(msg) ? 'Spotify only lets Premium accounts use a developer app (your Client ID). ' + msg : String(msg)), { status: r.status });
  }
  return j;
}
// Every page of a list (up to max items).
async function spPaged(first, parse, max = 5000) { return spPagedWith((u) => spApi(u), first, parse, max); }
const spMeta = new Map(); // track link → { title, artist, duration } (to find it on YouTube Music)
const spRemember = (rows) => { for (const t of rows || []) if (t && t.url && !spMeta.has(t.url)) { if (spMeta.size > 30000) spMeta.delete(spMeta.keys().next().value); spMeta.set(t.url, { title: t.title, artist: t.artist, duration: t.duration }); } return rows; };

let spConnect = null; // { server, timer, cancel }
function spStop() {
  if (!spConnect) return;
  clearTimeout(spConnect.timer);
  try { spConnect.server.close(); } catch { /* closed */ }
  spConnect = null;
}
// Signing in: Spotify's page in your browser, back to http://127.0.0.1:47816/callback (the Redirect URI
// you added to your app), then the code is swapped for a sign-in kept encrypted for your Windows account.
ipcMain.handle('spotify-connect', async (_e, clientId) => {
  clientId = String(clientId || '').trim();
  if (!spotify.validClientId(clientId)) throw new Error('That isn’t a Client ID: it’s 32 letters and numbers, from your app’s page on developer.spotify.com.');
  if (spConnect) spConnect.cancel(); // an earlier try still waiting
  const k = spotify.pkce();
  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, spotify.REDIRECT);
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const ok = u.searchParams.get('state') === k.state && u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Nabbit</title><body style="font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:90vh"><p>${ok ? 'Nabbit is connected to Spotify. You can close this tab.' : 'Spotify didn’t connect' + (err ? ` (${String(err).replace(/[<>&"]/g, '')})` : '') + '. Go back to Nabbit and try again.'}</p></body>`);
      showWindow();
      if (ok) resolve(u.searchParams.get('code')); else reject(new Error(err === 'access_denied' ? 'You didn’t allow it on Spotify’s page.' : `Spotify didn’t connect${err ? ` (${err})` : ''}.`));
      setTimeout(spStop, 500);
    });
    server.on('error', (e) => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${spotify.REDIRECT_PORT} is in use by another program, so Spotify can’t come back to Nabbit.` : e.message)));
    server.listen(spotify.REDIRECT_PORT, '127.0.0.1', () => shell.openExternal(spotify.authUrl(clientId, k)));
    spConnect = { server, timer: setTimeout(() => { spStop(); reject(new Error('Not connected: nothing came back from Spotify in 5 minutes.')); }, 5 * 60000),
      cancel: () => { spStop(); reject(new Error('cancelled')); } };
  });
  const r = await net.fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: spotify.tokenBody(clientId, code, k.verifier), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) throw new Error(`Spotify didn’t connect: ${j.error_description || j.error || r.status}. Check that the Redirect URI in your app is exactly ${spotify.REDIRECT}`);
  const all = accountsRead();
  all.spotify = { clientId, refresh: await enc(j.refresh_token) };
  accountsWrite(all);
  spAccess = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  spApiCache = null;
  try {
    const me = await spApi('me');
    const a2 = accountsRead();
    a2.spotify = { ...a2.spotify, id: me.id, name: me.display_name || me.id, avatar: spotify.bestImage(me.images) };
    accountsWrite(a2);
  } catch (e) {
    const a2 = accountsRead(); delete a2.spotify; accountsWrite(a2);
    throw new Error(e.status === 403 ? `Spotify refused: ${e.message} In your app’s settings on developer.spotify.com, add your Spotify account’s email under User Management.` : e.message);
  }
  return spAccountInfo();
});
ipcMain.handle('spotify-cancel', () => { if (spConnect) spConnect.cancel(); return true; });
ipcMain.handle('spotify-disconnect', () => { const all = accountsRead(); delete all.spotify; accountsWrite(all); spAccess = { token: null, exp: 0 }; spApiCache = null; return spAccountInfo(); });
function spAccountInfo() {
  const a = spAcc() || {};
  const w = spWeb();
  const sw = accountsRead().spotifyWeb || {};
  const me = w.me || {};
  return { signedIn: !!a.refresh || !!sw.on, expired: !a.refresh && !!sw.expired, api: !!a.refresh, clientId: a.clientId || '', name: me.name || a.name || null, avatar: me.avatar || a.avatar || null,
    redirect: spotify.REDIRECT, web: { on: !!sw.on, at: w.at || 0, libraryAt: w.libraryAt || 0, lists: Object.keys(w.lists || {}).length, paired: !!(extBridge && extBridge.clients().length) } };
}
ipcMain.handle('spotify-account', () => spAccountInfo());
// Read again now (the tab's Sync button): your home page and library.
ipcMain.handle('spotify-sync', async () => { spApiCache = null; for (const [k, v] of spListMem) spListMem.set(k, { ...v, at: 0 }); let ok = false; try { ok = await spRead('library'); } catch { ok = false; } return { ok, account: spAccountInfo() }; });

let spApiCache = null; // { at, playlists, albums, liked, likedTotal }
async function spApiHome() {
  if (spApiCache && Date.now() - spApiCache.at < 5 * 60000) return spApiCache;
  const me = spAcc() || {};
  const [pl, al, lk] = await Promise.all([
    spPaged('me/playlists?limit=50', (j) => spotify.apiPlaylists(j, me.id), 300).catch((e) => { if (e.message === 'signed-out') throw e; console.warn('Spotify playlists:', e.message); return { items: [] }; }),
    spPaged('me/albums?limit=50', spotify.apiAlbums, 300).catch((e) => { if (e.message === 'signed-out') throw e; console.warn('Spotify albums:', e.message); return { items: [] }; }),
    spApi('me/tracks?limit=50').then((j) => ({ items: spotify.savedTracks(j), total: j.total })).catch((e) => { if (e.message === 'signed-out') throw e; console.warn('Spotify liked:', e.message); return { items: [] }; }),
  ]);
  spApiCache = { at: Date.now(), connected: true, playlists: pl.items, albums: al.items, liked: spRemember(lk.items), likedTotal: lk.total || null };
  for (const a of al.items) if (a.songs) spRemember(a.songs);
  return spApiCache;
}
ipcMain.handle('spotify-home', async () => {
  const acc = spAccountInfo();
  if (!acc.signedIn) throw new Error('signed-out');
  let api = acc.api ? await spApiHome() : null;
  // The first time, read now; after that, what was read last, and again in the background when it's
  // a few hours old (your mixes change every day).
  let w = spWeb();
  if (acc.web.on && !w.libraryAt) { try { await spRead('library'); } catch (e) { if (e.message === 'signed-out' && !acc.api) throw e; } w = spWeb(); }
  else if (acc.web.on && Date.now() - w.libraryAt > 6 * 3600 * 1000) spRead('library').catch(() => {});
  for (const v of Object.values((w.tracks) || {})) spRemember(v.items);
  // Signed in on the web, but its page brought no library (Spotify changes its page now and then): the
  // same through the Web API with the web player's token. (A read first, if there's no token yet.)
  if (!api && acc.web.on && !(w.lists && Object.keys(w.lists).length)) {
    if (!spWebAuth || Date.now() - spWebAuth.at > 40 * 60000) await spRead('library').catch(() => {});
    api = await spTokenHome().catch(() => null);
  }
  const sections = spotify.homeSections(api, w);
  setTimeout(() => spPrefetch(sections).catch(() => {}), 1500);
  return { account: spAccountInfo(), sections };
});
// A playlist's, album's or Liked Songs' songs: the Web API (your own playlists; Spotify doesn't give
// apps other people's), the web player's reading of it, else its public page (embed).
async function spEmbed(ref) {
  const html = await slskInputDeps.fetchText(`https://open.spotify.com/embed/${ref.type}/${ref.id}`);
  const m = drm.parseSpotify(html, ref.type);
  return (m.tracks || []).map((t) => {
    const artists = String(t.artists || t.artist || '').split(/,\s*/).filter(Boolean);
    return { url: t.id ? spotify.urlOf('track', t.id) : `https://open.spotify.com/search/${encodeURIComponent(`${artists[0] || ''} ${t.title}`.trim())}`,
      title: t.title, artist: artists.join(', '), artistLinks: artists.map((name) => ({ name })), album: ref.type === 'album' ? m.title : null,
      thumbnail: ref.type === 'album' ? m.thumbnail : null, duration: t.duration };
  });
}
// Searching Spotify (the Spotify tab's search box): songs, albums and playlists, through the Web API
// (Spotify only lets apps search with a sign-in of their own: connect it with your Client ID). Songs
// play from your own copy, else the same song from YouTube Music, as everywhere else.
ipcMain.handle('spotify-search', async (_e, q) => {
  const query = String(q || '').trim().slice(0, 200);
  if (!query) return { sections: [] };
  const acc = spAccountInfo();
  if (!acc.api) throw new Error('Searching Spotify needs its Web API: add your own Client ID in the Spotify tab’s settings (“Optional: your own Client ID”). Until then, search YouTube Music.');
  const j = await spApi(`search?${new URLSearchParams({ q: query, type: 'track,album,playlist', limit: '20' })}`);
  const r = spotify.searchSections(j, (spAcc() || {}).id);
  for (const sec of r.sections) if (sec.kind === 'songs') spRemember(sec.items);
  return r;
});
// (a list read before Nabbit kept songs' explicit mark counts as old: read again, once)
const spFresh = (v, ms) => !!(v && v.complete && v.ex && Date.now() - (v.at || 0) < ms);
// Opening a list: what was read before shows straight away (and is read again in the background when
// it's over ten minutes old: the window's told if it changed), so only the first open of a list waits.
const spListMem = new Map(); // url → { at, items }
const spListBusy = new Map();
function spListRefresh(url) {
  if (spListBusy.has(url)) return spListBusy.get(url);
  const p = spTracks(url).then((items) => {
    const had = spListMem.get(url);
    spListMem.set(url, { at: Date.now(), items });
    if (spListMem.size > 200) spListMem.delete(spListMem.keys().next().value);
    const same = had && had.items.length === items.length && had.items.every((x, i) => x.url === items[i].url);
    if (had && !same && win && !win.isDestroyed()) win.webContents.send('spotify-tracks-updated', { url, items });
    return items;
  }).finally(() => spListBusy.delete(url));
  spListBusy.set(url, p);
  return p;
}
function spListStale(url) {
  // What the web player read before counts too (kept between runs), however old.
  const ref = spotify.parseRef(url);
  if (!ref) return null;
  const key = ref.type === 'liked' ? 'liked' : `spotify:${ref.type}:${ref.id}`;
  const w = (spWeb().tracks || {})[key];
  return w && w.items && w.items.length ? { at: w.at || 0, items: spRemember(w.items) } : null;
}
ipcMain.handle('spotify-tracks', async (_e, url) => {
  const mem = spListMem.get(url) || spListStale(url);
  if (mem && Date.now() - mem.at < 10 * 60000) return mem.items;
  if (mem) { if (!spListMem.has(url)) spListMem.set(url, mem); spListRefresh(url).catch(() => {}); return mem.items; }
  return spListRefresh(url);
});
// Your first few playlists read ahead, in the background, so they open at once (through the Web API
// only: never the slower page reading).
async function spPrefetch(sections) {
  if (!(spAccountInfo().api || (spWebAuth && Date.now() - spWebAuth.at < 40 * 60000))) return;
  const urls = [];
  for (const sec of sections || []) for (const it of sec.items || []) if (it && /open\.spotify\.com\/(playlist|album)\//.test(it.url || '') && !urls.includes(it.url)) urls.push(it.url);
  for (const u of urls.slice(0, 8)) { if (spListMem.has(u)) continue; await spListRefresh(u).catch(() => {}); await new Promise((r) => setTimeout(r, 400)); }
}
// (Also for Spotify links in the Music Downloader: every song, not just the first 100 its public page lists.)
async function spTracks(url) {
  const ref = spotify.parseRef(url);
  if (!ref) throw new Error('Not a Spotify list.');
  const acc = spAccountInfo();
  const web = () => spWeb().tracks || {};
  const key = ref.type === 'liked' ? 'liked' : `spotify:${ref.type}:${ref.id}`;
  if (ref.type === 'liked') {
    // What went wrong on each way of reading them: said (and written to video-log.txt) when none worked.
    const why = [];
    if (acc.api) { try { return spRemember((await spPaged('me/tracks?limit=50', spotify.savedTracks, 10000)).items); } catch (e) { if (e.message === 'signed-out') throw e; why.push(`Web API: ${e.message}`); console.warn('Spotify liked:', e.message); } }
    if (acc.web.on && !spFresh(web().liked, 1800000)) await spRead('liked').catch((e) => { why.push(`web player: ${e.message}`); });
    const got = (web().liked && web().liked.items) || [];
    // The page brought nothing (or not all of them): through the Web API with the web player's token.
    if (acc.web.on && (!got.length || (web().liked.total && got.length < web().liked.total))) {
      try { const r = await spWebPaged('me/tracks?limit=50', spotify.savedTracks, 10000); if (r.items.length > got.length) return spRemember(r.items); } catch (e) { why.push(`web player's token: ${e.message}`); console.warn('Spotify liked (web player token):', e.message); }
    }
    if (!got.length) {
      // Nothing: said why (Liked Songs are private: they need you signed in to Spotify in Nabbit).
      if (!acc.web.on && !acc.api) throw new Error('Liked Songs need you signed in to Spotify in Nabbit: Spotify tab → Sign in.');
      if (/signed-out/.test(why.join(' '))) throw new Error('Your Spotify sign-in has run out: sign in again on the Spotify tab.');
      videoLog(`Spotify: Liked Songs couldn't be read\n${why.join('\n') || 'the web player showed none'}`);
      throw new Error(`Spotify didn't send your Liked Songs${why.length ? ` (${why[why.length - 1]})` : ''}. Try Sync now on the Spotify tab.`);
    }
    return spRemember(got);
  }
  if (ref.type === 'album') {
    const kept = spApiCache && spApiCache.albums.find((a) => a.url === spotify.urlOf('album', ref.id));
    if (kept && kept.songs) return kept.songs;
    if (acc.api) {
      try {
        const a = await spApi(`albums/${ref.id}`);
        const more = a.tracks && a.tracks.next ? (await spPaged(a.tracks.next, (j) => spotify.albumTracks(j, { name: a.name, images: a.images }), 1000)).items : [];
        return spRemember([...spotify.albumTracks(a.tracks, { name: a.name, images: a.images }), ...more]);
      } catch (e) { if (e.message === 'signed-out') throw e; }
    }
    if (acc.web.on && !spFresh(web()[key], 86400000)) await spRead(key).catch(() => {});
    if (web()[key] && web()[key].items.length) return spRemember(web()[key].items);
    let em = [];
    try { em = await spEmbed(ref); } catch { em = []; }
    if (em.length >= 95) {
      if (!acc.web.on) await spRead(key).catch(() => {});
      if (web()[key] && web()[key].items.length > em.length) return spRemember(web()[key].items);
      const viaToken = await spWebTokenTracks(ref);
      if (viaToken.length > em.length) return spRemember(viaToken);
    }
    return spRemember(em.length ? em : (web()[key] && web()[key].items) || []);
  }
  // A playlist.
  if (acc.api) {
    try {
      const r = await spPaged(`playlists/${ref.id}/items?limit=100`, spotify.playlistItems, 10000);
      if (r.items.length) return spRemember(r.items);
    } catch (e) { if (e.message === 'signed-out') throw e; /* not yours: Spotify doesn't give its songs to apps */ }
  }
  // Read from the web player (whole, the way you'd see it); a mix again when it's half a day old.
  // With the web player's token still fresh, its Web API first: much quicker than loading the page.
  if (acc.web.on) {
    if (!spFresh(web()[key], spotify.isSpotifyMade(ref.id) ? 12 * 3600000 : 3600000)) {
      const viaToken = await spWebTokenTracks(ref).catch(() => []);
      if (viaToken.length) return spRemember(viaToken);
      await spRead(key).catch(() => {});
    }
    if (web()[key] && web()[key].items.length) return spRemember(web()[key].items);
  }
  let embed = [];
  try { embed = await spEmbed(ref); } catch { embed = []; }
  // The public page lists 100 at most: a longer playlist is read from the web player (no sign-in needed
  // for a public one), and if its page didn't bring the list, through the Web API with its token.
  if (embed.length >= 95) {
    if (!acc.web.on) await spRead(key).catch((e) => console.warn('Spotify (not signed in):', e.message));
    if (web()[key] && web()[key].items.length > embed.length) return spRemember(web()[key].items);
    const viaToken = await spWebTokenTracks(ref);
    if (viaToken.length > embed.length) return spRemember(viaToken);
  }
  return spRemember(embed.length ? embed : ((web()[key] && web()[key].items) || []));
}

// Playing a Spotify song: the same song from YouTube Music (your own copy plays first, in Player mode).
const isSpotifyUrl = (u) => /^https:\/\/open\.spotify\.com\//.test(String(u || ''));
let spMatches = null, spMatchSave = null;
function spMatchesRead() { if (!spMatches) { try { spMatches = new Map(Object.entries(JSON.parse(fs.readFileSync(spMatchFile(), 'utf8')) || {})); } catch { spMatches = new Map(); } } return spMatches; }
function spMatchKeep(url, row) {
  const m = spMatchesRead();
  m.set(url, row);
  while (m.size > 20000) m.delete(m.keys().next().value);
  clearTimeout(spMatchSave);
  spMatchSave = setTimeout(() => { try { fs.writeFileSync(spMatchFile(), JSON.stringify(Object.fromEntries(m))); } catch { /* not kept */ } }, 3000);
}
const spMissed = new Map(); // link → when (not looked for again for an hour)
async function spSwap(url, meta = {}) {
  if (drmSwap.has(url)) return drmSwap.get(url);
  const kept = spMatchesRead().get(url);
  if (kept) { const s = { ...kept, why: 'spotify' }; drmSwap.set(url, s); return s; }
  if (spMissed.has(url) && Date.now() - spMissed.get(url) < 3600000) return null;
  const m = meta && meta.title ? meta : spMeta.get(url) || {};
  if (!m.title) return null;
  const artist = String(m.artist || '').split(/\s*,\s*/)[0] || null;
  const row = await findSong({ kind: 'track', title: m.title, artist, duration: Number(m.duration) || null });
  if (!row) { spMissed.set(url, Date.now()); return null; }
  spMatchKeep(url, row);
  const s = { ...row, why: 'spotify' };
  drmSwap.set(url, s);
  return s;
}

// ---------- Related (Player → beside the song: YouTube Music's Related tab, for any song) ----------
// A YouTube song as it is; anything else (your files, SoundCloud, your server) found on YouTube Music by
// artist and title first. → { sections, matched: { title, artist } | null, notFound }
const relatedCache = new Map();
// Samples (Player → Samples, samples-ui.js): what the song samples and what samples it, from
// MusicBrainz (downloader/musicbrainz.js). MusicBrainz asks for one request a second and a User-Agent
// that says who's asking; answers are kept two weeks (userData/mb-samples.json).
// (mbGet: the shared MusicBrainz fetch, one request a second.)
const MB_TTL = 14 * 864e5;
let mbCache = null, mbSaveT = null;
const mbFile = () => path.join(app.getPath('userData'), 'mb-samples.json');
function mbCacheGet(k) {
  if (!mbCache) { try { mbCache = JSON.parse(fs.readFileSync(mbFile(), 'utf8')); } catch { mbCache = {}; } }
  const v = mbCache[k];
  return v && Date.now() - v.at < MB_TTL ? v.r : null;
}
function mbCacheSet(k, r) {
  mbCacheGet('');
  mbCache[k] = { at: Date.now(), r };
  const keys = Object.keys(mbCache);
  if (keys.length > 3000) for (const x of keys.sort((a, b) => mbCache[a].at - mbCache[b].at).slice(0, keys.length - 3000)) delete mbCache[x];
  clearTimeout(mbSaveT);
  mbSaveT = setTimeout(() => fs.promises.writeFile(mbFile(), JSON.stringify(mbCache)).catch(() => {}), 1500);
}
ipcMain.handle('mb-samples', async (_e, song = {}, fresh = false) => {
  const title = String(song.title || '').trim(), artist = String(song.artist || '').trim();
  let ids = [];
  // Your file may say which recording it is (MusicBrainz Picard and others tag it).
  const p = typeof song.path === 'string' && song.path && path.isAbsolute(song.path) ? song.path : '';
  if (p && fs.existsSync(p)) {
    const j = await probeJson(p).catch(() => null);
    const tags = { ...((j && j.format && j.format.tags) || {}) };
    for (const st of (j && j.streams) || []) Object.assign(tags, st.tags || {});
    const id = mbz.idFromTags(tags);
    if (id) ids = [id];
  }
  if (!ids.length && !title) throw new Error('This song has no title to look up.');
  const key = ids.length ? `id:${ids[0]}` : `q:${mbz.norm(artist)}|${mbz.norm(title)}|${Math.round((Number(song.duration) || 0) / 30)}`;
  if (!fresh) { const hit = mbCacheGet(key); if (hit) return hit; }
  let found = [];
  if (ids.length) found = [{ id: ids[0], title, artist }];
  else found = mbz.pickRecordings(await mbGet(mbz.searchUrl(artist, title)), { artist, title, duration: song.duration }, 3);
  if (!found.length) { const r = { found: false, samples: [], sampledBy: [] }; mbCacheSet(key, r); return r; }
  const parts = [];
  for (const f of found) { const j = await mbGet(mbz.lookupUrl(f.id)).catch(() => null); if (j) parts.push(mbz.sampleRels(j)); }
  const r = { found: true, recording: { id: found[0].id, title: found[0].title, artist: found[0].artist, url: `https://musicbrainz.org/recording/${found[0].id}` }, ...mbz.mergeRels(parts) };
  // Related recordings and releases come without their artists: one search by ID fills them in.
  for (const kind of ['recording', 'release']) {
    const need = [...r.samples, ...r.sampledBy].filter((x) => x.kind === kind && (!x.artist || !x.year));
    for (let i = 0; i < need.length && i < 50; i += 25) {
      const chunk = need.slice(i, i + 25);
      try { mbz.fillFrom(chunk, await mbGet(mbz.idsUrl(kind, chunk.map((x) => x.id)))); } catch { /* without */ }
    }
  }
  mbCacheSet(key, r);
  return r;
});

ipcMain.handle('ytm-related', (_e, song = {}) => ytmRelated(song));
async function ytmRelated(song = {}) {
  let vid = ytVideoId(song.url), matched = null;
  const key = vid || `${String(song.artist || '').toLowerCase()}|${String(song.title || '').toLowerCase()}`;
  if (relatedCache.has(key)) return relatedCache.get(key);
  const kept = ytmRelatedCache.get(key);
  if (kept.hit && kept.value) return kept.value;
  const job = (async () => {
    if (!vid) {
      if (!song.title) return { sections: [], notFound: true };
      const row = await findOnYtm({ kind: 'track', title: String(song.title), artist: song.artist ? String(song.artist) : null, duration: Number(song.duration) || null }).catch(() => null);
      vid = row ? ytVideoId(row.url) : null;
      if (!vid) return { sections: [], notFound: true };
      matched = { title: row.title, artist: row.artist };
    }
    const nx = ytmusic.nextRequest(vid);
    const r1 = await net.fetch(nx.url, { ...nx.init, signal: AbortSignal.timeout(15000) });
    if (!r1.ok) throw new Error(`YouTube Music answered ${r1.status}.`);
    const id = ytmusic.relatedBrowseId(await r1.json());
    if (!id) return { sections: [], matched };
    const br = ytmusic.browseRequest(id);
    const r2 = await net.fetch(br.url, { ...br.init, signal: AbortSignal.timeout(15000) });
    if (!r2.ok) throw new Error(`YouTube Music answered ${r2.status}.`);
    return { sections: ytmusic.parseRelated(await r2.json()), matched, videoId: vid };
  })();
  relatedCache.set(key, job);
  try { const out = await job; relatedCache.set(key, out); if (relatedCache.size > 100) relatedCache.delete(relatedCache.keys().next().value); ytmRelatedCache.set(key, out); return out; } catch (e) { relatedCache.delete(key); throw e; }
}

// ---------- AI music (src/ai-tags.js) ----------
// Zoundhub's public list of artists with signs of AI-made music (zoundhub.com, which grew out of Soul
// Over AI): fetched once a day into <userData>/ai-artists.json as names (and their Zoundhub score), so
// songs by them get an "AI" tag. A list of signals, not proof: Settings says so, and "Not AI" overrides it.
const AI_URL = 'https://zoundhub.com/data/artists-all.json';
const aiFile = () => path.join(app.getPath('userData'), 'ai-artists.json');
let aiList = null, aiBusy = null;
function aiRead() {
  if (!aiList) { try { aiList = JSON.parse(fs.readFileSync(aiFile(), 'utf8')); } catch { aiList = { at: 0, artists: [] }; } }
  return aiList;
}
async function aiFetch() {
  if (aiBusy) return aiBusy;
  aiBusy = (async () => {
    const r = await net.fetch(AI_URL, { headers: { 'User-Agent': `Nabbit/${app.getVersion()}` }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`Zoundhub answered ${r.status}`);
    const j = await r.json();
    const rows = (Array.isArray(j && j.artists) ? j.artists : []).filter((a) => a && typeof a.name === 'string' && a.name.trim())
      .map((a) => ({ name: a.name.trim().slice(0, 120), slug: typeof a.slug === 'string' ? a.slug.slice(0, 120) : '', score: Number(a.sh_score) || 0, rating: Number(a.rating) || 0 }));
    if (!rows.length) throw new Error('Zoundhub sent an empty list');
    aiList = { at: Date.now(), artists: rows };
    try { fs.writeFileSync(aiFile(), JSON.stringify(aiList)); } catch { /* kept in memory */ }
    send('ai-list-changed');
    return aiList;
  })().finally(() => { aiBusy = null; });
  return aiBusy;
}
const aiStale = () => Date.now() - (aiRead().at || 0) > 24 * 3600e3;
ipcMain.handle('ai-list', async (_e, o = {}) => {
  if (o.refresh || (aiStale() && !aiRead().artists.length)) { try { await aiFetch(); } catch (e) { if (o.refresh) throw e; } }
  else if (aiStale()) aiFetch().catch((e) => console.warn('AI list:', e.message)); // (in the background: the one kept is used meanwhile)
  const L = aiRead();
  return { at: L.at || 0, artists: L.artists || [] };
});

// ---------- Song radio (Player: when the queue runs out, "Keep going") ----------
// YouTube Music's radio from a song: a streamed one by its id, any other found there by name first.
// → { items: [streamed songs], seed } (items empty when it isn't on YouTube Music).
const radioCache = new Map();
// What it asked and got, in userData\radio-log.txt (kept short).
function radioLog(line) {
  try {
    const f = path.join(app.getPath('userData'), 'radio-log.txt');
    let old = '';
    try { old = fs.readFileSync(f, 'utf8'); } catch { /* new */ }
    fs.writeFileSync(f, `${old}${new Date().toISOString()} ${line}\n`.split('\n').slice(-200).join('\n'));
  } catch { /* not kept */ }
}
ipcMain.handle('ytm-radio', async (_e, song = {}) => {
  try {
    const out = await radioFor(song);
    radioLog(`"${String(song.title || '').slice(0, 80)}" ${song.url ? 'by link' : 'by name'} → ${out.items.length} songs${out.seed ? ` (from ${out.seed})` : ' (not found on YouTube Music)'}`);
    return out;
  } catch (e) { radioLog(`"${String(song.title || '').slice(0, 80)}" failed: ${e.message}`); throw e; }
});
async function radioFor(song) {
  let vid = ytVideoId(song.url);
  if (!vid) {
    if (!song.title) return { items: [] };
    const row = await findOnYtm({ kind: 'track', title: String(song.title), artist: song.artist ? String(song.artist) : null, duration: Number(song.duration) || null }).catch(() => null);
    vid = row ? ytVideoId(row.url) : null;
    if (!vid) return { items: [] };
  }
  const kept = radioCache.get(vid);
  if (kept && Date.now() - kept.at < 30 * 60e3) return kept.out;
  const rq = ytmusic.radioRequest(vid);
  const r = await net.fetch(rq.url, { ...rq.init, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`YouTube Music answered ${r.status}.`);
  const out = { items: ytmusic.parseRadio(await r.json(), vid).slice(0, 50), seed: vid };
  // Nothing in the answer: kept for a moment only (it may have been a hiccup).
  if (out.items.length) radioCache.set(vid, { at: Date.now(), out });
  if (radioCache.size > 50) radioCache.delete(radioCache.keys().next().value);
  return out;
}

// ---------- Comments (Player → beside the song; read only) ----------
// The song's comments: SoundCloud's first, else YouTube's (a YouTube song as it is, anything else
// found on YouTube Music first).
// An audio track's comments are usually off, so its music video (YouTube Music's Song / Video switch)
// is tried first. SoundCloud's are looked for before YouTube's (timed: each at a moment in the track). { token } → the
// next page (or a comment's replies, or another sort; "sc:…" a SoundCloud page).
// → { source, videoId?, comments, next, total?, sorts? } or { disabled, message } or { notFound }.
const ytcomments = require('./downloader/ytcomments');
const commentsFirst = new Map();
async function ytJson(req) {
  const r = await net.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`YouTube answered ${r.status}.`);
  return r.json();
}
// SoundCloud's comments for the song (its own, for a SoundCloud song; else found by artist and title).
// → { source: 'soundcloud', trackUrl, trackDuration, comments, next } or null.
async function scComments(arg) {
  let track = null;
  if (isSoundCloud(arg.url)) {
    const t = await soundcloudJson((id) => soundcloud.resolveUrl(String(arg.url).split('?')[0], id)).catch(() => null);
    if (t && t.kind === 'track') track = { id: t.id, url: t.permalink_url, duration: Math.round((t.full_duration || t.duration || 0) / 1000) || null };
  }
  if (!track && arg.title) {
    const split = better.splitTitle(String(arg.title), arg.artist || null);
    const rows = await soundcloudSearch(`${split.artist ? `${split.artist} ` : ''}${split.title}`, 'songs').catch(() => []);
    const row = better.pickMatch(rows, { kind: 'track', title: String(arg.title), artist: arg.artist ? String(arg.artist) : null });
    if (row && row.id) track = { id: row.id, url: row.url, duration: row.duration || null };
  }
  if (!track) return null;
  const page = soundcloud.parseComments(await soundcloudJson((id) => soundcloud.commentsUrl(track.id, id)));
  return page.comments.length ? { source: 'soundcloud', trackUrl: track.url, trackDuration: track.duration, ...page } : null;
}
ipcMain.handle('yt-comments', async (_e, arg = {}) => {
  if (arg.token && String(arg.token).startsWith('sc:')) {
    const href = String(arg.token).slice(3);
    const json = await soundcloudJson((id) => { const u = soundcloud.nextCommentsUrl(href, id); if (!u) throw new Error('Not a SoundCloud comments page.'); return u; });
    return { source: 'soundcloud', ...soundcloud.parseComments(json) };
  }
  if (arg.token) return ytcomments.parsePage(await ytJson(ytcomments.nextRequest({ continuation: String(arg.token) })));
  const key = `${String(arg.url || '')}|${String(arg.artist || '').toLowerCase()}|${String(arg.title || '').toLowerCase()}`;
  const hit = commentsFirst.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.out;
  // SoundCloud first; fewer than 8 there (or not on SoundCloud): YouTube's — unless YouTube has
  // none, then SoundCloud's few after all.
  let out = await scComments(arg).catch((e) => { console.warn('SoundCloud comments:', e.message); return null; });
  if (!out || out.comments.length < 8) {
    let yt = null;
    try { yt = await ytCommentsFirst(arg); } catch (e) { if (!out) throw e; }
    if (!out || (yt && yt.comments && yt.comments.length)) out = yt;
  }
  commentsFirst.set(key, { at: Date.now(), out });
  if (commentsFirst.size > 60) commentsFirst.delete(commentsFirst.keys().next().value);
  return out;
});
async function ytCommentsFirst(arg) {
  let vid = ytVideoId(arg.url);
  if (!vid) {
    if (!arg.title) return { notFound: true };
    const row = await findOnYtm({ kind: 'track', title: String(arg.title), artist: arg.artist ? String(arg.artist) : null, duration: Number(arg.duration) || null }).catch(() => null);
    vid = row ? ytVideoId(row.url) : null;
    if (!vid) return { notFound: true };
  }
  let tries = [vid];
  try {
    const mv = ytcomments.musicVideoFor(await ytJson(ytmusic.nextRequest(vid)), vid);
    if (mv.videoId && mv.videoId !== vid) tries = mv.isAudioTrack ? [mv.videoId, vid] : [vid, mv.videoId];
  } catch { /* just this one */ }
  let out = null;
  for (const id of tries) {
    const first = ytcomments.firstToken(await ytJson(ytcomments.nextRequest({ videoId: id })));
    if (!first.token) { out = out || { disabled: true, message: first.message, videoId: id }; continue; }
    out = { source: 'youtube', videoId: id, ...ytcomments.parsePage(await ytJson(ytcomments.nextRequest({ continuation: first.token, videoId: id }))) };
    if (out.comments.length) break;
  }
  return out;
}

// A SoundCloud track that's DRM-protected (SoundCloud Go+ only) → the same song on YouTube Music.
ipcMain.handle('mu-find-ytm', async (_e, want = {}) => {
  try { return await (want.ytmOnly ? (w) => findOnYtm(w).then(ytmRow) : findSong)({ kind: want.kind === 'album' ? 'album' : 'track', title: want.title, artist: want.artist, duration: Number(want.duration) || null, count: Number(want.count) || null }, { soundcloud: want.soundcloud !== false }); } catch (e) {
    console.warn('YouTube Music lookup failed:', e.message);
    return null;
  }
});

// A SoundCloud song / album → the same release on YouTube Music, when it has better audio.
// → { url, title, artist, kind, thumbnail, artistLinks, duration, yt: quality, sc: quality } or null.
// Runs beside the normal lookup (its own yt-dlp processes), so it never holds up the card.
const betterCache = new Map();
ipcMain.handle('mu-better', async (_e, req) => {
  if (readSettings().ytmCompare === false) return null;
  if (!req || typeof req.url !== 'string' || !/^https?:\/\/(?:[\w-]+\.)?soundcloud\.com\//i.test(req.url)) return null;
  const kind = req.kind === 'album' ? 'album' : 'track';
  const key = `${kind}|${req.url}`;
  if (betterCache.has(key)) return betterCache.get(key);
  const lookup = async (url, extra = []) => {
    const fast = /youtube\.com|youtu\.be/i.test(url) ? ['--extractor-args', 'youtube:skip=hls,dash,translated_subs'] : [];
    return ytDlpJson(url, ['--no-playlist', ...fast, ...extra], 45000, { shared: false });
  };
  try {
    // SoundCloud's side: the track itself, or an album's first track.
    const scUrl = kind === 'track' ? req.url : (typeof req.firstUrl === 'string' && /^https:\/\//.test(req.firstUrl) ? req.firstUrl : null);
    const scJson = scUrl ? await lookup(scUrl) : null;
    const sc = scJson ? better.bestAudio(scJson) : null;
    if (sc && sc.original) { betterCache.set(key, null); return null; } // the artist's own file: nothing beats it
    const row = await findOnYtm({ kind, title: String(req.title || (scJson && scJson.title) || ''), artist: req.artist || (scJson && (scJson.artist || scJson.uploader)) || null,
      duration: kind === 'track' ? (scJson && scJson.duration) || req.duration || null : null, count: req.count || null });
    if (!row) { betterCache.set(key, null); return null; }
    // YouTube Music's side: the song, or the album's first track.
    let ytUrl = row.url;
    if (kind === 'album') {
      const list = await ytDlpJson(row.url, ['--flat-playlist', '--playlist-end', '1'], 45000, { shared: false });
      const first = (list.entries || []).find(Boolean);
      ytUrl = first && (first.url || (first.id && `https://music.youtube.com/watch?v=${first.id}`));
      if (!ytUrl) return null;
    }
    const yt = better.bestAudio(await lookup(ytUrl), { preferOpus: true });
    const out = better.isBetter(sc, yt)
      ? { url: row.url, title: row.title, artist: row.artist, kind: row.kind, thumbnail: row.thumbnail, artistLinks: row.artistLinks || [], albumUrl: row.albumUrl || null, year: row.year || null, duration: row.duration || null, yt, sc }
      : null;
    betterCache.set(key, out);
    return out;
  } catch (e) {
    console.warn('YouTube Music comparison failed:', e.message);
    return null;
  }
});

// An album's source audio (its first track's audio streams), to show what a conversion starts from.
const sourceCache = new Map();
ipcMain.handle('mu-source', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\/\S+$/i.test(url)) return null;
  if (sourceCache.has(url)) return sourceCache.get(url);
  try {
    const fast = /youtube\.com|youtu\.be/i.test(url) ? ['--extractor-args', 'youtube:skip=hls,dash,translated_subs'] : [];
    const json = await ytDlpJson(url, ['--no-playlist', ...fast], 45000, { shared: false });
    const audio = Formats.parseFormats(json).audio.map(({ id, ext, codec, original, asr, kbps }) => ({ id, ext, codec, original, asr, kbps }));
    sourceCache.set(url, audio);
    return audio;
  } catch (e) {
    console.warn('Album source lookup failed:', e.message);
    return null;
  }
});

ipcMain.handle('dl-info-cancel', () => {
  const c = infoChildren.get('video'); // (the video downloader's own lookup only)
  if (c) c.kill();
});

// ---------- Trimmer ----------
// Tracks, length, frame rate (ffprobe).
function probeMedia(file) {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, maxBuffer: 32 << 20 }, (err, out) => {
      if (err) return reject(new Error("Couldn't read this file. Is it a video or audio file?"));
      try { resolve(trimmer.parseProbe(JSON.parse(out))); } catch (e) { reject(e); }
    });
  });
}
const trimKids = new Map(); // kind → running child (a new file stops the old file's lookups)
function trimRun(kind, bin, args, { binary = false } = {}) {
  const old = trimKids.get(kind);
  if (old) old.kill();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    trimKids.set(kind, child);
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (trimKids.get(kind) === child) trimKids.delete(kind);
      if (child.killed) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error(err.trim().split(/\r?\n/).pop() || `exit ${code}`));
      const buf = Buffer.concat(out);
      resolve(binary ? buf : buf.toString());
    });
  });
}
const trimFile = (f) => { if (typeof f !== 'string' || !isFile(f)) throw new Error('File not found.'); return f; };
ipcMain.handle('trim-probe', async (_e, file) => probeMedia(trimFile(file)));
// Keyframe times of the video: read from the packet flags (fast: nothing is decoded).
ipcMain.handle('trim-keyframes', async (_e, file) => {
  const text = await trimRun('kf', FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', trimFile(file)]);
  return trimmer.parseKeyframes(text);
});
// The first audio track as `bins` peak levels, for the timeline.
ipcMain.handle('trim-waveform', async (_e, file, bins = 1200) => {
  const n = Math.max(100, Math.min(8000, Number(bins) || 1200));
  const buf = await trimRun('wave', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', trimFile(file), '-map', '0:a:0', '-ac', '1', '-ar', '2000', '-f', 's16le', '-'], { binary: true });
  return trimmer.peaks(buf, n);
});
// The first audio track as mono 16-bit samples, for scrubbing on the timeline (the renderer plays
// small overlapping "grains" from it). Lower sample rate for long files; none past 2 hours.
ipcMain.handle('trim-scrub-audio', async (_e, file) => {
  const f = trimFile(file);
  const { duration, tracks } = await probeMedia(f);
  if (!tracks.some((t) => t.type === 'audio') || !duration || duration > 7200) return null;
  const rate = duration <= 1800 ? 22050 : 11025;
  const data = await trimRun('scrub', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', f, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { binary: true });
  return { rate, data };
});
// ---------- Audio Tools: key & BPM ----------
// The audio as mono 32-bit float at 22,050 Hz (enough for key and tempo), at most 10 minutes from the
// middle of long files, analysed by analyzer.js in a worker thread so the app stays responsive.
// With drops: also where the song's drops are (drop-detect.js: the kick and bass back after a breakdown),
// on the tempo's beat grid.
let analyzerSrc = null, dropSrc = null;
function runAnalyzer(samples, rate, { drops = false } = {}) {
  if (!analyzerSrc) analyzerSrc = fs.readFileSync(path.join(__dirname, 'analyzer.js'), 'utf8');
  if (drops && !dropSrc) dropSrc = fs.readFileSync(path.join(__dirname, 'drop-detect.js'), 'utf8');
  const { Worker } = require('worker_threads');
  const mod = (src) => `(function () { const module = { exports: {} }; ${src}\n; return module.exports; })()`;
  return new Promise((resolve, reject) => {
    const w = new Worker(`const A = ${mod(analyzerSrc)};
const Dd = ${drops ? mod(dropSrc) : 'null'};
const { parentPort, workerData } = require('worker_threads');
const x = new Float32Array(workerData.buf), r = A.analyze(x, workerData.rate);
if (Dd) { try { const t = r.tempo || {}; r.drops = Dd.findDrops(x, workerData.rate, t.bpm || 0, t.offset || 0); } catch { r.drops = []; } }
parentPort.postMessage(r);`, { eval: true, workerData: { buf: samples.buffer, rate }, transferList: [samples.buffer] });
    w.once('message', (r) => { resolve(r); w.terminate(); });
    w.once('error', reject);
  });
}
ipcMain.handle('ed-analyze', async (_e, file) => {
  const f = trimFile(file);
  const { duration, tracks } = await probeMedia(f);
  if (!tracks.some((t) => t.type === 'audio')) throw new Error('This file has no audio.');
  const span = 600;
  const start = duration > span ? Math.max(0, (duration - span) / 2) : 0;
  const raw = await trimRun('ed', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', ...(start ? ['-ss', String(start)] : []), '-i', f,
    '-t', String(span), '-map', '0:a:0', '-ac', '1', '-ar', '22050', '-f', 'f32le', '-'], { binary: true });
  const samples = new Float32Array(raw.length >> 2);
  Buffer.from(samples.buffer).set(raw.subarray(0, samples.length * 4));
  if (samples.length < 22050 * 4) throw new Error('This is too short to tell (under 4 seconds).');
  const r = await runAnalyzer(samples, 22050);
  // The beat grid's first beat, in the file's own time.
  if (r.tempo) r.tempo.offset += start;
  return { ...r, duration: duration || samples.length / 22050, name: path.basename(f) };
});
// ---------- Player: DJ mode (tempo, first beat, key, where the sound starts and stops) ----------
// The whole song (up to 15 minutes) as mono 22,050 Hz float, through the same analyzer as the Audio
// Tools, in a worker; one song at a time; kept in userData/dj by file, size and date.
const DJ_VER = 3; // 3: the drops
let djChain = Promise.resolve();
const djJobs = new Map();
function soundSpan(x, rate) {
  const hop = Math.round(rate * 0.05), n = Math.floor(x.length / hop);
  const rms = new Float32Array(n);
  let peak = 0;
  for (let f = 0; f < n; f++) {
    let e = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) e += x[i] * x[i];
    rms[f] = Math.sqrt(e / hop);
    if (rms[f] > peak) peak = rms[f];
  }
  const thr = Math.max(0.002, peak * 0.03); // 30 dB under the loudest part
  let a = 0, b = n - 1;
  while (a < n && rms[a] < thr) a++;
  while (b > a && rms[b] < thr) b--;
  return { start: (a * hop) / rate, end: ((b + 1) * hop) / rate };
}
// Loudness every half second, in dB: all of it, and the bass (under about 150 Hz, where the kick and
// bass line are). DJ mode finds where a song's main part starts and ends from these.
function loudness(x, rate) {
  const hop = Math.round(rate / 2), n = Math.floor(x.length / hop), k = 1 - Math.exp((-2 * Math.PI * 150) / rate);
  const env = new Array(n), low = new Array(n);
  let lp = 0;
  const db = (e) => Math.round(Math.max(-90, 10 * Math.log10(e / hop + 1e-12)) * 10) / 10;
  for (let f = 0; f < n; f++) {
    let e = 0, eb = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) { const v = x[i]; lp += k * (v - lp); e += v * v; eb += lp * lp; }
    env[f] = db(e);
    low[f] = db(eb);
  }
  return { env, low };
}
const djCacheFile = (cacheKey) => path.join(app.getPath('userData'), 'dj', `${crypto.createHash('sha1').update(`dj${DJ_VER}|${cacheKey}`).digest('hex').slice(0, 20)}.json`);
function djAnalyze(file, cacheKey) {
  const out = djCacheFile(cacheKey);
  try { return Promise.resolve(JSON.parse(fs.readFileSync(out, 'utf8'))); } catch { /* not yet */ }
  if (djJobs.has(out)) return djJobs.get(out);
  const job = (djChain = djChain.catch(() => {}).then(async () => {
    const rate = 22050;
    const raw = await trimRun(`dj${out}`, FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-t', '900', '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-'], { binary: true });
    const x = new Float32Array(raw.length >> 2);
    Buffer.from(x.buffer).set(raw.subarray(0, x.length * 4));
    if (x.length < rate * 8) throw new Error('Too short to mix.');
    const span = soundSpan(x, rate), duration = x.length / rate, loud = loudness(x, rate);
    const r = await runAnalyzer(x, rate, { drops: true });
    const t = r.tempo || {}, k = r.key || {};
    const res = { v: DJ_VER, bpm: t.bpm || 0, offset: t.offset || 0, conf: t.confidence || 0, key: k.name || '', camelot: k.camelot || '', keyConf: k.confidence || 0, start: span.start, end: span.end, duration, env: loud.env, low: loud.low, drops: Array.isArray(r.drops) ? r.drops : [] };
    try { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(res)); } catch { /* not kept */ }
    return res;
  })).finally(() => djJobs.delete(out));
  djJobs.set(out, job);
  return job;
}
// A streamed song, once it's whole on this PC (cached, or downloaded first): kept by its stream key.
// ---------- Your listening history, for Hopped {year} (hopped.js) ----------
// A line per song you listened to for 30 seconds or more: <userData>/history/<year>.jsonl. Only on this PC.
const hopped = require('./hopped');
const histDir = () => path.join(app.getPath('userData'), 'history');
const histFile = (y) => path.join(histDir(), `${y}.jsonl`);
function histRead(y) {
  let text = '';
  try { text = fs.readFileSync(histFile(y), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* a torn line */ } }
  return out;
}
function histYears() {
  try { return fs.readdirSync(histDir()).map((n) => /^(\d{4})\.jsonl$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a); } catch { return []; }
}
ipcMain.handle('hist-add', (_e, entries) => {
  const list = (Array.isArray(entries) ? entries : [entries]).map(hopped.clean).filter(Boolean).slice(0, 5000);
  if (!list.length) return 0;
  fs.mkdirSync(histDir(), { recursive: true });
  const byYear = new Map();
  for (const e of list) { const y = new Date(e.t).getFullYear(); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(JSON.stringify(e)); }
  for (const [y, lines] of byYear) fs.appendFileSync(histFile(y), `${lines.join('\n')}\n`);
  // XP for what you've just listened to (not old plays being filled in: those are from before).
  for (const e of list) if (e.t > Date.now() - 3 * 3600e3) xpEvent({ kind: 'listen', s: e.s, whole: e.s >= 90 });
  return list.length;
});
// When each of your songs was last played (Never played / Not played in a year, in Local Files): from
// Nabbit's own history (every year; a file by its path, or the same song by artist and title) and the
// Last.fm history Nabbit keeps. → { [path]: last play (ms) } for songs that have one.
ipcMain.handle('hist-last-played', () => {
  const byKey = new Map(), bySong = new Map();
  const note = (m, k, t) => { if (k && t > (m.get(k) || 0)) m.set(k, t); };
  for (const y of histYears()) for (const e of histRead(y)) { note(byKey, e.key, e.t); note(bySong, lfsync.songKey(e.artist, e.title), e.t); }
  const out = {};
  for (const t of Object.values(libLoad().tracks)) {
    if (!t || !t.path) continue;
    const last = Math.max(byKey.get(`p:${t.path}`) || 0, bySong.get(lfsync.songKey(t.artist || t.albumArtist, t.title)) || 0, Number(t.lfLast) || 0);
    if (last) out[t.path] = last;
  }
  return out;
});
// Song info (Player → right-click a song → Song info): Last.fm's page for it (your own API key; with your
// username, your plays and whether you loved it) and how often you've played it in Nabbit (your
// history, every year): { lf, hist: { plays, secs, first, last } }.
ipcMain.handle('song-info', async (_e, o = {}) => {
  const artist = String(o.artist || '').trim().slice(0, 300), title = String(o.title || '').trim().slice(0, 300);
  if (!title) throw new Error('No song.');
  const want = lfsync.songKey(artist, title);
  let plays = 0, secs = 0, first = 0, last = 0;
  // (lfOnly: just Last.fm's page, for its tags: Nabbit's dance.)
  if (!o.lfOnly) for (const y of histYears()) for (const e of histRead(y)) {
    if (lfsync.songKey(e.artist, e.title) !== want) continue;
    plays++; secs += e.s || 0;
    if (!first || e.t < first) first = e.t;
    if (e.t > last) last = e.t;
  }
  let lf = null;
  const s = readSettings();
  if (s.lastfmKey) {
    lf = await cached(`songinfo|${want}`, 30 * 60000, async () => {
      const q = new URLSearchParams({ method: 'track.getinfo', artist, track: title, autocorrect: '1', api_key: s.lastfmKey, format: 'json' });
      if (s.lastfmUser) q.set('username', s.lastfmUser);
      const res = await net.fetch(`https://ws.audioscrobbler.com/2.0/?${q}`, { headers: { 'User-Agent': 'Nabbit' }, signal: AbortSignal.timeout(10000) });
      return res.ok ? require('./lastfm').parseLastfmTrack(await res.json()) : null;
    }).catch(() => null);
  }
  return { lf, hist: { plays, secs, first, last }, lastfmKey: !!s.lastfmKey };
});
// Charts (charts.js): your top songs, artists and albums for a year (month null) or a month of it, with
// how each moved since the period before; source 'lastfm': from your Last.fm history (Last.fm stats).
ipcMain.handle('hist-charts', (_e, year, month = null, source = 'nabbit') => {
  const charts = require('./charts');
  const y = Number(year) || new Date().getFullYear(), m = month == null || month === '' ? null : Math.max(0, Math.min(11, Number(month) || 0));
  let read;
  if (source === 'lastfm') {
    const st = lfsLoad(lfsUser());
    const len = new Map();
    for (const t of Object.values(libLoad().tracks)) if (t.duration) len.set(`${String(t.artist).toLowerCase()}|${String(t.title).toLowerCase()}`, t.duration);
    read = (yy) => (st && st.rows.length ? lfs.hoppedEntries(st, yy, (a, t) => len.get(`${a.toLowerCase()}|${t.toLowerCase()}`) || 0) : []);
  } else read = (yy) => histRead(yy);
  const prev = charts.previous(y, m);
  const now = charts.inMonth(read(y), m), before = charts.inMonth(prev.year === y ? read(y) : read(prev.year), prev.month);
  return { ...charts.chart(now, before, { year: y, month: m }), source };
});
ipcMain.handle('hist-years', (_e, source) => (source === 'lastfm' ? lfsYears() : histYears()));
// The recap for a year (artists heard in earlier years count as not new). source 'lastfm': from your
// Last.fm scrobbles (Player → Last.fm stats keeps them), song lengths from your library where known.
ipcMain.handle('hist-recap', (_e, year, source) => {
  if (source === 'lastfm') return lfsRecap(Number(year) || new Date().getFullYear());
  const y = Number(year) || new Date().getFullYear();
  const before = new Set();
  for (const py of histYears()) if (py < y) for (const e of histRead(py)) { const n = hopped.firstArtist(e.artist).toLowerCase(); if (n) before.add(n); }
  return hopped.recap(histRead(y), { year: y, before });
});

// ---------- Last.fm stats (Player → Last.fm stats; lastfm-stats.js) ----------
// Your whole scrobble history (or anyone's public one), fetched with user.getRecentTracks and your own
// API key, kept in <userData>/lastfm/<user>.json; later syncs only fetch what's new.
const lfs = require('./lastfm-stats');
const lfsDir = () => path.join(app.getPath('userData'), 'lastfm');
const lfsSafe = (u) => String(u || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
const lfsStores = new Map();
let lfsJob = null; // { user, fetched, total, phase, cancel }
function lfsUser(u) { const x = lfsSafe(u); if (x) return x; const s = readSettings(); return dec(s.lastfmSk) ? lfsSafe(s.lastfmUser) : lfsSafe(s.lfsUser); }
function lfsLoad(user) {
  user = lfsSafe(user);
  if (!user) return null;
  if (lfsStores.has(user)) return lfsStores.get(user);
  let st;
  try { st = JSON.parse(fs.readFileSync(path.join(lfsDir(), `${user}.json`), 'utf8')); } catch { st = null; }
  if (!st || st.v !== 1) st = lfs.emptyStore(user);
  lfsStores.set(user, st);
  return st;
}
function lfsSave(st) { try { fs.mkdirSync(lfsDir(), { recursive: true }); fs.writeFileSync(path.join(lfsDir(), `${st.user}.json`), JSON.stringify(lfs.toSave(st))); } catch (e) { console.warn('Last.fm stats not saved:', e.message); } }
function lfsInfo(user) {
  const st = lfsLoad(user);
  return { user: st ? st.user : '', hasKey: !!readSettings().lastfmKey, signedInAs: dec(readSettings().lastfmSk) ? readSettings().lastfmUser || '' : '',
    scrobbles: st ? st.rows.length : 0, oldest: st && st.oldest ? st.oldest * 1000 : null, newest: st && st.newest ? st.newest * 1000 : null, complete: !!(st && st.done), total: st ? st.total : 0,
    syncing: lfsJob && lfsJob.user === (st && st.user) ? { fetched: lfsJob.fetched, total: lfsJob.total, phase: lfsJob.phase } : null };
}
ipcMain.handle('lfs-info', (_e, user) => lfsInfo(lfsUser(user)));
async function lfsPage(user, params) {
  const key = readSettings().lastfmKey;
  const q = new URLSearchParams({ method: 'user.getrecenttracks', user, limit: '200', api_key: key, format: 'json', ...params });
  for (let attempt = 0; ; attempt++) {
    const res = await net.fetch(`https://ws.audioscrobbler.com/2.0/?${q}`, { headers: { 'User-Agent': 'Nabbit' }, signal: AbortSignal.timeout(30000) }).catch((e) => ({ ok: false, status: 0, err: e }));
    let j = null;
    try { j = res.json ? await res.json() : null; } catch { j = null; }
    if (j && j.error) {
      if (j.error === 6) throw new Error(`There's no Last.fm user called ${user}.`);
      if (j.error === 17) throw new Error(`${user}'s listening history is private on Last.fm.`);
      if (j.error === 10 || j.error === 26) throw new Error('Last.fm didn’t accept your API key (Settings → Last.fm).');
    }
    if (j && j.recenttracks) return lfs.parseRecent(j);
    if (attempt >= 4) throw new Error(`Last.fm isn't answering (${res.status || 'no connection'}). Try again in a while.`);
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
}
// Fetches what's new, then (the first time) the rest of the history, oldest last. Progress: 'lfs-progress'.
ipcMain.handle('lfs-sync', async (_e, user) => {
  user = lfsUser(user);
  if (!user) throw new Error('Sign in to Last.fm (Settings → Last.fm), or type a Last.fm user name.');
  if (!readSettings().lastfmKey) throw new Error('Add your Last.fm API key first (Settings → Last.fm).');
  if (lfsJob) { if (lfsJob.user === user) return lfsInfo(user); throw new Error(`Already fetching ${lfsJob.user}'s scrobbles.`); }
  if (!dec(readSettings().lastfmSk) || lfsSafe(readSettings().lastfmUser) !== user) writeSettings({ lfsUser: user });
  const st = lfsLoad(user);
  const job = lfsJob = { user, fetched: 0, total: 0, phase: 'new', cancel: false };
  const tell = () => send('lfs-progress', lfsInfo(user));
  const pause = () => new Promise((r) => setTimeout(r, 220)); // about four requests a second
  try {
    // 1. Newer than what's kept (all of it, the first time: newest first).
    const from = st.newest ? st.newest + 1 : null;
    let page = 1, pages = 1, unsaved = 0;
    const to0 = Math.floor(Date.now() / 1000);
    do {
      if (job.cancel) break;
      const r = await lfsPage(user, { page: String(page), to: String(to0), ...(from ? { from: String(from) } : {}) });
      pages = r.pages; job.total = Math.max(job.total, r.total); if (!from) st.total = r.total;
      job.fetched += lfs.addRows(st, r.rows);
      if (++unsaved >= 10) { lfsSave(st); unsaved = 0; }
      tell();
      page++;
      await pause();
    } while (page <= pages);
    if (!from && !job.cancel) st.done = true;
    // 2. An earlier fetch that stopped part-way: the older rest.
    if (!st.done && !job.cancel && st.oldest) {
      job.phase = 'older';
      page = 1; pages = 1;
      const to = st.oldest - 1;
      do {
        if (job.cancel) break;
        const r = await lfsPage(user, { page: String(page), to: String(to) });
        pages = r.pages;
        job.fetched += lfs.addRows(st, r.rows);
        if (++unsaved >= 10) { lfsSave(st); unsaved = 0; }
        tell();
        page++;
        await pause();
      } while (page <= pages);
      if (!job.cancel) st.done = true;
    }
    lfsSave(st);
  } finally { lfsJob = null; tell(); }
  return lfsInfo(user);
});
ipcMain.handle('lfs-cancel', () => { if (lfsJob) lfsJob.cancel = true; return true; });
ipcMain.handle('lfs-stats', (_e, user, range = {}) => {
  const st = lfsLoad(lfsUser(user));
  if (!st || !st.rows.length) return { empty: true, scrobbles: 0 };
  const from = Number.isFinite(range.from) ? range.from : null, to = Number.isFinite(range.to) ? range.to : null;
  return lfs.stats(st, { from, to });
});
ipcMain.handle('lfs-forget', (_e, user) => { user = lfsUser(user); lfsStores.delete(user); try { fs.rmSync(path.join(lfsDir(), `${user}.json`), { force: true }); } catch { /* gone */ } return lfsInfo(user); });

// ---------- Last.fm and your library in step (lastfm-sync.js) ----------
// Plays: how often you've played each song (and when last), from the history Last.fm stats keeps; your
// plays in Nabbit go into it as they're scrobbled, and what's new on Last.fm is fetched every half hour.
// Loves: both ways, every 20 minutes (and when you sign in or switch it on).
const lfsync = require('./lastfm-sync');
let lfPlaysCache = { user: '', n: -1, ix: null };
function lfPlays() {
  const user = lfsUser();
  const st = user ? lfsLoad(user) : null;
  if (!st || !st.rows.length) return null;
  if (lfPlaysCache.user !== user || lfPlaysCache.n !== st.rows.length) lfPlaysCache = { user, n: st.rows.length, ix: lfsync.playIndex(st) };
  return lfPlaysCache.ix;
}
let lfsSaveTimer = null;
function lfsAddPlay(t, ts) {
  try {
    const user = lfsUser();
    if (!user || !t || !t.artist || !t.title || !ts) return;
    const st = lfsLoad(user);
    if (!st.rows.length) return; // no history kept yet (Player → Last.fm stats fetches it)
    const artist = String(t.artist || t.albumArtist).split(/\s*;\s*/)[0].trim();
    if (!lfs.addRows(st, [{ t: Math.floor(ts), artist, album: t.album || '', track: t.title, image: '' }])) return;
    clearTimeout(lfsSaveTimer);
    lfsSaveTimer = setTimeout(() => { lfsSave(st); send('lib-changed'); }, 3000);
  } catch { /* stats later */ }
}
// Most played: your most played songs that aren't among your files (those come with Local Files'
// lfPlays), to stream. → [{ artist, title, album, image, n, last }]
ipcMain.handle('lastfm-top-songs', (_e, limit = 2000) => {
  const user = lfsUser();
  const st = user ? lfsLoad(user) : null;
  if (!st || !st.rows.length) return [];
  const mine = new Set();
  const L = libLoad();
  const hidden = libHiddenTest(L);
  for (const t of Object.values(L.tracks)) if (!hidden(t.path)) { const k = lfsync.songKey(t.artist || t.albumArtist, t.title); if (k) mine.add(k); }
  return lfsync.topSongs(st, Math.max(1, Math.min(5000, Number(limit) || 2000)), (k) => mine.has(k));
});
// The song playing (a streamed one too): your plays of it.
ipcMain.handle('lastfm-plays-of', (_e, artist, title) => {
  const ix = lfPlays();
  const p = ix ? ix.get(lfsync.songKey(artist, title)) : null;
  return p ? { plays: p.n, last: p.last } : null;
});
// What's new in your Last.fm history (only once it's been fetched in full, so this stays light).
async function lfsCatchUp() {
  const user = lfsUser();
  if (!user || !readSettings().lastfmKey || lfsJob) return;
  const st = lfsLoad(user);
  if (!st.rows.length || !st.done) return;
  const from = st.newest + 1, to = Math.floor(Date.now() / 1000);
  let added = 0;
  for (let page = 1, pages = 1; page <= pages && page <= 20; page++) {
    const r = await lfsPage(user, { page: String(page), from: String(from), to: String(to) });
    pages = r.pages;
    added += lfs.addRows(st, r.rows);
  }
  if (added) { lfsSave(st); send('lib-changed'); }
}
let lfLoveInfo = null; // { at, loved, unloved, sent, err }
let lfLoveBusy = null;
async function lfLovedAll(user) {
  const key = readSettings().lastfmKey;
  const out = [];
  for (let page = 1, pages = 1; page <= pages && page <= 30; page++) {
    const q = new URLSearchParams({ method: 'user.getlovedtracks', user, limit: '1000', page: String(page), api_key: key, format: 'json' });
    const res = await net.fetch(`https://ws.audioscrobbler.com/2.0/?${q}`, { headers: { 'User-Agent': 'Nabbit' }, signal: AbortSignal.timeout(30000) });
    const r = lfsync.parseLoved(await res.json());
    pages = r.pages;
    out.push(...r.rows);
  }
  return out;
}
function lfLoveSync({ manual = false } = {}) {
  if (lfLoveBusy) return lfLoveBusy;
  lfLoveBusy = (async () => {
    const s = readSettings();
    const user = dec(s.lastfmSk) ? s.lastfmUser : '';
    if (!manual && s.lastfmLoveSync === false) return lfLoveInfo;
    if (!s.lastfmKey || !user) { if (manual) throw new Error('Sign in to Last.fm first (Settings → Last.fm).'); return lfLoveInfo; }
    try {
      const loved = await lfLovedAll(user);
      const L = libLoad();
      const lib = Object.values(L.tracks).map((t) => ({ path: t.path, artist: t.artist || t.albumArtist, title: t.title, loved: !!(L.user[t.path] || {}).loved }));
      const plan = lfsync.planLoves({ lib, lastfm: loved.map((r) => lfsync.songKey(r.artist, r.title)).filter(Boolean), before: Array.isArray(L.lfLoves) ? L.lfLoves : null });
      for (const p of plan.love) L.user[p] = { ...(L.user[p] || {}), loved: true };
      for (const p of plan.unlove) L.user[p] = { ...(L.user[p] || {}), loved: false };
      // Loved here only: loved on Last.fm too (when ♥ are sent there), a few at a time.
      let sent = 0;
      const known = new Set(plan.known);
      if (s.lastfmLove !== false) {
        for (const x of plan.send.slice(0, 300)) {
          if (await getLastfm().love({ artist: x.artist, title: x.title }, true)) sent++;
          else known.delete(x.key);
          await new Promise((r) => setTimeout(r, 250));
        }
      } else for (const x of plan.send) known.delete(x.key);
      L.lfLoves = [...known];
      libSave();
      if (plan.love.length || plan.unlove.length) send('lib-changed');
      lfLoveInfo = { at: Date.now(), loved: plan.love.length, unloved: plan.unlove.length, sent, onLastfm: loved.length };
    } catch (e) {
      lfLoveInfo = { ...(lfLoveInfo || {}), at: Date.now(), err: String(e.message || e) };
      if (manual) throw e;
    } finally { lastfmNotify(); }
    return lfLoveInfo;
  })().finally(() => { lfLoveBusy = null; });
  return lfLoveBusy;
}
ipcMain.handle('lastfm-love-sync', () => lfLoveSync({ manual: true }).then(() => lastfmStatus()));
app.whenReady().then(() => {
  setTimeout(() => lfLoveSync().catch(() => {}), 40000);
  setInterval(() => lfLoveSync().catch(() => {}), 20 * 60000);
  setTimeout(() => lfsCatchUp().catch(() => {}), 60000);
  setInterval(() => lfsCatchUp().catch(() => {}), 30 * 60000);
});
function lfsYears() { const st = lfsLoad(lfsUser()); return st ? lfs.years(st) : []; }
function lfsRecap(y) {
  const st = lfsLoad(lfsUser());
  if (!st || !st.rows.length) return hopped.recap([], { year: y });
  // Song lengths from your library (artist + title), else 3½ minutes.
  const len = new Map();
  for (const t of Object.values(libLoad().tracks)) if (t.duration) len.set(`${String(t.artist).toLowerCase()}|${String(t.title).toLowerCase()}`, t.duration);
  const before = new Set();
  const to = new Date(y, 0, 1).getTime() / 1000;
  for (let i = 0; i < st.rows.length && st.rows[i][0] < to; i++) before.add(hopped.firstArtist(st.artists[st.rows[i][1]]).toLowerCase());
  const r = hopped.recap(lfs.hoppedEntries(st, y, (a, t) => len.get(`${a.toLowerCase()}|${t.toLowerCase()}`) || 0), { year: y, before });
  return { ...r, source: 'lastfm', user: st.user, estimated: true };
}

// ---------- ReplayGain (Settings → Player: Even out loudness; off by default) ----------
// Each song's loudness (EBU R128, as ReplayGain 2.0 measures it: integrated loudness and true peak),
// from its ReplayGain tags when it has them, else measured once with ffmpeg and kept
// (<userData>/loudness.json). The gain brings it to -18 LUFS; album mode uses the album's tags, else the
// loudness of its songs together (measured in the background as they come up).
const RG_REF = -18;
const rgFile = () => path.join(app.getPath('userData'), 'loudness.json');
let rgData = null, rgSaveT = null;
function rgDb() { if (!rgData) { try { rgData = JSON.parse(fs.readFileSync(rgFile(), 'utf8')) || {}; } catch { rgData = {}; } } return rgData; }
function rgSave() { clearTimeout(rgSaveT); rgSaveT = setTimeout(() => { try { fs.writeFileSync(rgFile(), JSON.stringify(rgData || {})); } catch { /* not kept */ } }, 2000); }
const dbNum = (v) => { const m = /(-?\d+(?:\.\d+)?)/.exec(String(v == null ? '' : v)); return m ? Number(m[1]) : null; };
// The song's own tags (REPLAYGAIN_TRACK_GAIN, …_ALBUM_GAIN and peaks; Opus R128_TRACK_GAIN in Q7.8 dB
// relative to -23 LUFS).
function rgTags(file) {
  return new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-show_entries', 'format_tags:stream_tags', '-of', 'json', file], { windowsHide: true, timeout: 15000 }, (err, out) => {
    if (err) { resolve({}); return; }
    let j = {};
    try { j = JSON.parse(out); } catch { /* none */ }
    const tags = {};
    for (const t of [j.format && j.format.tags, ...((j.streams || []).map((x) => x.tags))]) for (const [k, v] of Object.entries(t || {})) tags[k.toLowerCase()] = v;
    const out2 = {};
    if (tags.replaygain_track_gain != null) out2.tg = dbNum(tags.replaygain_track_gain);
    if (tags.replaygain_album_gain != null) out2.ag = dbNum(tags.replaygain_album_gain);
    if (tags.replaygain_track_peak != null) out2.tp = dbNum(tags.replaygain_track_peak);
    if (tags.replaygain_album_peak != null) out2.ap = dbNum(tags.replaygain_album_peak);
    if (out2.tg == null && tags.r128_track_gain != null) out2.tg = dbNum(tags.r128_track_gain) / 256 + 5; // -23 → -18 LUFS reference
    if (out2.ag == null && tags.r128_album_gain != null) out2.ag = dbNum(tags.r128_album_gain) / 256 + 5;
    resolve(Object.fromEntries(Object.entries(out2).filter(([, v]) => Number.isFinite(v))));
  }));
}
// Measured: integrated loudness (LUFS) and true peak (dBTP), with ffmpeg's ebur128 filter.
function rgScan(file) {
  return new Promise((resolve, reject) => {
    const child = bgSpawn(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'info', '-i', file, '-vn', '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => { err += d; if (err.length > 200000) err = err.slice(-20000); });
    const kill = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 180000);
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(kill);
      const sum = err.slice(err.lastIndexOf('Summary:'));
      const I = /I:\s+(-?[\d.]+|-inf)\s+LUFS/.exec(sum), P = /Peak:\s+(-?[\d.]+|-inf)\s+dBFS/.exec(sum);
      if (!I || I[1] === '-inf') { reject(new Error('silent or unreadable')); return; }
      resolve({ i: Number(I[1]), p: P && P[1] !== '-inf' ? Number(P[1]) : null });
    });
  });
}
// One measurement at a time (it decodes the whole song); the playing song's goes first.
const rgJobs = new Map();
let rgChain = Promise.resolve();
function rgInfo(file, id, { urgent = false } = {}) {
  const db = rgDb();
  if (db[id]) return Promise.resolve(db[id]);
  if (rgJobs.has(id)) return rgJobs.get(id);
  const work = async () => {
    const tags = await rgTags(file);
    let m = {};
    if (tags.tg == null) { try { m = await rgScan(file); } catch { m = {}; } }
    const rec = { ...tags, ...m, t: Date.now() };
    db[id] = rec;
    const keys = Object.keys(db);
    if (keys.length > 20000) for (const k of keys.slice(0, keys.length - 20000)) delete db[k];
    rgSave();
    return rec;
  };
  const job = (urgent ? work() : (rgChain = rgChain.then(work, work))).finally(() => rgJobs.delete(id));
  rgJobs.set(id, job);
  return job;
}
const rgIdOf = (file) => { const st = fs.statSync(file); return `${file}|${st.size}|${Math.round(st.mtimeMs)}`; };
// A song's gain → { gain (dB, to apply), from: 'tags' | 'measured' | 'album' | null } for the mode asked.
// ref: { path } (a file of yours) or { key } (a streamed song, once it's whole on this PC);
// album: the album's other files (album mode, when the song has no album tag).
ipcMain.handle('rg-gain', async (_e, ref = {}, mode = 'track') => {
  const s = settingsView();
  let file = null, id = null;
  if (ref && typeof ref.key === 'string') { file = getStreamer().fileOf(ref.key); if (file) id = `stream|${ref.key}|${fs.statSync(file).size}`; }
  else if (ref && typeof ref.path === 'string' && isFile(ref.path) && /\.(mp3|flac|m4a|aac|ogg|oga|opus|wav|aiff?|wma|ape|wv|mp4|webm|mkv|mov|m4v)$/i.test(ref.path)) { file = ref.path; id = rgIdOf(file); }
  if (!file) return { gain: null, from: null, pending: !!(ref && ref.key) };
  const r = await rgInfo(file, id, { urgent: true });
  const toLin = (dB) => 10 ** (dB / 20);
  let gain = r.tg != null ? r.tg : r.i != null ? RG_REF - r.i : null;
  let peak = r.tp != null ? r.tp : r.p != null ? toLin(r.p) : null; // linear
  let from = r.tg != null ? 'tags' : r.i != null ? 'measured' : null;
  if (mode === 'album') {
    if (r.ag != null) { gain = r.ag; peak = r.ap != null ? r.ap : peak; from = 'album'; }
    else if (Array.isArray(ref.album) && ref.album.length > 1) {
      // The album's loudness: its songs' measurements together (by energy). Missing ones are measured in
      // the background; until then, the song's own gain.
      const files = ref.album.filter((p) => typeof p === 'string' && isFile(p)).slice(0, 40);
      const recs = files.map((p) => { try { return rgDb()[rgIdOf(p)]; } catch { return null; } });
      const missing = files.filter((_, k) => !recs[k]);
      for (const p of missing) rgInfo(p, rgIdOf(p)).catch(() => {});
      const ls = recs.map((x) => (x ? (x.i != null ? x.i : x.tg != null ? RG_REF - x.tg : null) : null));
      if (!missing.length && ls.every((x) => x != null)) {
        const L = 10 * Math.log10(ls.reduce((n, x) => n + 10 ** (x / 10), 0) / ls.length);
        gain = RG_REF - L;
        const peaks = recs.map((x) => (x.tp != null ? x.tp : x.p != null ? toLin(x.p) : 0));
        peak = Math.max(...peaks) || peak;
        from = 'album';
      }
    }
  }
  if (gain == null) return { gain: null, from: null };
  gain += s.rgPreamp || 0;
  // Never past full scale: at most what the peak allows.
  if (s.rgClip && peak > 0) gain = Math.min(gain, -20 * Math.log10(peak));
  return { gain: Math.max(-24, Math.min(12, Math.round(gain * 100) / 100)), from };
});

// The vinyl's scratch sound (src/vinyl.js): a stretch of the playing song as 16-bit stereo at 44.1 kHz,
// from start (s) for dur (s, at most 60): { rate, data }. src: { path } (one of your files) or { key }
// (a streamed song once it's whole on this PC). null when there's nothing to read yet.
ipcMain.handle('vinyl-audio', async (_e, src = {}, start = 0, dur = 40) => {
  let file = null;
  if (src && typeof src.path === 'string' && libKnown(src.path) && isFile(src.path)) file = src.path;
  else if (src && typeof src.key === 'string') { try { file = getStreamer().fileOf(src.key); } catch { file = null; } }
  if (!file) return null;
  const from = Math.max(0, Number(start) || 0), len = Math.max(1, Math.min(60, Number(dur) || 40));
  const data = await trimRun('vinyl', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-ss', from.toFixed(3), '-t', len.toFixed(3), '-i', file,
    '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-f', 's16le', '-'], { binary: true });
  return { rate: 44100, start: from, data };
});
ipcMain.handle('dj-analyze-stream', async (_e, key) => {
  const file = typeof key === 'string' ? getStreamer().fileOf(key) : null;
  if (!file) return { notReady: true }; // still arriving (an answer, not an error: Electron prints every refusal)
  const st = fs.statSync(file);
  return djAnalyze(file, `stream|${key}|${st.size}`);
});
ipcMain.handle('dj-analyze', async (_e, p) => {
  if (!libKnown(p) || !isFile(p)) throw new Error('Not a library file.');
  const st = fs.statSync(p);
  return djAnalyze(p, `${p}|${st.size}|${st.mtimeMs}`);
});
// BPM and key into the file's tags (MP3: TBPM / TKEY; FLAC, Ogg, Opus: BPM / INITIALKEY). key: "Abm" style.
ipcMain.handle('ed-tags', async (_e, file, t = {}) => {
  const f = trimFile(file);
  const ext = path.extname(f).slice(1).toLowerCase();
  if (!['mp3', 'flac', 'ogg', 'opus'].includes(ext)) throw new Error('Tags can be written to MP3, FLAC, Ogg and Opus files.');
  const bpm = Math.round(Number(t.bpm) || 0);
  const key = /^[A-G](?:#|b)?m?$/.test(String(t.key || '')) ? t.key : '';
  if (!bpm && !key) throw new Error('Nothing to write.');
  const meta = ext === 'mp3' ? { TBPM: bpm || '', TKEY: key } : { BPM: bpm || '', INITIALKEY: key };
  const tmp = path.join(path.dirname(f), `${path.parse(f).name}.nabbit-tag.${ext}`);
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', f, '-map', '0', '-c', 'copy', '-map_metadata', '0'];
  for (const [k, v] of Object.entries(meta)) if (v !== '') args.push('-metadata', `${k}=${v}`);
  if (ext === 'mp3') args.push('-id3v2_version', '3');
  args.push(tmp);
  try {
    await trimRun('edtag', FFMPEG, args);
    fs.rmSync(f, { force: true });
    moveFile(tmp, f);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return true;
});

// ---------- Audio Tools: mastering ----------
// The live preview decodes in the window (Chromium), so it gets the file's bytes; formats Chromium
// can't decode come as FLAC made by ffmpeg.
const MS_NATIVE = ['mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'mp4', 'webm'];
ipcMain.handle('ms-load', async (_e, file) => {
  const f = trimFile(file);
  const { duration, tracks } = await probeMedia(f);
  if (!tracks.some((t) => t.type === 'audio')) throw new Error('This file has no audio.');
  if (duration > 3600) throw new Error('Files over an hour are too long to master here.');
  const ext = path.extname(f).slice(1).toLowerCase();
  const size = fs.statSync(f).size;
  const data = MS_NATIVE.includes(ext) && size < 400e6 ? fs.readFileSync(f)
    : await trimRun('ms', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', f, '-map', '0:a:0', '-c:a', 'flac', '-f', 'flac', '-']);
  return { name: path.basename(f), duration, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
});
// Output formats: "auto" keeps MP3 as MP3 (320k) and WAV as WAV, everything else becomes FLAC.
function masterFormat(input, format) {
  const ext = path.extname(input).slice(1).toLowerCase();
  const f = ['wav', 'flac', 'mp3'].includes(format) ? format : (ext === 'mp3' ? 'mp3' : ext === 'wav' ? 'wav' : 'flac');
  return {
    wav: { ext: 'wav', args: ['-c:a', 'pcm_s24le'], cover: false },
    flac: { ext: 'flac', args: ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24'], cover: true },
    mp3: { ext: 'mp3', args: ['-c:a', 'libmp3lame', '-b:a', '320k', '-id3v2_version', '3'], cover: true },
  }[f];
}
function sampleRateOf(file) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', file], { windowsHide: true }, (err, out) => {
      const r = parseInt(String(out || '').trim(), 10);
      resolve(!err && r >= 8000 && r <= 384000 ? r : 44100);
    });
  });
}
let masteringSrc = null;
async function masterFile(job, o) {
  if (!isFile(o.input)) throw new Error('Input file not found.');
  const { duration, tracks } = await probeMedia(o.input);
  if (!tracks.some((t) => t.type === 'audio')) throw new Error('This file has no audio.');
  const settings = mastering.normalize(o.settings);
  const fmt = masterFormat(o.input, o.format);
  const rate = Math.max(44100, Math.min(192000, await sampleRateOf(o.input)));
  const { name } = path.parse(o.input);
  const out = uniquePath(resultDir(o.input, fmt.ext, 'master'), `${name} (master)`, fmt.ext);
  const part = `${out}.part`;
  const hasCover = fmt.cover && tracks.some((t) => t.type === 'video');
  const decArgs = ['-hide_banner', '-nostdin', '-v', 'error', '-i', o.input, '-map', '0:a:0', '-ac', '2', '-ar', String(rate), '-f', 'f32le', '-'];
  const encArgs = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'f32le', '-ar', String(rate), '-ac', '2', '-i', '-', '-i', o.input,
    '-map', '0:a', ...(hasCover ? ['-map', '1:v:0', '-c:v', 'copy', '-disposition:v', 'attached_pic'] : []),
    '-map_metadata', '1', ...fmt.args, '-f', { wav: 'wav', flac: 'flac', mp3: 'mp3' }[fmt.ext], part];
  const on = Object.entries(settings.on).filter(([, v]) => v).map(([k]) => ({ stereo: 'Stereo', spectral: 'Spectral', eq: 'EQ', clip: 'Clipper' }[k]));
  job.log(`Chain: ${on.join(' → ') || 'everything off'} · ${rate} Hz · ${fmt.ext.toUpperCase()}`);
  job.status('Mastering');
  if (!masteringSrc) masteringSrc = fs.readFileSync(path.join(__dirname, 'mastering.js'), 'utf8');
  const { Worker } = require('worker_threads');
  try {
    await new Promise((resolve, reject) => {
      const w = new Worker(`${masteringSrc}
${masterWorker.toString()}
masterWorker(module.exports);`, { eval: true, workerData: { ffmpeg: FFMPEG, decArgs, encArgs, rate, settings, frames: Math.round((duration || 0) * rate) } });
      // Cancel: the worker stops its two ffmpegs first, then goes.
      const handle = { kill: () => { w.postMessage('stop'); setTimeout(() => w.terminate(), 400); } };
      job.children.add(handle);
      w.on('message', (m) => {
        if (m.progress != null) job.progress(m.progress * 100);
        if (m.error) reject(new Error(m.error));
        if (m.done) resolve();
      });
      w.once('error', reject);
      w.once('exit', () => { job.children.delete(handle); if (job.cancelled) reject(new Error('Cancelled')); else reject(new Error('Mastering stopped.')); });
    });
    moveFile(part, out);
  } catch (e) {
    try { fs.rmSync(part, { force: true }); } catch { setTimeout(() => fs.rm(part, { force: true }, () => {}), 1500); }
    throw e;
  }
  job.progress(100);
  return [out];
}
// Runs inside the worker (with mastering.js loaded): ffmpeg decodes to 32-bit float stereo, the chain
// processes it, a second ffmpeg encodes. The chain's latency is skipped at the start and flushed with
// silence at the end, so the master lines up with the original sample for sample.
function masterWorker(M) {
  const { parentPort, workerData: w } = require('worker_threads');
  const { spawn } = require('child_process');
  const chain = new M.Chain(w.rate, w.settings);
  const dec = spawn(w.ffmpeg, w.decArgs, { windowsHide: true });
  const enc = spawn(w.ffmpeg, w.encArgs, { windowsHide: true });
  let errText = '';
  for (const c of [dec, enc]) c.stderr.on('data', (d) => { errText = (errText + d).slice(-4000); });
  const fail = (msg) => { try { dec.kill(); enc.kill(); } catch { /* gone */ } parentPort.postMessage({ error: msg }); };
  dec.on('error', (e) => fail(e.message));
  enc.on('error', (e) => fail(e.message));
  enc.stdin.on('error', () => {});
  parentPort.on('message', (m) => { if (m === 'stop') { try { dec.kill(); enc.kill(); } catch { /* gone */ } } });
  parentPort.unref();
  let skip = chain.latency;
  let rest = Buffer.alloc(0);
  let done = 0;
  let lastReport = 0;
  const L = new Float32Array(16384), R = new Float32Array(16384);
  function run(buf) {
    const frames = buf.length >> 3;
    const outBuf = Buffer.alloc(frames * 8);
    let o = 0;
    for (let i = 0; i < frames; i += 16384) {
      const n = Math.min(16384, frames - i);
      for (let j = 0; j < n; j++) { L[j] = buf.readFloatLE((i + j) * 8); R[j] = buf.readFloatLE((i + j) * 8 + 4); }
      chain.process(L, R, n);
      for (let j = 0; j < n; j++) {
        if (skip > 0) { skip--; continue; }
        outBuf.writeFloatLE(L[j], o); outBuf.writeFloatLE(R[j], o + 4); o += 8;
      }
    }
    done += frames;
    if (w.frames && done - lastReport > w.rate) { lastReport = done; parentPort.postMessage({ progress: Math.min(0.99, done / w.frames) }); }
    return outBuf.subarray(0, o);
  }
  dec.stdout.on('data', (d) => {
    const buf = rest.length ? Buffer.concat([rest, d]) : d;
    const whole = buf.length - (buf.length % 8);
    rest = Buffer.from(buf.subarray(whole));
    if (!enc.stdin.write(run(buf.subarray(0, whole)))) { dec.stdout.pause(); enc.stdin.once('drain', () => dec.stdout.resume()); }
  });
  dec.on('close', (code) => {
    if (code !== 0) return fail(errText.trim().split(/\r?\n/).pop() || `Decoding failed (${code}).`);
    enc.stdin.end(run(Buffer.alloc(chain.latency * 8)));
  });
  enc.on('close', (code) => {
    if (code !== 0) return fail(errText.trim().split(/\r?\n/).pop() || `Encoding failed (${code}).`);
    parentPort.postMessage({ done: true });
  });
}

// This frame as a PNG: in Videos\Nabbit\Frames (or next to the file).
ipcMain.handle('trim-snapshot', async (_e, file, t) => {
  const f = trimFile(file);
  const at = Math.max(0, Number(t) || 0);
  const { name } = path.parse(f);
  const dir = resultDir(f, 'png', 'frame');
  const stamp = new Date(at * 1000).toISOString().substring(11, 23).replace(/:/g, '-').replace('.', '_');
  const out = uniquePath(dir, `${name}_${stamp}`, 'png');
  await trimRun('snap', FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', at.toFixed(3), '-i', f, '-frames:v', '1', out]);
  return out;
});
// Files the built-in player can't play (H.265, AVI, WMV …): a small H.264 copy to preview with.
// Cutting still uses the original file, so nothing is lost.
ipcMain.handle('trim-preview', async (e, file) => {
  const f = trimFile(file);
  const { duration } = await probeMedia(f);
  const dir = path.join(app.getPath('temp'), 'nabbit-preview');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${crypto.createHash('sha1').update(`${f}|${fs.statSync(f).mtimeMs}`).digest('hex').slice(0, 16)}.mp4`);
  if (fs.existsSync(out)) return out;
  const old = trimKids.get('preview');
  if (old) old.kill();
  await new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', f, '-map', '0:v:0?', '-map', '0:a:0?', '-vf', 'scale=-2:min(540\\,ih)',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-g', '15', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', `${out}.part.mp4`], { windowsHide: true });
    trimKids.set('preview', child);
    child.stderr.on('data', (d) => {
      const t = ffmpegTime(String(d));
      if (t != null && duration && !e.sender.isDestroyed()) e.sender.send('trim-preview-progress', Math.min(99, Math.round((t / duration) * 100)));
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (trimKids.get('preview') === child) trimKids.delete('preview');
      if (child.killed) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error("Couldn't make a preview of this file."));
      moveFile(`${out}.part.mp4`, out);
      resolve();
    });
  });
  return out;
});

// ---------- Video section (video-main.js; plans in video-player.js) ----------
// YouTube in the Video section: channels you follow, Watch later, details, SponsorBlock (youtube-home.js).
ytHome = require('./youtube-home.js').setup({
  app, ipcMain, net, shell, startJob, ytDlpJson, downloadDir, videoArgs: quick.videoArgs,
  jobsNow: () => [...jobInfo.values()].filter((j) => j.video && !j.done).map((j) => ({ id: j.id, title: j.title, status: j.status, percent: j.percent })),
  sbSettings: () => videoOpts.normalize(readSettings().videoDl),
  signedIn: () => ytmAccountInfo().signedIn,
  cookieFile: () => ytCookieFile({ always: true }),
  win: () => win,
});
let vapi = null;
const { vpLib, videoMoves, ytMovingSet, vpServer, vpServerInfo } = require('./video-main.js')({
  app, ipcMain, dialog, FFMPEG, FFPROBE, bgSpawn, downloadDir, isFile, uniquePath, libKnown, libLoad, libSave, win: () => win,
  vapiHttp: (req, res, u) => (vapi ? vapi.handleHttp(req, res, u) : false),
});
vapi = require('./video-api.js').setup({
  app, ipcMain, net, getServerInfo: vpServerInfo,
});
vpServer().catch(() => {});

// Isolated WebContentsView for embed streaming providers: blocks pop-ups/browser tabs,
// ad scripts, and avoids file:// ancestorOrigin white screens.
const EMBED_AD_RE = /(?:doubleclick\.net|googlesyndication\.com|googleadservices\.com|popads\.net|popcash\.net|propellerads\.com|adsterra|monetag|acscdn\.com|onclickalgo|histats\.com|adnxs\.com|exoclick\.com|juicyads\.com|trafficjunky|hilltopads|clickadu|tsyndicate|realsrv\.com|betterbanners)/i;
let vpEmbedView = null;
let vpEmbedFilterReady = false;
function vpEmbedDestroy() {
  if (!vpEmbedView) return;
  try { if (win && !win.isDestroyed()) win.contentView.removeChildView(vpEmbedView); } catch { /* gone */ }
  try { vpEmbedView.webContents.close(); } catch { /* gone */ }
  vpEmbedView = null;
}
ipcMain.handle('vp-embed-open', (_e, url, bounds) => {
  if (!win || win.isDestroyed()) return false;
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return false; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;

  const ses = session.fromPartition('embed-player');
  if (!vpEmbedFilterReady) {
    vpEmbedFilterReady = true;
    ses.webRequest.onBeforeRequest((details, cb) => {
      if (EMBED_AD_RE.test(details.url)) {
        errLog(`[Embed ad blocked] ${details.url.slice(0, 180)}`);
        send('vp-embed-event', { type: 'popup-blocked', url: details.url });
        cb({ cancel: true });
        return;
      }
      cb({});
    });
  }

  if (!vpEmbedView) {
    vpEmbedView = new WebContentsView({
      webPreferences: {
        partition: 'embed-player',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    vpEmbedView.setBackgroundColor('#000000');
    const wc = vpEmbedView.webContents;
    wc.setWindowOpenHandler(({ url: popUrl }) => {
      errLog(`[Embed popup blocked] ${String(popUrl || '').slice(0, 200)}`);
      send('vp-embed-event', { type: 'popup-blocked', url: popUrl });
      return { action: 'deny' };
    });
    wc.on('will-navigate', (ev, navUrl) => {
      if (EMBED_AD_RE.test(navUrl)) {
        ev.preventDefault();
        errLog(`[Embed redirect blocked] ${navUrl.slice(0, 200)}`);
        send('vp-embed-event', { type: 'popup-blocked', url: navUrl });
      }
    });
    wc.on('did-fail-load', (_ev, code, desc, failUrl) => {
      if (code === -3) return;
      errLog(`[Embed load failed] ${code} ${desc} (${failUrl})`);
      send('vp-embed-event', { type: 'error', code, desc, url: failUrl });
    });
    wc.on('did-finish-load', () => {
      send('vp-embed-event', { type: 'loaded', url: wc.getURL() });
    });
    wc.on('console-message', (ev) => {
      if (ev && (ev.level === 'error' || ev.level === 3)) errLog(`[Embed console] ${ev.message || ''}`);
    });
    win.contentView.addChildView(vpEmbedView);
  }
  if (bounds && bounds.width > 0 && bounds.height > 0) {
    vpEmbedView.setBounds({
      x: Math.round(bounds.x), y: Math.round(bounds.y),
      width: Math.round(bounds.width), height: Math.round(bounds.height),
    });
  }
  vpEmbedView.webContents.loadURL(parsed.toString()).catch(() => {});
  return true;
});
ipcMain.handle('vp-embed-bounds', (_e, bounds) => {
  if (!vpEmbedView || !bounds) return false;
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  vpEmbedView.setBounds({
    x: Math.round(bounds.x), y: Math.round(bounds.y),
    width: Math.round(bounds.width), height: Math.round(bounds.height),
  });
  return true;
});
ipcMain.handle('vp-embed-close', () => { vpEmbedDestroy(); return true; });

// ---------- Compressor ----------
// Files and folders (folders searched 5 levels deep, at most 500 files) → what the queue shows.
ipcMain.handle('cp-scan', async (_e, paths) => {
  const found = [];
  const walk = (p, depth) => {
    if (found.length >= 500) return;
    let st; try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      if (depth > 5) return;
      let names = []; try { names = fs.readdirSync(p); } catch { return; }
      for (const n of names.sort()) walk(path.join(p, n), depth + 1);
    } else if (st.isFile() && compressor.kindOf(p) && !/_small(\s\(\d+\))?\.[^.]+$/i.test(p)) found.push({ path: p, size: st.size });
  };
  for (const p of Array.isArray(paths) ? paths : []) if (typeof p === 'string') walk(p, 0);
  return Promise.all(found.map(async (f) => {
    const kind = compressor.kindOf(f.path);
    const info = kind === 'pdf' ? null : await probeMedia(f.path).catch(() => null);
    return { ...f, name: path.basename(f.path), kind, duration: info ? info.duration : 0, width: info ? info.width : null, height: info ? info.height : null };
  }));
});
ipcMain.handle('cp-size', (_e, p) => { try { return fs.statSync(String(p)).size; } catch { return null; } });

// ---------- Converter presets ----------
ipcMain.handle('conv-presets', () => presets.loadPresets(app.getPath('userData')));
ipcMain.handle('conv-edit-presets', () => shell.openPath(presets.userPresetsFile(app.getPath('userData'))));
// The preset editor (src/preset-editor.js): the list with what it needs to know, and saving it back.
ipcMain.handle('conv-presets-edit', () => ({ list: presets.loadPresets(app.getPath('userData')), ...presets.editorInfo(), magick: isWin ? !!magick().exe() : false }));
ipcMain.handle('conv-presets-save', (_e, list) => presets.savePresets(app.getPath('userData'), list));
// Settings → Converter → ImageMagick.
ipcMain.handle('magick-status', () => (isWin ? magick().status() : { installed: null, phase: 'idle', unsupported: true }));
ipcMain.handle('magick-get', async () => { if (!isWin) throw new Error('ImageMagick is fetched on Windows only.'); await magick().ensure({ force: true }); return magick().status(); });
ipcMain.handle('magick-remove', () => { if (isWin) { try { magick().remove(); } catch (e) { throw new Error(`Couldn't remove it (a conversion may be using it): ${e.message}`); } } return magick().status(); });
ipcMain.handle('conv-reset-presets', () => {
  presets.resetPresets(app.getPath('userData'));
  return presets.loadPresets(app.getPath('userData'));
});
ipcMain.handle('conv-engine', () => ({
  ffmpeg: converterFfmpeg() === FFMPEG ? 'ffmpeg-static' : 'File Converter ffmpeg 8.0.1',
  ghostscript: !!ghostscript(),
  office: isWin,
  magick: isWin ? magick().version() : null,
}));

// ---------- Media keys and the taskbar's play buttons ----------
// Windows sends the keyboard's media keys to whichever app last started playing, so a browser tab or
// another player could take them over while Nabbit was paused. While the player has a song loaded
// (playing or paused), Nabbit holds them itself (Settings → Window turns this off); with nothing
// loaded they're left to other apps. Windows' media overlay (and headphone buttons) still work
// through the page's media session.
const MEDIA_KEYS = { MediaPlayPause: 'playpause', MediaNextTrack: 'next', MediaPreviousTrack: 'prev', MediaStop: 'stop' };
const media = { has: false, playing: false, held: false, failed: [] };
// Nabbit shown or tucked away (double-press play / pause, or your own shortcut).
function toggleWindow() {
  if (!win || win.isDestroyed()) { showWindow(); return; }
  if (win.isVisible() && !win.isMinimized() && win.isFocused()) {
    if (readSettings().closeToTray !== false) win.hide(); else win.minimize();
  } else showWindow();
}
// A media key: play / pause pressed twice quickly shows or hides Nabbit (Settings: on by default), the
// second press putting playback back as it was.
let ppAt = 0;
function mediaKeyPressed(name, acc) {
  mediaKeyAt = Date.now();
  const send = (n) => { if (win && !win.isDestroyed()) win.webContents.send('media-key', n); };
  if (name === 'playpause' && readSettings().mediaDouble !== false && Date.now() - ppAt < 450) {
    ppAt = 0;
    send('playpause-undo'); // (the first press's play / pause, put back)
    toggleWindow();
    return;
  }
  if (name === 'playpause') ppAt = Date.now();
  send(name);
}
function applyMediaKeys() {
  const want = media.has && readSettings().mediaKeys !== false && !!win && !win.isDestroyed();
  if (want === media.held) return;
  media.held = want;
  media.failed = [];
  for (const [acc, name] of Object.entries(MEDIA_KEYS)) {
    try {
      if (want) {
        const ok = globalShortcut.register(acc, () => mediaKeyPressed(name, acc));
        if (!ok) media.failed.push(acc); // another app holds it (Windows' media controls still reach Nabbit)
      } else if (globalShortcut.isRegistered(acc)) globalShortcut.unregister(acc);
    } catch { media.failed.push(acc); }
  }
}
// The taskbar thumbnail's ⏮ ⏯ ⏭ buttons: small white icons drawn here (16 × 16, smoothed).
const thumbIcons = {};
function thumbIcon(kind) {
  if (thumbIcons[kind]) return thumbIcons[kind];
  const N = 16, S = 4, buf = Buffer.alloc(N * N * 4);
  const tri = (x, y, x0, x1, right) => { // a triangle from x0 to x1, its point right (or left), on 3..13
    if (x < x0 || x > x1) return false;
    const f = right ? (x - x0) / (x1 - x0) : (x1 - x) / (x1 - x0);
    return Math.abs(y - 8) <= 5 * (1 - f);
  };
  const shapes = {
    play: (x, y) => tri(x, y, 4, 13, true),
    pause: (x, y) => y >= 3 && y <= 13 && ((x >= 4 && x <= 7) || (x >= 9 && x <= 12)),
    next: (x, y) => tri(x, y, 3, 11, true) || (x >= 11 && x <= 13 && y >= 3 && y <= 13),
    prev: (x, y) => tri(x, y, 5, 13, false) || (x >= 3 && x <= 5 && y >= 3 && y <= 13),
  };
  const inside = shapes[kind];
  for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
    let n = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) if (inside(px + (sx + 0.5) / S, py + (sy + 0.5) / S)) n++;
    const a = Math.round((255 * n) / (S * S)), i = (py * N + px) * 4;
    buf[i] = a; buf[i + 1] = a; buf[i + 2] = a; buf[i + 3] = a; // BGRA, premultiplied white
  }
  return (thumbIcons[kind] = nativeImage.createFromBitmap(buf, { width: N, height: N }));
}
function applyThumbar() {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
  const send = (name) => () => { if (win && !win.isDestroyed()) win.webContents.send('media-key', name); };
  try {
    win.setThumbarButtons(!media.has ? [] : [
      { tooltip: 'Previous', icon: thumbIcon('prev'), click: send('prev') },
      { tooltip: media.playing ? 'Pause' : 'Play', icon: thumbIcon(media.playing ? 'pause' : 'play'), click: send('playpause') },
      { tooltip: 'Next', icon: thumbIcon('next'), click: send('next') },
    ]);
  } catch { /* the window isn't on the taskbar right now */ }
}
// Your own shortcuts that work everywhere (Settings → Keyboard shortcuts): { action: 'Ctrl+Alt+P', … }.
const GLOBAL_ACTIONS = ['playpause', 'next', 'prev', 'volup', 'voldown', 'mute', 'like', 'songid', 'show'];
let globalHeld = new Map(); // accelerator → action
let globalFailed = [];
function applyGlobalKeys() {
  for (const acc of globalHeld.keys()) { try { globalShortcut.unregister(acc); } catch { /* gone */ } }
  globalHeld = new Map();
  globalFailed = [];
  const keys = readSettings().globalKeys || {};
  for (const a of GLOBAL_ACTIONS) {
    const acc = typeof keys[a] === 'string' ? keys[a].trim() : '';
    if (!acc || globalHeld.has(acc) || Object.prototype.hasOwnProperty.call(MEDIA_KEYS, acc)) continue;
    try {
      const ok = globalShortcut.register(acc, () => {
        if (a === 'show') { toggleWindow(); return; }
        mediaKeyAt = Date.now();
        if (win && !win.isDestroyed()) win.webContents.send('media-key', a);
      });
      if (ok) globalHeld.set(acc, a); else globalFailed.push(a);
    } catch { globalFailed.push(a); }
  }
}
app.whenReady().then(() => applyGlobalKeys());
ipcMain.handle('global-keys-get', () => ({ keys: readSettings().globalKeys || {}, failed: globalFailed, mediaFailed: media.failed, double: readSettings().mediaDouble !== false }));
ipcMain.handle('global-keys-set', (_e, o = {}) => {
  const now = { ...(readSettings().globalKeys || {}) };
  for (const a of GLOBAL_ACTIONS) if (a in (o.keys || {})) { const v = String(o.keys[a] || '').trim(); if (v && /^[\w+ ,./\\[\]\-=;'`]{1,40}$/.test(v)) now[a] = v; else delete now[a]; }
  const patch = { globalKeys: now };
  if (typeof o.double === 'boolean') patch.mediaDouble = o.double;
  writeSettings(patch);
  applyGlobalKeys();
  return { keys: now, failed: globalFailed, mediaFailed: media.failed, double: readSettings().mediaDouble !== false };
});
ipcMain.handle('media-state', (_e, st = {}) => {
  const has = !!(st && st.has), playing = !!(st && st.playing);
  const changed = has !== media.has || playing !== media.playing;
  media.has = has; media.playing = playing;
  applyMediaKeys();
  if (changed) applyThumbar();
  return { held: media.held, failed: media.failed };
});
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* gone */ } });

// ---------- Stem splitter (Toolbox → Stems) ----------
// Splits songs into stems (vocals, drums, bass, ...) with a neural network run on this PC, in its own
// process (stems-worker.js, onnxruntime-node; the GPU through DirectML when it can). Like UVR: models
// aren't bundled; each is downloaded when you ask for it, into a folder you can move, and you can add
// your own .onnx models (UVR's MDX-Net ones are recognised by UVR's hash and parameter table; Demucs
// exports by their inputs). Your own models are used where they are, not copied.
const stemsLib = require('./stems');
const UVR_MODELS = 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/';
const STEM_CATALOG = [
  // First, so it's the one picked by default: the fastest here, and the cleanest vocals / instrumental.
  { id: 'kim-vocal-2', name: 'Kim Vocal 2', kind: 'mdx', size: 63.7e6, note: 'Recommended: the fastest, and the cleanest vocals and instrumental (by Kimberley Jensen).',
    files: [{ name: 'Kim_Vocal_2.onnx', url: `${UVR_MODELS}Kim_Vocal_2.onnx` }], fallback: { nFft: 7680, dimF: 3072, dimT: 8, compensate: 1.009, primary: 'Vocals' } },
  { id: 'htdemucs', name: 'Demucs v4 · 4 stems', kind: 'htdemucs', size: 170e6, stems: ['vocals', 'drums', 'bass', 'other', 'instrumental'],
    note: 'Vocals, drums, bass and other (and the instrumental: all but the vocals). For drums and bass; slower.',
    credit: "Meta's Demucs (MIT); ONNX export from Microsoft's WebNN stem separator",
    files: [
      { name: 'htdemucs_fwd.onnx', url: 'https://huggingface.co/webnn/stem-separator/resolve/main/onnx/htdemucs_fwd.onnx' },
      { name: 'htdemucs_fwd.onnx.data', url: 'https://huggingface.co/webnn/stem-separator/resolve/main/onnx/htdemucs_fwd.onnx.data' },
    ] },
  // UVR's MDX-Net models. fallback: their entry in UVR's parameter table, used if the table can't be fetched.
  { id: 'mdx-inst-hq3', name: 'UVR-MDX-NET Inst HQ 3', kind: 'mdx', size: 63.7e6, note: 'Instrumental and vocals: very clean instrumentals.',
    files: [{ name: 'UVR-MDX-NET-Inst_HQ_3.onnx', url: `${UVR_MODELS}UVR-MDX-NET-Inst_HQ_3.onnx` }], fallback: { nFft: 6144, dimF: 3072, dimT: 8, compensate: 1.022, primary: 'Instrumental' } },
  { id: 'mdx-voc-ft', name: 'UVR-MDX-NET Voc FT', kind: 'mdx', size: 63.7e6, note: 'Vocals and instrumental: clean vocals, for acapellas.',
    files: [{ name: 'UVR-MDX-NET-Voc_FT.onnx', url: `${UVR_MODELS}UVR-MDX-NET-Voc_FT.onnx` }], fallback: { nFft: 7680, dimF: 3072, dimT: 8, compensate: 1.021, primary: 'Vocals' } },
  { id: 'mdx-kara-2', name: 'UVR-MDX-NET Karaoke 2', kind: 'mdx', size: 50.3e6, note: 'Takes the lead vocal out and keeps the backing vocals. Best run on a vocals stem.',
    files: [{ name: 'UVR_MDXNET_KARA_2.onnx', url: `${UVR_MODELS}UVR_MDXNET_KARA_2.onnx` }], fallback: { nFft: 5120, dimF: 2048, dimT: 8, compensate: 1.065, primary: 'Instrumental', karaoke: true } },
];
for (const m of STEM_CATALOG) if (m.kind === 'mdx') m.credit = 'Ultimate Vocal Remover (UVR) model';
const stemsDir = () => { const d = readSettings().stemsModelDir; return d && typeof d === 'string' ? d : path.join(app.getPath('userData'), 'stem-models'); };
const stemsStoreFile = () => path.join(app.getPath('userData'), 'stem-models.json');
function stemsStore() {
  try { const s = JSON.parse(fs.readFileSync(stemsStoreFile(), 'utf8')); return { own: Array.isArray(s.own) ? s.own : [], params: s.params && typeof s.params === 'object' ? s.params : {} }; } catch { return { own: [], params: {} }; }
}
const stemsSave = (s) => { try { fs.writeFileSync(stemsStoreFile(), JSON.stringify(s, null, 2)); } catch { /* not saved */ } };
const ortInstalled = () => { try { require.resolve('onnxruntime-node'); return true; } catch { return false; } };
const catFile = (m, f = m.files[0]) => path.join(stemsDir(), f.name);
const catInstalled = (m) => m.files.every((f) => isFile(catFile(m, f)));
const stemsDownloads = new Map(); // id → { got, total, ctrl }

// UVR's table of MDX-Net model parameters, by hash (fetched the first time it's needed, kept a month).
const uvrTableFile = () => path.join(app.getPath('userData'), 'uvr-mdx-table.json');
async function uvrTable() {
  try {
    const st = fs.statSync(uvrTableFile());
    if (Date.now() - st.mtimeMs < 30 * 864e5) return JSON.parse(fs.readFileSync(uvrTableFile(), 'utf8'));
  } catch { /* fetch it */ }
  const base = 'https://raw.githubusercontent.com/TRvlvr/application_data/main/mdx_model_data/';
  const table = {};
  for (const f of ['model_data.json', 'model_data_new.json']) {
    try { const r = await net.fetch(base + f, { signal: AbortSignal.timeout(15000) }); if (r.ok) Object.assign(table, await r.json()); } catch { /* the other may do */ }
  }
  if (Object.keys(table).length) { try { fs.writeFileSync(uvrTableFile(), JSON.stringify(table)); } catch { /* not kept */ } return table; }
  try { return JSON.parse(fs.readFileSync(uvrTableFile(), 'utf8')); } catch { return {}; }
}
function fileHash(file) {
  const size = fs.statSync(file).size, n = Math.min(size, 10000 * 1024);
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, size - n); return stemsLib.uvrHash(buf); } finally { fs.closeSync(fd); }
}
async function mdxParamsFor(file) {
  const t = await uvrTable();
  return stemsLib.mdxParamsFromUvr(t[fileHash(file)]);
}

// Every model: the catalog's (installed or not) and your own.
function stemsModels() {
  const st = stemsStore();
  const cat = STEM_CATALOG.map((m) => {
    const dl = stemsDownloads.get(m.id);
    return { id: m.id, name: m.name, kind: m.kind, note: m.note, credit: m.credit, size: m.size, own: false,
      installed: catInstalled(m), downloading: dl ? { got: dl.got, total: dl.total } : null,
      stems: m.kind === 'mdx' ? stemNamesMdx(st.params[m.id] || m.fallback) : m.stems };
  });
  const own = st.own.map((m) => ({ id: m.id, name: m.name, kind: m.kind, note: m.path, size: (() => { try { return fs.statSync(m.path).size; } catch { return 0; } })(),
    own: true, installed: isFile(m.path), needsParams: m.kind === 'mdx' && !m.params,
    stems: m.kind === 'mdx' ? stemNamesMdx(m.params) : m.stems || stemsLib.DEMUCS_STEMS[4].concat('instrumental'), params: m.params || null }));
  return [...cat, ...own];
}
const stemNamesMdx = (p) => { const pr = (p && p.primary) || 'Vocals'; return [pr, stemsLib.secondaryOf(pr)]; };
// → { kind, file, params, name } for a model that's ready to use.
async function stemsModelFor(id) {
  const st = stemsStore();
  const c = STEM_CATALOG.find((m) => m.id === id);
  if (c) {
    if (!catInstalled(c)) throw new Error(`${c.name} isn't downloaded yet. Download it under Models.`);
    let params = null;
    if (c.kind === 'mdx') {
      params = st.params[c.id];
      if (!params) {
        params = (await mdxParamsFor(catFile(c)).catch(() => null)) || c.fallback;
        st.params[c.id] = params;
        stemsSave(st);
      }
    }
    return { kind: c.kind, file: catFile(c), params, name: c.name };
  }
  const o = st.own.find((m) => m.id === id);
  if (!o) throw new Error('That model was removed. Pick another one.');
  if (!isFile(o.path)) throw new Error(`${o.name} isn't at ${o.path} any more.`);
  if (o.kind === 'mdx' && !o.params) throw new Error(`${o.name} needs its settings (n_fft, dim_f, ...) first: see Models.`);
  return { kind: o.kind, file: o.path, params: o.params || (o.stems ? { stems: o.stems } : null), name: o.name };
}

// The worker process: started when needed, stopped after a minute and a half with nothing to do (so the
// model's memory, often on the GPU, is given back).
let stemsProc = null, stemsSeq = 0, stemsIdle = 0;
const stemsWait = new Map(); // id → { resolve, reject, on }
function stemsWorker() {
  if (stemsProc) return stemsProc;
  const { utilityProcess } = require('electron');
  const p = utilityProcess.fork(path.join(__dirname, 'stems-worker.js'), [], { serviceName: 'Nabbit stem splitter', stdio: 'pipe' });
  stemsProc = p;
  p.on('message', (m) => {
    const w = m && stemsWait.get(m.id);
    if (!w) return;
    if (m.type === 'done') { stemsWait.delete(m.id); w.resolve(m); } else if (m.type === 'error') { stemsWait.delete(m.id); w.reject(new Error(m.message)); } else if (w.on) w.on(m);
  });
  const logLine = (d) => { for (const w of stemsWait.values()) if (w.on) w.on({ type: 'log', line: String(d).trim() }); };
  if (p.stdout) p.stdout.on('data', logLine);
  if (p.stderr) p.stderr.on('data', logLine);
  p.on('exit', (code) => {
    if (stemsProc === p) stemsProc = null;
    for (const [id, w] of stemsWait) { stemsWait.delete(id); w.reject(new Error(code ? `The stem splitter stopped unexpectedly (code ${code}). If it happens on the GPU, try the CPU.` : 'Cancelled')); }
  });
  return p;
}
function stemsCall(msg, on) {
  clearTimeout(stemsIdle);
  const id = ++stemsSeq;
  const p = stemsWorker();
  return new Promise((resolve, reject) => {
    stemsWait.set(id, { resolve, reject, on });
    p.postMessage({ ...msg, id });
  }).finally(() => {
    if (!stemsWait.size) stemsIdle = setTimeout(() => { if (stemsProc && !stemsWait.size) { stemsProc.kill(); stemsProc = null; } }, 90000);
  });
}
app.on('will-quit', () => { if (stemsProc) try { stemsProc.kill(); } catch { /* gone */ } });

const STEM_FORMATS = {
  wav: { ext: 'wav', args: ['-c:a', 'pcm_s24le'] },
  flac: { ext: 'flac', args: ['-c:a', 'flac', '-sample_fmt', 's32'] },
  mp3: { ext: 'mp3', args: ['-c:a', 'libmp3lame', '-b:a', '320k'] },
};
const stemTitle = (n) => String(n).replace(/^./, (c) => c.toUpperCase());
// o: { input, model, outputs: [stem names] (none: all), format, device: 'gpu' | 'cpu', overlap, sample, outDir ('' = Music\Nabbit\Stems, or next to the song) }
tools.stems = async function stems(job, o) {
  if (!ortInstalled()) throw new Error('ONNX Runtime isn\'t installed yet. Run "npm install" in Nabbit\'s folder, then restart Nabbit.');
  const input = String(o.input || '');
  if (!isFile(input)) throw new Error('File not found.');
  const model = await stemsModelFor(String(o.model || ''));
  const fmt = STEM_FORMATS[o.format] || STEM_FORMATS.wav;
  const meta = await probeJson(input);
  const duration = Number(meta && meta.format && meta.format.duration) || 0;
  const tags = (meta && meta.format && meta.format.tags) || {};
  const title = tags.title || tags.TITLE || '';
  const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-stems-'));
  try {
    // 1. Decoded to 44.1 kHz stereo floats (what the models were trained on). A sample: 30 s from a third in.
    job.status('Reading the audio');
    const mix = path.join(tmp, 'mix.f32');
    const from = o.sample && duration > 40 ? Math.floor(duration / 3) : 0;
    const len = o.sample ? 30 : 0;
    await job.exec(FFMPEG, ['-hide_banner', '-y', ...(from ? ['-ss', String(from)] : []), '-i', input, ...(len ? ['-t', String(len)] : []),
      '-vn', '-ac', '2', '-ar', '44100', '-f', 'f32le', mix], { duration: len || duration, range: [0, 5] });
    // 2. Split.
    const want = (Array.isArray(o.outputs) ? o.outputs : []).map((s) => String(s).toLowerCase());
    let device = o.device === 'cpu' ? 'cpu' : 'gpu';
    job.status(`Splitting · ${model.name} · ${device === 'gpu' ? 'GPU' : 'CPU'}`);
    const id = stemsSeq + 1;
    const canceller = { kill: () => { if (stemsProc) stemsProc.postMessage({ cmd: 'cancel', target: id }); } };
    job.children.add(canceller);
    let res;
    try {
      res = await stemsCall({ cmd: 'run', model: model.file, kind: model.kind, params: model.params, device, overlap: Number(o.overlap) || 0.25,
        inFile: mix, outDir: path.join(tmp, 'out'), instrumental: model.kind !== 'mdx' && (!want.length || want.includes('instrumental')) }, (m) => {
        if (m.type === 'progress') job.progress(5 + 85 * m.p);
        else if (m.type === 'log' && m.line) job.log(m.line);
        else if (m.type === 'device' && m.device !== device) { device = m.device; job.status(`Splitting · ${model.name} · CPU`); }
      });
    } finally { job.children.delete(canceller); }
    if (job.cancelled) throw new Error('Cancelled');
    // 3. Each stem asked for, in "<name> - stems": next to the song, or in the folder you picked.
    const base = path.parse(input).name;
    // Your folder (Split vocals and instruments → Save to), else Music\Nabbit\Stems (or next to the song).
    const root = typeof o.outDir === 'string' && o.outDir && path.isAbsolute(o.outDir) && fs.existsSync(o.outDir) && fs.statSync(o.outDir).isDirectory() ? o.outDir : resultDir(input, 'wav', 'stems');
    const dir = path.join(root, `${base} - stems${o.sample ? ' (sample)' : ''}`);
    fs.mkdirSync(dir, { recursive: true });
    const keep = res.stems.filter((s) => !want.length || want.includes(s.name.toLowerCase()));
    if (!keep.length) throw new Error('None of the stems you picked come out of this model.');
    const outs = [];
    for (let i = 0; i < keep.length; i++) {
      const s = keep[i], label = stemTitle(s.name);
      const out = path.join(dir, `${base} (${label}).${fmt.ext}`);
      job.status(`Saving ${label}`);
      await job.exec(FFMPEG, ['-hide_banner', '-y', '-f', 'f32le', '-ar', '44100', '-ac', '2', '-i', s.file, '-i', input,
        '-map', '0:a', '-map_metadata', '1', ...(title ? ['-metadata', `title=${title} (${label})`] : []), ...fmt.args, out],
      { duration: len || duration, range: [90 + (10 * i) / keep.length, 90 + (10 * (i + 1)) / keep.length] });
      outs.push(out);
    }
    job.status(`Done · ${keep.length} stem${keep.length === 1 ? '' : 's'}${device === 'cpu' && o.device !== 'cpu' ? ' (on the CPU)' : ''}`);
    return outs;
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
};

ipcMain.handle('stems-models', () => ({ dir: stemsDir(), ort: ortInstalled(), models: stemsModels() }));
// Downloads a catalog model (every file it needs), with progress as 'stems-dl' { id, got, total }.
ipcMain.handle('stems-download', async (_e, id) => {
  const m = STEM_CATALOG.find((x) => x.id === id);
  if (!m || stemsDownloads.has(id)) return { ok: false };
  const ctrl = new AbortController();
  const st = { got: 0, total: m.size, ctrl };
  stemsDownloads.set(id, st);
  const tell = (extra = {}) => send('stems-dl', { id, got: st.got, total: st.total, ...extra });
  try {
    fs.mkdirSync(stemsDir(), { recursive: true });
    let done = 0;
    for (const f of m.files) {
      const dest = catFile(m, f);
      if (isFile(dest)) { done += fs.statSync(dest).size; st.got = done; continue; }
      const res = await net.fetch(f.url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`The download failed (${res.status}).`);
      const len = Number(res.headers.get('content-length')) || 0;
      if (len) st.total = Math.max(st.total, done + len);
      const part = `${dest}.part`;
      const fh = fs.openSync(part, 'w');
      let last = 0, wrote = 0;
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { value, done: end } = await reader.read();
          if (end) break;
          fs.writeSync(fh, value);
          wrote += value.length;
          st.got = done + wrote;
          if (Date.now() - last > 250) { last = Date.now(); tell(); }
        }
      } finally { fs.closeSync(fh); }
      if (len && wrote !== len) throw new Error('The download was cut off. Try again.');
      moveFile(part, dest);
      done += wrote;
    }
    // MDX-Net: its settings from UVR's table, by the file's hash.
    if (m.kind === 'mdx') {
      const s = stemsStore();
      s.params[m.id] = (await mdxParamsFor(catFile(m)).catch(() => null)) || m.fallback;
      stemsSave(s);
    }
    tell({ done: true });
    return { ok: true };
  } catch (err) {
    for (const f of m.files) fs.rm(`${catFile(m, f)}.part`, { force: true }, () => {});
    tell({ error: ctrl.signal.aborted ? 'Cancelled' : err.message });
    return { ok: false, error: err.message };
  } finally { stemsDownloads.delete(id); }
});
ipcMain.handle('stems-download-cancel', (_e, id) => { const d = stemsDownloads.get(id); if (d) d.ctrl.abort(); });
// A catalog model's files are deleted; your own model is only taken off the list (its file stays).
ipcMain.handle('stems-remove', (_e, id) => {
  const m = STEM_CATALOG.find((x) => x.id === id);
  if (m) { for (const f of m.files) fs.rmSync(catFile(m, f), { force: true }); return stemsModels(); }
  const s = stemsStore();
  s.own = s.own.filter((x) => x.id !== id);
  stemsSave(s);
  return stemsModels();
});
// Your own models (.onnx): what kind they are, and an MDX-Net model's settings from UVR's table.
ipcMain.handle('stems-add-own', async (_e, paths) => {
  let files = Array.isArray(paths) ? paths : null;
  if (!files) {
    const r = await dialog.showOpenDialog(win, { title: 'Add your own stem model', properties: ['openFile', 'multiSelections'], filters: [{ name: 'ONNX models', extensions: ['onnx'] }] });
    if (r.canceled) return { models: stemsModels(), added: [] };
    files = r.filePaths;
  }
  const s = stemsStore(), added = [], errors = [];
  for (const file of files) {
    if (!isFile(file) || !/\.onnx$/i.test(file)) { errors.push(`${path.basename(file)}: not an .onnx file`); continue; }
    if (s.own.some((x) => path.resolve(x.path) === path.resolve(file))) continue;
    const name = path.parse(file).name.replace(/_/g, ' ');
    let kind = null, params = null;
    try { params = await mdxParamsFor(file); } catch { /* not known */ }
    if (params) kind = 'mdx';
    else if (ortInstalled()) {
      try { const p = await stemsCall({ cmd: 'probe', model: file }); kind = p.kind; } catch (e) { errors.push(`${path.basename(file)}: ${e.message}`); continue; }
    } else kind = 'mdx'; // can't look inside without ONNX Runtime: assume UVR's kind, settings asked for
    if (!kind) { errors.push(`${path.basename(file)}: not a model Nabbit can use (MDX-Net or Demucs)`); continue; }
    const m = { id: `own-${crypto.randomBytes(5).toString('hex')}`, name, path: file, kind, params };
    s.own.push(m);
    added.push(m.id);
  }
  stemsSave(s);
  return { models: stemsModels(), added, errors };
});
// Settings for your own MDX-Net model that UVR's table doesn't know (or that you want to change).
ipcMain.handle('stems-own-params', (_e, id, p = {}) => {
  const s = stemsStore(), m = s.own.find((x) => x.id === id);
  if (!m) return stemsModels();
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  m.params = { nFft: num(p.nFft, 7680), dimF: num(p.dimF, 3072), dimT: num(p.dimT, 8), compensate: num(p.compensate, 1), primary: String(p.primary || 'Vocals').slice(0, 30) };
  if (p.name) m.name = String(p.name).slice(0, 80);
  stemsSave(s);
  return stemsModels();
});
// The models folder: moving it takes the downloaded models along.
ipcMain.handle('stems-dir', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Folder for stem models', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled) return { dir: stemsDir(), models: stemsModels() };
  const from = stemsDir(), to = r.filePaths[0];
  if (path.resolve(from) !== path.resolve(to)) {
    for (const m of STEM_CATALOG) for (const f of m.files) {
      const a = path.join(from, f.name), b = path.join(to, f.name);
      if (!isFile(a) || isFile(b)) continue;
      try { moveFile(a, b); } catch { try { fs.copyFileSync(a, b); fs.rmSync(a, { force: true }); } catch { /* left where it was */ } }
    }
    writeSettings({ stemsModelDir: to });
  }
  return { dir: stemsDir(), models: stemsModels() };
});

// ---------- Audio Tools → Change pitch and tempo (export) ----------
// Plays through the player (its tempo, pitch kept, and the pitch shifter); the export is ffmpeg, with
// Rubber Band when this ffmpeg has it (pitchtempo.js has the filter).
const pitchTempo = require('./pitchtempo');
let rubberbandHere = null;
function hasRubberband() {
  if (rubberbandHere !== null) return Promise.resolve(rubberbandHere);
  return new Promise((resolve) => execFile(FFMPEG, ['-hide_banner', '-filters'], { windowsHide: true, maxBuffer: 4 << 20 }, (err, out) => {
    rubberbandHere = !err && /\brubberband\b/.test(String(out));
    resolve(rubberbandHere);
  }));
}
// The offline render (pitchtempo-worker.js, a worker thread): the rhythm modes, and the engines ffmpeg
// doesn't have. raw: interleaved stereo f32 at sr. → resolves when outFile is written.
function ptRender(job, opts, onProgress) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'pitchtempo-worker.js'), { workerData: opts });
    const killer = { kill: () => { w.terminate(); } };
    if (job) job.children.add(killer);
    w.on('message', (m) => { if (m.progress != null && onProgress) onProgress(m.progress); else if (m.done) resolve(m); else if (m.error) reject(new Error(m.error)); });
    w.on('error', reject);
    w.on('exit', (code) => { if (job) job.children.delete(killer); if (code) reject(new Error(job && job.cancelled ? 'Cancelled' : `The render stopped (code ${code}).`)); });
  });
}
// The song as raw stereo f32 at its own rate (a temp file). → { raw, sr, duration, j (probe) }
async function ptDecode(job, input, dir, rate = 0) {
  const j = await probeJson(input);
  const streams = (j && j.streams) || [];
  const audio = streams.find((x) => x.codec_type === 'audio');
  if (!audio) throw new Error('This file has no audio.');
  const sr = rate > 0 ? Math.round(rate) : Math.max(8000, Math.min(192000, Number(audio.sample_rate) || 44100));
  const duration = Number(j.format && j.format.duration) || 0;
  const raw = path.join(dir, 'in.f32');
  const args = ['-hide_banner', '-y', '-i', input, '-map', '0:a:0', '-ac', '2', '-ar', String(sr), '-f', 'f32le', raw];
  if (job) await job.exec(FFMPEG, args, { duration, range: [0, 10] });
  else await new Promise((res, rej) => execFile(FFMPEG, args, { windowsHide: true, maxBuffer: 8 << 20 }, (err) => (err ? rej(new Error('Couldn\'t read the audio.')) : res())));
  return { raw, sr, duration, j, streams };
}
const PT_FFMPEG_ENGINES = ['pv', 'wsola'];
// A WAV file's slice markers (its 'cue ' chunk, as FL Studio / Edison / ACID save them), in seconds:
// only the chunk headers and the small chunks are read, not the audio.
function wavMarkersOf(file) {
  if (!/\.wav$/i.test(file) || !isFile(file)) return [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, h = Buffer.alloc(12);
    fs.readSync(fd, h, 0, 12, 0);
    if (h.toString('ascii', 0, 4) !== 'RIFF' || h.toString('ascii', 8, 12) !== 'WAVE') return [];
    const parts = [h];
    for (let at = 12, k = 0; at + 8 <= size && k < 200; k++) {
      const ch = Buffer.alloc(8);
      fs.readSync(fd, ch, 0, 8, at);
      const id = ch.toString('ascii', 0, 4), len = ch.readUInt32LE(4);
      if (id === 'fmt ' || id === 'cue ') { const body = Buffer.alloc(Math.min(len, 1 << 20)); fs.readSync(fd, body, 0, body.length, at + 8); parts.push(ch, body); }
      at += 8 + len + (len & 1);
    }
    return require('./rhythm').wavMarkers(Buffer.concat(parts));
  } catch { return []; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
}
ipcMain.handle('pt-markers', (_e, p) => (typeof p === 'string' && libKnown(p) ? wavMarkersOf(p) : []));
// o: { input, semis, tempo, record, format ('auto' | 'wav' | 'flac' | 'mp3'), engine, formantRatio,
//      voices, robotHz, force, rhythm: { mode, bpm, offset, targetBpm, sixteenths, amount } | null }
tools.pitchtempo = async function pitchtempoTool(job, o) {
  const input = String(o.input || '');
  if (!isFile(input)) throw new Error('Input file not found.');
  const semis = Math.max(-24, Math.min(24, Number(o.semis) || 0));
  const tempo = Math.max(0.25, Math.min(4, Number(o.tempo) || 1));
  const rhythm = o.rhythm && ['slice', 'slicemap', 'half', 'triplet', 'shaper'].includes(o.rhythm.mode) && (o.rhythm.mode !== 'shaper' || (o.rhythm.shape && Array.isArray(o.rhythm.shape.points))) ? { ...o.rhythm } : null;
  if (rhythm && (rhythm.mode === 'slice' || rhythm.mode === 'slicemap')) rhythm.markers = wavMarkersOf(input);
  // (Chord's notes are absolute: the pitch slider has moved them already.)
  const engine = typeof o.engine === 'string' ? o.engine : 'pv';
  const fr = Math.max(0.5, Math.min(2, Number(o.formantRatio) || 1));
  const voices = Array.isArray(o.voices) ? o.voices.map(Number).filter((v) => v > 0.2 && v < 5).slice(0, 8) : null;
  const targets = Array.isArray(o.targets) ? o.targets.map(Number).filter((v) => v >= 30 && v <= 2000).slice(0, 8) : null;
  const set = { semis, tempo, record: !!o.record };
  const fmt = masterFormat(input, o.format);
  const { name } = path.parse(input);
  const dir = resultDir(input, fmt.ext, 'pitch');
  const tag = [pitchTempo.label(set), rhythm ? { slice: 'slice stretch', slicemap: 'slice map', half: 'half-time', triplet: 'tripletized', shaper: 'shaped' }[rhythm.mode] : '',
    !set.record && engine !== 'pv' && engine !== 'wsola' ? { pro: 'pro', mono: 'mono', resynth: 'resynth', chord: 'chord' }[engine] : '',
    Math.abs(fr - 1) > 1e-3 ? `formant ${fr > 1 ? '+' : '−'}${Math.abs(Math.round(12 * Math.log2(fr) * 10) / 10)}` : ''].filter(Boolean).join(', ');
  if (!tag) throw new Error('Nothing is changed yet.');
  const out = uniquePath(dir, `${name} (${tag})`, fmt.ext);
  const part = `${out}.part`;
  const offline = !!rhythm || !PT_FFMPEG_ENGINES.includes(engine) || Math.abs(fr - 1) > 1e-3 || (voices && voices.length) || (targets && targets.length) || !!o.force;
  if (!offline) {
    // ffmpeg alone (Rubber Band when it has it).
    const j = await probeJson(input);
    const streams = (j && j.streams) || [];
    const audio = streams.find((x) => x.codec_type === 'audio');
    if (!audio) throw new Error('This file has no audio.');
    const sr = Number(audio.sample_rate) || 44100;
    const rb = await hasRubberband();
    const af = pitchTempo.filter({ ...set, sr, rubberband: rb });
    const cover = fmt.cover && streams.some((x) => x.codec_type === 'video' && x.disposition && x.disposition.attached_pic);
    const duration = Number(j.format && j.format.duration) || 0;
    const t = set.record ? pitchTempo.ratioOf(semis) : tempo;
    job.status(`Changing pitch and tempo${rb ? ' · Rubber Band' : ''}`);
    job.log(`Filter: ${af}`);
    try {
      await job.exec(FFMPEG, ['-hide_banner', '-y', '-i', input, '-map', '0:a:0', ...(cover ? ['-map', '0:v:0', '-c:v', 'copy', '-disposition:v', 'attached_pic'] : []),
        '-map_metadata', '0', '-af', af, ...fmt.args, '-f', { wav: 'wav', flac: 'flac', mp3: 'mp3' }[fmt.ext], part], { duration: duration / t });
      moveFile(part, out);
    } catch (e) { fs.rm(part, { force: true }, () => {}); throw e; }
    return [out];
  }
  // Rendered by Nabbit (the same engines as the preview).
  const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-pt-'));
  try {
    job.status('Reading the audio');
    const { raw, sr, streams } = await ptDecode(job, input, tmp);
    job.status(`Rendering${rhythm ? ' the rhythm' : ''}${engine !== 'pv' ? ` · ${engine}` : ''}`);
    const done = path.join(tmp, 'out.f32');
    await ptRender(job, { inFile: raw, outFile: done, sr, rhythm, tempo, record: set.record, engine, semis, formantRatio: fr, voices, targets, robotHz: Number(o.robotHz) || 0, force: !!o.force },
      (p) => job.progress(10 + 80 * p));
    if (job.cancelled) throw new Error('Cancelled');
    job.status('Saving');
    const cover = fmt.cover && streams.some((x) => x.codec_type === 'video' && x.disposition && x.disposition.attached_pic);
    try {
      await job.exec(FFMPEG, ['-hide_banner', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', '2', '-i', done, '-i', input, '-map', '0:a',
        ...(cover ? ['-map', '1:v:0', '-c:v', 'copy', '-disposition:v', 'attached_pic'] : []), '-map_metadata', '1', ...fmt.args,
        '-f', { wav: 'wav', flac: 'flac', mp3: 'mp3' }[fmt.ext], part], { range: [90, 100] });
      moveFile(part, out);
    } catch (e) { fs.rm(part, { force: true }, () => {}); throw e; }
    return [out];
  } finally { fs.rm(tmp, { recursive: true, force: true }, () => {}); }
};
// A rhythm mode's preview: the song with only its timing changed, as a WAV in the temp folder (pitch
// and tempo are then heard live on top). Kept per song and setting for this session.
const ptPreviews = new Map(); // key → path
ipcMain.handle('pitchtempo-rhythm-preview', async (_e, input, rhythm) => {
  if (!isFile(input) || !rhythm || !['slice', 'slicemap', 'half', 'triplet'].includes(rhythm.mode)) throw new Error('Nothing to preview.');
  const key = `${input}|${JSON.stringify(rhythm)}`;
  if (ptPreviews.has(key) && isFile(ptPreviews.get(key))) return ptPreviews.get(key);
  rhythm = { ...rhythm, markers: wavMarkersOf(input) };
  const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-ptp-'));
  try {
    const { raw, sr } = await ptDecode(null, input, tmp);
    const done = path.join(tmp, 'out.f32');
    await ptRender(null, { inFile: raw, outFile: done, sr, rhythm, tempo: 1, semis: 0 });
    const wav = path.join(app.getPath('temp'), `nabbit-rhythm-${crypto.randomBytes(4).toString('hex')}.wav`);
    await new Promise((res, rej) => execFile(FFMPEG, ['-hide_banner', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', '2', '-i', done, '-c:a', 'pcm_s16le', wav], { windowsHide: true }, (err) => (err ? rej(new Error('Couldn\'t save the preview.')) : res())));
    ptPreviews.set(key, wav);
    return wav;
  } finally { fs.rm(tmp, { recursive: true, force: true }, () => {}); }
});
// Live slice stretch / slice map: the song decoded at the player's rate (interleaved stereo f32) and
// where its slices are (the file's markers, the beat grid or the hits). The last song's audio is kept.
// → { sr, pcm (Buffer), cuts (samples), markers (how many the file has) }
let ptSliceSong = null; // { key, dir, raw, sr }
const ptSliceCuts = new Map();
ipcMain.handle('pt-slices', async (_e, input, o = {}) => {
  if (!isFile(input) || !libKnown(input)) throw new Error('Play the song first.');
  const rate = Math.max(8000, Math.min(192000, Number(o.sr) || 48000));
  const st = fs.statSync(input), key = `${input}|${st.size}|${st.mtimeMs}|${rate}`;
  if (!ptSliceSong || ptSliceSong.key !== key || !isFile(ptSliceSong.raw)) {
    if (ptSliceSong) fs.rm(ptSliceSong.dir, { recursive: true, force: true }, () => {});
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'nabbit-pts-'));
    try {
      const { raw, duration } = await ptDecode(null, input, dir, rate);
      if (duration > 25 * 60) throw new Error('Too long to slice live (over 25 minutes): use the export.');
      ptSliceSong = { key, dir, raw, sr: rate };
    } catch (e) { fs.rm(dir, { recursive: true, force: true }, () => {}); throw e; }
  }
  const markers = wavMarkersOf(input);
  const rhythm = { cutBy: ['hits', 'grid'].includes(o.cutBy) ? o.cutBy : undefined, bpm: Number(o.bpm) || 0, offset: Number(o.offset) || 0, markers, sensitivity: Number(o.sensitivity) || 1 };
  if (rhythm.cutBy === 'grid' && !(rhythm.bpm > 0)) throw new Error('The grid needs the BPM.');
  const ck = `${key}|${JSON.stringify(rhythm)}`;
  let cuts = ptSliceCuts.get(ck);
  if (!cuts) {
    cuts = (await ptRender(null, { inFile: ptSliceSong.raw, sr: rate, cutsOnly: true, rhythm })).cuts || [];
    ptSliceCuts.set(ck, cuts);
    if (ptSliceCuts.size > 16) ptSliceCuts.delete(ptSliceCuts.keys().next().value);
  }
  return { sr: rate, pcm: o.noPcm ? null : await fs.promises.readFile(ptSliceSong.raw), cuts, markers: markers.length };
});
app.on('will-quit', () => { if (ptSliceSong) { try { fs.rmSync(ptSliceSong.dir, { recursive: true, force: true }); } catch { /* gone */ } } });
app.on('will-quit', () => { for (const f of ptPreviews.values()) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } } });

ipcMain.handle('pitchtempo-engine', async () => ({ rubberband: await hasRubberband() }));

// A song's loudness every 5 ms (mono), for Audio Tools' beat-grid view (fine enough to line a grid
// up with the hits). → { rate: 200, peaks: Float32Array }
const ptWaveCache = new Map();
ipcMain.handle('pt-wave', async (_e, p) => {
  if (typeof p !== 'string' || !isFile(p) || !libKnown(p)) throw new Error('Play the song first.');
  const st = fs.statSync(p), key = `${p}|${st.size}|${st.mtimeMs}`;
  if (ptWaveCache.has(key)) return ptWaveCache.get(key);
  const buf = await new Promise((resolve, reject) => {
    const child = bgSpawn(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', p, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { windowsHide: true });
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error('Couldn\'t read the audio.'))));
  });
  const s = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2)), per = 40, n = Math.ceil(s.length / per);
  const peaks = new Float32Array(n);
  for (let i = 0; i < n; i++) { let m = 0; for (let j = i * per, e = Math.min(s.length, j + per); j < e; j++) { const v = Math.abs(s[j]); if (v > m) m = v; } peaks[i] = m / 32768; }
  const res = { rate: 200, peaks };
  ptWaveCache.set(key, res);
  if (ptWaveCache.size > 8) ptWaveCache.delete(ptWaveCache.keys().next().value);
  return res;
});
// Your music download folder in Local Files (once per folder; see libAddMusicFolder).
app.whenReady().then(() => setTimeout(libAddMusicFolder, 4000));

// ---------- Updates (updater.js): from GitHub Releases, one click ----------
// Checked a minute after start and every 6 hours (Settings → Startup → Check for updates). "Update"
// downloads the new installer, checks it against the release's latest.yml (when there is one), runs it
// quietly and quits: the installer puts the new version in place and opens Nabbit again.
const updater = require('./updater');
const UPDATE_REPO = 'N0lSES/Nabbit';
let upd = { state: 'idle', info: null, got: 0, total: 0, error: '', checkedAt: 0 };
// ---------- What's new (src/whats-new.js): this version's notes, shown once after an update ----------
// From CHANGELOG.md (packaged with the app): the "## <version>" section. Shown once per version, to
// people updating (not on a first install); Settings' version number shows it again any time.
function changelogSection(version) {
  let text = '';
  try { text = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8'); } catch { return null; }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^##\\s+v?${String(version).replace(/[.]/g, '\\.')}\\b`).test(l));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end).join('\n').trim() || null;
}
ipcMain.handle('whats-new', (_e, force = false) => {
  const v = app.getVersion();
  const st = readSettings();
  if (!force) {
    if (st.whatsNewSeen === v) return null;
    // A first install (no settings kept yet): nothing to catch up on.
    if (!st.whatsNewSeen && Object.keys(st).length < 3) { writeSettings({ whatsNewSeen: v }); return null; }
  }
  const notes = changelogSection(v);
  if (!notes) { if (!force) writeSettings({ whatsNewSeen: v }); return null; }
  return { version: v, notes };
});
ipcMain.handle('whats-new-seen', () => { writeSettings({ whatsNewSeen: app.getVersion() }); return true; });
const updView = () => ({ current: app.getVersion(), state: upd.state, version: upd.info ? upd.info.version : null, name: upd.info ? upd.info.name : null,
  notes: upd.info ? upd.info.notes : '', page: upd.info ? upd.info.page : '', got: upd.got, total: upd.total, error: upd.error, checkedAt: upd.checkedAt,
  auto: readSettings().updateCheck !== false, canInstall: app.isPackaged && process.platform === 'win32' });
const updTell = () => send('update-state', updView());
async function updCheck(manual = false) {
  if (!manual && readSettings().updateCheck === false) return updView();
  if (upd.state === 'downloading' || upd.state === 'installing') return updView();
  upd.state = 'checking'; upd.error = ''; updTell();
  try {
    const res = await net.fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': `Nabbit/${app.getVersion()}` }, signal: AbortSignal.timeout(20000) });
    if (res.status === 404) { upd = { ...upd, state: 'none', info: null }; }
    else if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    else {
      const info = updater.fromRelease(await res.json());
      upd = { ...upd, info: info && updater.newer(info.version, app.getVersion()) ? info : null };
      upd.state = upd.info ? 'available' : 'none';
    }
  } catch (e) { upd.state = 'error'; upd.error = `Couldn't check for updates: ${e.message}`; }
  upd.checkedAt = Date.now();
  updTell();
  return updView();
}
ipcMain.handle('update-state', () => updView());
ipcMain.handle('update-check', () => updCheck(true));
ipcMain.handle('update-auto', (_e, on) => { writeSettings({ updateCheck: !!on }); updTell(); return updView(); });
ipcMain.handle('update-install', async () => {
  const info = upd.info;
  if (!info) throw new Error('No update to install.');
  // Running from source (not installed): the release page instead.
  if (!app.isPackaged || process.platform !== 'win32') { shell.openExternal(info.page || `https://github.com/${UPDATE_REPO}/releases/latest`); return updView(); }
  if (upd.state === 'downloading' || upd.state === 'installing') return updView();
  const dir = path.join(app.getPath('temp'), 'nabbit-update');
  const file = path.join(dir, info.installer.name.replace(/[^\w .-]/g, '_'));
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  upd.state = 'downloading'; upd.got = 0; upd.total = info.installer.size; upd.error = ''; updTell();
  showSplash({ mode: 'update', version: info.version, message: `Updating to v${info.version}…`, detail: 'Connecting to GitHub Releases…', percent: 0, stage: 'CONNECTING', error: false });
  if (win && !win.isDestroyed() && win.isVisible()) win.hide();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const res = await net.fetch(info.installer.url, { headers: { 'User-Agent': `Nabbit/${app.getVersion()}` } });
    if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
    upd.total = Number(res.headers.get('content-length')) || upd.total;
    const hash = crypto.createHash('sha512');
    const out = fs.createWriteStream(file);
    let told = 0;
    for await (const chunk of res.body) {
      const b = Buffer.from(chunk);
      hash.update(b);
      if (!out.write(b)) await new Promise((r) => out.once('drain', r));
      upd.got += b.length;
      if (Date.now() - told > 250) {
        told = Date.now();
        updTell();
        const pct = upd.total ? Math.round((upd.got / upd.total) * 100) : 0;
        setSplash({ mode: 'update', version: info.version, message: `Downloading Nabbit v${info.version}…`, detail: `${mb(upd.got)}${upd.total ? ` of ${mb(upd.total)}` : ''}`, percent: pct, stage: 'DOWNLOADING' });
      }
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    if (info.installer.size && upd.got !== info.installer.size) throw new Error('the download was cut short');
    // Checked against the release's own list, when it has one.
    if (info.checksums) {
      setSplash({ mode: 'update', version: info.version, message: `Verifying Nabbit v${info.version}…`, detail: 'Checking SHA-512 signature…', percent: 100, stage: 'VERIFYING' });
      const yml = await (await net.fetch(info.checksums, { signal: AbortSignal.timeout(20000) })).text().catch(() => '');
      const want = updater.sha512For(yml, info.installer.name);
      if (want && want !== hash.digest('base64')) throw new Error("the download doesn't match the release (try again)");
    }
    upd.state = 'installing'; updTell();
    setSplash({ mode: 'update', version: info.version, message: `Installing Nabbit v${info.version}…`, detail: 'Nabbit will close and reopen automatically.', percent: 100, stage: 'INSTALLING' });
    // Quietly, then Nabbit opens again (the installer's --force-run).
    spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => { quitting = true; app.quit(); }, 800);
  } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch { /* gone */ }
    closeSplash();
    if (win && !win.isDestroyed()) showWindow();
    upd.state = 'available'; upd.error = `Update failed: ${e.message}`; updTell();
  }
  return updView();
});
app.whenReady().then(() => {
  // A finished update's installer, left in temp: removed.
  try { fs.rmSync(path.join(app.getPath('temp'), 'nabbit-update'), { recursive: true, force: true }); } catch { /* in use */ }
  setTimeout(() => updCheck().catch(() => {}), 60000);
  setInterval(() => updCheck().catch(() => {}), 6 * 3600 * 1000);
});