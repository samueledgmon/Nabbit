// The Video section's main-process side (split out of main.js): opening a video, the plan and the two
// streams the player plays (from a small server on this computer only), subtitles, the seek bar's
// previews, screenshots, where you were in each video, and the MV badge's moving-pictures check.
// main.js calls it once with what it needs (ctx); it gives back what main.js uses.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn, execFile } = require('child_process');

module.exports = function setupVideo(ctx) {
  const { app, ipcMain, dialog, FFMPEG, FFPROBE, bgSpawn, downloadDir, isFile, uniquePath, libKnown, libLoad, libSave } = ctx;
  const W = ctx.win; // (the window changes: asked each time)
  // ---------- Video section (src/video-player.js; plans in video-player.js) ----------
  // A file you open gets an id; the player asks for it by id (only files opened here are ever served).
  // Remuxed / transcoded streams come from a small server on this computer only (127.0.0.1, a random port
  // and key), ffmpeg's output fed to the player's Media Source; a seek past what's loaded starts a new one.
  const vpLib = require('./video-player.js');
  const vpOpen = new Map(); // id → { file, info }
  // Does a video move (the MV badge: only a real music video, not a still picture with the song under it)?
  // Its keyframes compared with ffmpeg (vpLib.motionOf), one video at a time in the background; the answer
  // kept in userData/mv-motion.json by the file, its size and date. → true | false | null (can't tell)
  let mvMotion = null, mvMotionTimer = null, mvMotionChain = Promise.resolve();
  const mvMotionFile = () => path.join(app.getPath('userData'), 'mv-motion.json');
  const mvMotionJobs = new Map();
  function mvMotionGet() {
    if (!mvMotion) { try { mvMotion = JSON.parse(fs.readFileSync(mvMotionFile(), 'utf8')); } catch { mvMotion = {}; } }
    return mvMotion;
  }
  function mvMotionKey(file) {
    try { const st = fs.statSync(file); return `${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}`; } catch { return null; }
  }
  function mvMotionSave() {
    clearTimeout(mvMotionTimer);
    mvMotionTimer = setTimeout(() => {
      const m = mvMotionGet(), keys = Object.keys(m);
      for (const k of keys.slice(0, Math.max(0, keys.length - 5000))) delete m[k]; // the newest 5000
      fs.promises.writeFile(mvMotionFile(), JSON.stringify(m)).catch(() => {});
    }, 1500);
  }
  const mvMotionKnown = (file) => { const k = mvMotionKey(file); return k && k in mvMotionGet() ? mvMotionGet()[k] : undefined; };
  function mvMotionRun(file, dense) {
    return new Promise((resolve) => {
      const child = bgSpawn(FFMPEG, vpLib.motionArgs(file, dense), { windowsHide: true });
      const parts = [];
      let size = 0;
      const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 30000);
      child.stdout.on('data', (d) => { if (size < 4e6) { parts.push(d); size += d.length; } });
      child.on('error', () => { clearTimeout(t); resolve(null); });
      child.on('close', () => { clearTimeout(t); resolve(vpLib.motionOf(Buffer.concat(parts, size))); });
    });
  }
  function videoMoves(file) {
    const k = mvMotionKey(file);
    if (!k) return Promise.resolve(null);
    const m = mvMotionGet();
    if (k in m) return Promise.resolve(m[k]);
    if (mvMotionJobs.has(k)) return mvMotionJobs.get(k);
    const job = (mvMotionChain = mvMotionChain.catch(() => {}).then(async () => {
      let r = await mvMotionRun(file, false);
      if (r && r.frames < 4) r = await mvMotionRun(file, true); // few keyframes (a short clip): every 2 s instead
      const v = r ? r.verdict : null;
      if (v !== null) { mvMotionGet()[k] = v; mvMotionSave(); }
      return v;
    })).finally(() => mvMotionJobs.delete(k));
    mvMotionJobs.set(k, job);
    return job;
  }
  // The renderer's ask: videos (from the library) → the answers known now; the rest checked in the background,
  // each sent as 'mv-motion' { file, moving } when it's in.
  ipcMain.handle('mv-motion', (_e, files) => {
    const out = {};
    for (const f of (Array.isArray(files) ? files : []).slice(0, 2000)) {
      if (typeof f !== 'string' || !libKnown(f)) continue;
      const v = mvMotionKnown(f);
      if (v !== undefined) { out[f] = v; continue; }
      videoMoves(f).then((moving) => { if (moving !== null && W() && !W().isDestroyed()) W().webContents.send('mv-motion', { file: f, moving }); }).catch(() => {});
    }
    return out;
  });
  // A song's YouTube music video: whether it moves, kept with the pick (u.yt.moving), from the downloaded
  // video or its cover loop (canvas). Sent to the renderer as 'mv-motion' { path, moving }.
  function ytMovingSet(p, id, moving) {
    if (typeof moving !== 'boolean') return;
    const L = libLoad(), u = L.user[p];
    if (!u || !u.yt || u.yt.id !== id || u.yt.moving === moving) return;
    u.yt = { ...u.yt, moving };
    libSave();
    if (W() && !W().isDestroyed()) W().webContents.send('mv-motion', { path: p, moving });
  }
  let vpCaps = {}; // what this computer's built-in player can show (hevc, av1): from the player
  let vpSrv = null, vpPort = 0;
  const vpKey = crypto.randomBytes(16).toString('hex');
  const vpKids = new Map(); // id → the ffmpeg streaming it now
  function vpServer() {
    if (vpSrv) return Promise.resolve(vpPort);
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname.startsWith('/api/') && typeof ctx.vapiHttp === 'function') {
          try { if (await ctx.vapiHttp(req, res, u)) return; } catch { res.writeHead(500); res.end(); return; }
        }
        // A seek bar preview: /t/<key>/<video id>/<n>.jpg
        const tm = /^\/t\/([0-9a-f]{32})\/([0-9a-f]{16})\/(\d{1,3})\.jpg$/.exec(u.pathname);
        if (tm) {
          const f = path.join(app.getPath('userData'), 'video-previews', tm[2], `${tm[3]}.jpg`);
          if (tm[1] !== vpKey || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
          fs.createReadStream(f).pipe(res);
          return;
        }
        // Artwork: a show's poster beside its files, or a still Nabbit took: /a/<key>/<id>.<ext>
        const am = /^\/a\/([0-9a-f]{32})\/([0-9a-f]{20})\.(jpg|jpeg|png|webp)$/.exec(u.pathname);
        if (am) {
          const f = artMap.get(am[2]);
          if (am[1] !== vpKey || !f || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'Content-Type': { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[am[3]], 'Cache-Control': 'max-age=86400' });
          fs.createReadStream(f).pipe(res);
          return;
        }
        const o = vpOpen.get(u.searchParams.get('id') || '');
        // The file as it is, for the player to read from here instead of file:// (Web Audio and WebGL
        // can then use it: the effects): /f?k=<key>&id=<video id>, with byte ranges for seeking.
        if (u.pathname === '/f') {
          if (u.searchParams.get('k') !== vpKey || !o) { res.writeHead(404); res.end(); return; }
          let size = 0;
          try { size = fs.statSync(o.file).size; } catch { res.writeHead(404); res.end(); return; }
          const type = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav' }[path.extname(o.file).slice(1).toLowerCase()] || 'application/octet-stream';
          const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };
          const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
          let a = 0, b = size - 1;
          if (m && (m[1] || m[2])) {
            if (m[1]) { a = Number(m[1]); if (m[2]) b = Math.min(size - 1, Number(m[2])); } else { a = Math.max(0, size - Number(m[2])); }
            if (a > b || a >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Access-Control-Allow-Origin': '*' }); res.end(); return; }
            res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
          } else res.writeHead(200, { ...head, 'Content-Length': size });
          if (req.method === 'HEAD' || !size) { res.end(); return; }
          const rs = fs.createReadStream(o.file, { start: a, end: b });
          rs.on('error', () => res.destroy());
          rs.pipe(res);
          req.on('close', () => rs.destroy());
          return;
        }
        if (u.pathname !== '/s' || u.searchParams.get('k') !== vpKey || !o) { res.writeHead(404); res.end(); return; }
        const ss = Math.max(0, Number(u.searchParams.get('ss')) || 0), a = Math.max(0, Number(u.searchParams.get('a')) || 0);
        const p = { mode: u.searchParams.get('m') === 'transcode' ? 'transcode' : 'remux', audio: ['copy', 'aac', 'none'].includes(u.searchParams.get('au')) ? u.searchParams.get('au') : 'aac' };
        const kind = u.searchParams.get('t') === 'a' ? 'a' : 'v', kk = `${o.id}|${kind}`;
        const old = vpKids.get(kk);
        if (old) old.kill('SIGKILL');
        const child = spawn(FFMPEG, vpLib.trackArgs(o.file, p, kind, ss, a, o.info), { windowsHide: true });
        vpKids.set(kk, child);
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        child.stdout.pipe(res);
        let err = '';
        child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
        child.on('close', (code) => { if (vpKids.get(kk) === child) vpKids.delete(kk); if (code && !child.killed) console.warn('Video stream:', err.trim().split('\n').pop()); res.end(); });
        child.on('error', () => res.end());
        req.on('close', () => { if (!child.killed) child.kill('SIGKILL'); });
      });
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => { vpSrv = srv; vpPort = srv.address().port; resolve(vpPort); });
    });
  }
  const vpFile = (id) => { const o = vpOpen.get(String(id)); if (!o) throw new Error('That video isn\'t open.'); return o; };
  const vpFileUrl = (p) => `file:///${p.replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')}`.replace(/^file:\/\/\/([A-Za-z])%3A/, 'file:///$1:');
  ipcMain.handle('vp-caps', (_e, c) => { vpCaps = { hevc: !!(c && c.hevc), av1: !(c && c.av1 === false) }; return true; });
  // Open a file: what's in it, how it'll play, its subtitles (in it, and beside it: same name .srt …).
  ipcMain.handle('vp-open', async (_e, file) => {
    if (!isFile(file)) throw new Error('File not found.');
    const json = await new Promise((resolve, reject) => execFile(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-show_chapters', '-of', 'json', file],
      { windowsHide: true, maxBuffer: 32 << 20 }, (err, out) => { if (err) reject(new Error('Couldn\'t read this file. Is it a video?')); else { try { resolve(JSON.parse(out)); } catch (e) { reject(e); } } }));
    const info = vpLib.probeInfo(json, file);
    if (!info.video && !info.audio.length) throw new Error('No picture or sound in this file.');
    // Subtitle files beside it ("Movie.srt", "Movie.en.srt" …).
    const { dir, name } = path.parse(file);
    let side = [];
    try { side = fs.readdirSync(dir).filter((f) => { const x = path.parse(f); return vpLib.SUB_EXT.includes(x.ext.slice(1).toLowerCase()) && (x.name === name || x.name.startsWith(`${name}.`)); }); } catch { /* none */ }
    info.external = side.slice(0, 20).map((f, i) => ({ n: i, file: path.join(dir, f), title: f.slice(name.length).replace(/^\./, '') || f }));
    const id = crypto.createHash('sha1').update(`${file}|${fs.statSync(file).mtimeMs}`).digest('hex').slice(0, 16);
    vpOpen.set(id, { id, file, info });
    if (vpOpen.size > 30) vpOpen.delete(vpOpen.keys().next().value);
    return { id, info, url: vpFileUrl(file), resume: vpResume()[file] || null };
  });
  // Where to play it from (the file itself, or a stream from ss with sound track a): { url, offset, mode }.
  // force: 'remux' / 'transcode' when the way planned didn't play.
  // web: the file from the local server (not file://), so the effects can use its sound and picture.
  ipcMain.handle('vp-src', async (_e, id, ss = 0, a = 0, force = null, web = false) => {
    const o = vpFile(id);
    const p = vpLib.plan(o.info, a, vpCaps);
    if (force === 'transcode' || (force === 'remux' && p.mode === 'direct')) { p.mode = force; p.audio = p.audio || vpLib.plan({ ...o.info, video: null, format: '' }, a).audio || 'none'; }
    if (p.mode === 'direct') return { mode: 'direct', url: web ? `http://127.0.0.1:${await vpServer()}/f?k=${vpKey}&id=${o.id}` : vpFileUrl(o.file), offset: 0, web: !!web };
    const T = Math.max(0, Math.min(Number(ss) || 0, (o.info.duration || 0) - 0.5));
    // (the picture and the sound as two streams, each placed at exactly where it starts: video-player.js)
    const run = {
      keyframe: (t) => new Promise((resolve) => execFile(FFMPEG, vpLib.keyframeArgs(o.file, t), { windowsHide: true, timeout: 8000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? null : vpLib.keyframeOf(out)))),
      delay: async (t) => { if (o.delay == null) o.delay = await vpDelay(o, t); return o.delay; },
      audioStart: (t) => new Promise((resolve) => execFile(FFMPEG, vpLib.audioStartArgs(o.file, t, Math.max(0, Number(a) || 0)), { windowsHide: true, timeout: 8000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? null : vpLib.keyframeOf(out)))),
    };
    const plan = await vpLib.planStreams(o.info, p, T, Math.max(0, Number(a) || 0), run);
    const port = await vpServer();
    const base = `http://127.0.0.1:${port}/s?k=${vpKey}&id=${o.id}&a=${Math.max(0, Number(a) || 0)}&m=${p.mode}&au=${p.audio}&r=${Date.now().toString(36)}`;
    vpLogLine(`${path.basename(o.file)} · ${p.mode} · ${plan.note} · ${plan.tracks.map((t) => `${t.kind} from ${t.ss.toFixed(3)} placed at ${t.offset.toFixed(3)}`).join(', ')}`);
    return { mode: p.mode, tracks: plan.tracks.map((t) => ({ kind: t.kind, mime: t.mime, offset: t.offset, url: `${base}&t=${t.kind}&ss=${t.ss.toFixed(3)}` })) };
  });
  function vpLogLine(text) {
    try {
      const lf = path.join(app.getPath('userData'), 'video-player-log.txt');
      if (fs.existsSync(lf) && fs.statSync(lf).size > 512 * 1024) fs.renameSync(lf, `${lf}.old`);
      fs.appendFileSync(lf, `[${new Date().toISOString()}] ${String(text).slice(0, 2000)}\n`);
    } catch { /* fine */ }
  }
  // How late a repack's picture starts (its first frame alone, repacked, then where ffprobe puts it).
  function vpDelay(o, at) {
    return new Promise((resolve) => {
      const one = [];
      const ff = spawn(FFMPEG, vpLib.delayProbeArgs(o.file, at, o.info), { windowsHide: true });
      ff.stdout.on('data', (d) => one.push(d));
      ff.on('error', () => resolve(0));
      ff.on('close', () => {
        const pr = spawn(FFPROBE, ['-v', 'error', '-i', 'pipe:0', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0'], { windowsHide: true });
        let out = '';
        pr.stdout.on('data', (d) => { out += d; });
        pr.on('error', () => resolve(0));
        pr.on('close', () => resolve(vpLib.firstPts(out)));
        pr.stdin.on('error', () => {});
        pr.stdin.end(Buffer.concat(one));
      });
      setTimeout(() => { try { ff.kill(); } catch { /* done */ } }, 8000);
    });
  }
  // The player's own measurements (after a seek: how far the picture shown is behind the sound), logged.
  ipcMain.handle('vp-log', (_e, text) => { vpLogLine(text); return true; });
  ipcMain.handle('vp-stop', (_e, id) => { for (const kind of ['v', 'a']) { const k = vpKids.get(`${id}|${kind}`); if (k) k.kill('SIGKILL'); } return true; });
  // Subtitles as WebVTT text: one in the file (n), or a file beside it (file).
  const vpSubCache = new Map();
  ipcMain.handle('vp-subs', async (_e, id, which = {}) => {
    const o = vpFile(id);
    const ext = which.file != null ? (o.info.external || []).find((x) => x.file === which.file) : null;
    const sub = which.n != null ? o.info.subs[Number(which.n)] : null;
    if (!ext && !sub) throw new Error('No such subtitles.');
    if (sub && sub.picture) throw new Error('These subtitles are pictures (Blu-ray / DVD): they can\'t be shown yet.');
    const key = `${o.id}|${ext ? ext.file : `s${sub.n}`}`;
    if (vpSubCache.has(key)) return vpSubCache.get(key);
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-i', ext ? ext.file : o.file];
    if (sub) args.push('-map', `0:s:${sub.n}`);
    args.push('-f', 'webvtt', 'pipe:1');
    const text = await new Promise((resolve, reject) => execFile(FFMPEG, args, { windowsHide: true, maxBuffer: 64 << 20, timeout: 120000 }, (err, out) => (err ? reject(new Error('Couldn\'t read these subtitles.')) : resolve(out))));
    const cues = vpLib.parseVtt(text);
    vpSubCache.set(key, cues);
    if (vpSubCache.size > 20) vpSubCache.delete(vpSubCache.keys().next().value);
    return cues;
  });
  // The seek bar's previews: small pictures through the video, made in the background (3 at a time) and
  // kept (by the file and when it changed); each sent as it's ready.
  const vpThumbJobs = new Map();
  ipcMain.handle('vp-thumbs', async (e, id) => {
    const o = vpFile(id);
    const port = await vpServer();
    if (!o.info.video || !o.info.duration) return { times: [], dir: '' };
    const times = vpLib.thumbTimes(o.info.duration);
    const dir = path.join(app.getPath('userData'), 'video-previews', o.id);
    fs.mkdirSync(dir, { recursive: true });
    const have = times.map((_, i) => fs.existsSync(path.join(dir, `${i}.jpg`)));
    for (const [k, j] of vpThumbJobs) if (k !== o.id) { j.stop = true; vpThumbJobs.delete(k); } // (only the open one)
    if (!vpThumbJobs.has(o.id) && have.includes(false)) {
      const job = { stop: false };
      vpThumbJobs.set(o.id, job);
      const todo = times.map((t, i) => [t, i]).filter(([, i]) => !have[i]);
      const one = () => {
        const next = todo.shift();
        if (!next || job.stop) return Promise.resolve();
        const [t, i] = next, out = path.join(dir, `${i}.jpg`);
        return new Promise((r) => execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', t.toFixed(2), '-i', o.file, '-frames:v', '1', '-vf', 'scale=224:-2', '-q:v', '6', `${out}.tmp.jpg`],
          { windowsHide: true, timeout: 30000 }, (err) => {
            if (!err) { try { fs.renameSync(`${out}.tmp.jpg`, out); if (!e.sender.isDestroyed()) e.sender.send('vp-thumb', { id: o.id, i }); } catch { /* gone */ } }
            r();
          })).then(one);
      };
      Promise.all([one(), one(), one()]).then(() => vpThumbJobs.delete(o.id));
    }
    return { times, dir: `http://127.0.0.1:${port}/t/${vpKey}/${o.id}`, have };
  });
  // ---------- Artwork for the home screen: stills from the videos, and shows' own posters ----------
  // Stills are taken by ffmpeg (the most typical of 30 frames around the time, so not a black one),
  // 480 wide, kept in userData/video-art by the file, its size and date and the time. Two at a time, the
  // newest asked first (what's on screen now).
  const artDir = () => path.join(app.getPath('userData'), 'video-art');
  const artMap = new Map(); // id → the image file the server may hand out
  const sha = (x, n) => crypto.createHash('sha1').update(x).digest('hex').slice(0, n);
  async function artUrl(f) {
    const id = sha(f, 20);
    artMap.set(id, f);
    const port = await vpServer();
    return `http://127.0.0.1:${port}/a/${vpKey}/${id}${(path.extname(f).toLowerCase() || '.jpg')}`;
  }
  const stillQueue = [];
  let stillRunning = 0;
  function stillRun(fn) {
    return new Promise((resolve) => { stillQueue.push([fn, resolve]); stillPump(); });
  }
  function stillPump() {
    while (stillRunning < 2 && stillQueue.length) {
      const [fn, resolve] = stillQueue.pop();
      stillRunning++;
      Promise.resolve().then(fn).then(resolve, () => resolve(null)).finally(() => { stillRunning--; stillPump(); });
    }
  }
  const durCache = new Map();
  function durationOf(file) {
    if (durCache.has(file)) return durCache.get(file);
    const p = new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { windowsHide: true, timeout: 15000 },
      (err, out) => resolve(err ? 0 : Number(String(out).trim()) || 0)));
    durCache.set(file, p);
    return p;
  }
  const stillJobs = new Map();
  // at: seconds, or a share of the video (0–1, as a string: '0.2')
  async function stillAt(file, at) {
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    let t = Number(at) || 0;
    if (typeof at === 'string') { const d = await durationOf(file); t = d ? d * Math.max(0, Math.min(0.98, Number(at) || 0)) : 30; }
    t = Math.max(0, Math.round(t / 5) * 5);
    const out = path.join(artDir(), `${sha(`${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}|${t}`, 24)}.jpg`);
    if (fs.existsSync(out)) return artUrl(out);
    if (stillJobs.has(out)) return stillJobs.get(out);
    const job = stillRun(() => new Promise((resolve) => {
      fs.mkdirSync(artDir(), { recursive: true });
      execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', String(t), '-i', file, '-map', '0:v:0', '-vf', 'thumbnail=n=30,scale=480:-2', '-frames:v', '1', '-q:v', '5', `${out}.tmp.jpg`],
        { windowsHide: true, timeout: 45000 }, (err) => {
          if (err) { fs.rm(`${out}.tmp.jpg`, { force: true }, () => {}); resolve(null); return; }
          try { fs.renameSync(`${out}.tmp.jpg`, out); } catch { resolve(null); return; }
          resolve(artUrl(out));
        });
    })).finally(() => stillJobs.delete(out));
    stillJobs.set(out, job);
    return job;
  }
  ipcMain.handle('vp-still', (_e, file, at) => (typeof file === 'string' ? stillAt(file, at) : null));
  // A short run of stills across a video (8: 10% … 90%), for a preview while the pointer is on it.
  ipcMain.handle('vp-strip', async (_e, file) => {
    if (typeof file !== 'string') return [];
    const urls = await Promise.all([0.1, 0.2, 0.32, 0.44, 0.56, 0.68, 0.8, 0.9].map((f) => stillAt(file, String(f))));
    return urls.filter(Boolean);
  });
  // A show's picture: its own (poster.jpg, folder.jpg, fanart.jpg… beside its episodes, or in the
  // folders just above), wide ones first for the home screen's tiles; else a still of its first episode.
  const ART_NAMES = /^(fanart|backdrop|landscape|background|poster|folder|cover|show|thumb)\.(jpe?g|png|webp)$/i;
  const WIDE = /^(fanart|backdrop|landscape|background)\./i;
  ipcMain.handle('vp-poster', async (_e, files) => {
    const list = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string').slice(0, 40);
    if (!list.length) return null;
    const dirs = [];
    for (const f of list) {
      let d = path.dirname(f);
      for (let i = 0; i < 3 && d && !dirs.includes(d); i++) { dirs.push(d); const up = path.dirname(d); if (up === d) break; d = up; }
    }
    const found = [];
    for (const d of dirs) {
      try { for (const n of fs.readdirSync(d)) if (ART_NAMES.test(n)) found.push(path.join(d, n)); } catch { /* gone */ }
    }
    found.sort((a, b) => Number(WIDE.test(path.basename(b))) - Number(WIDE.test(path.basename(a))));
    if (found.length) return { url: await artUrl(found[0]), own: true, wide: WIDE.test(path.basename(found[0])) };
    const url = await stillAt(list[0], '0.25');
    return url ? { url, own: false, wide: true } : null;
  });
  // ---------- ReShade effects (src/reshade-fx.js): a .fx file and what it needs from beside it ----------
  // Its #includes (the folder it's in, the one above, a Shaders folder there) and its pictures (LUTs:
  // there, or in a Textures folder beside), all read here and handed over as text and data URLs.
  const FX_IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', webp: 'image/webp', gif: 'image/gif' };
  function fxRead(file) {
    if (typeof file !== 'string' || !/\.fx$/i.test(file) || !isFile(file)) throw new Error('That isn\'t a .fx effect file (or it isn\'t there any more).');
    const source = fs.readFileSync(file, 'utf8');
    const dir = path.dirname(file), up = path.dirname(dir);
    const lib = fxFolder();
    const base = [dir, up, path.join(up, 'Shaders'), path.join(dir, 'Shaders'), path.join(dir, 'include'), path.join(up, 'include'), ...(lib ? fxRoots(lib) : [])];
    const includes = {}, images = {};
    const find = (name, near) => {
      const rel = name.replace(/\\/g, '/'); // ("qUINT\Global.fxh": either slash)
      for (const d of [...near, ...base]) {
        for (const c of [path.join(d, rel), path.join(d, path.basename(rel))]) { try { if (fs.statSync(c).isFile()) return c; } catch { /* not here */ } }
      }
      return null;
    };
    const scan = (text, from, depth) => {
      for (const m of text.matchAll(/#\s*include\s*["<]([^">]+)[">]/g)) {
        const key = m[1].split(/[\\/]/).pop().toLowerCase();
        if (key in includes || key === 'reshade.fxh' || key === 'reshadeui.fxh') continue;
        const p = find(m[1], [path.dirname(from)]);
        if (!p) continue;
        let t = '';
        try { t = fs.readFileSync(p, 'utf8'); } catch { continue; }
        includes[key] = t;
        if (depth < 16) scan(t, p, depth + 1);
      }
      for (const m of text.matchAll(/\bsource\s*=\s*"([^"]+)"/g)) {
        const key = m[1].split(/[\\/]/).pop().toLowerCase(), ext = key.split('.').pop();
        if (key in images || !FX_IMG[ext]) continue;
        const near = path.dirname(from);
        const p = find(m[1], [near, path.join(near, 'Textures'), path.join(path.dirname(near), 'Textures'), path.join(up, 'Textures'), ...(lib ? [path.join(lib, 'Textures'), path.join(path.dirname(lib), 'Textures')] : [])]);
        if (!p) continue;
        try { const b = fs.readFileSync(p); if (b.length <= 32e6) images[key] = `data:${FX_IMG[ext]};base64,${b.toString('base64')}`; } catch { /* unreadable */ }
      }
    };
    scan(source, file, 0);
    return { file, name: path.basename(file).replace(/\.fx$/i, ''), source, includes, images };
  }
  ipcMain.handle('vp-fx-load', (_e, file) => fxRead(file));
  // Your ReShade shaders folder (kept in fx-folder.json): its effects listed, to add with a click.
  // The folder can be reshade-shaders itself or its Shaders folder; effects in folders inside it count.
  const fxFolderFile = () => path.join(app.getPath('userData'), 'fx-folder.json');
  function fxFolder() {
    try { const f = JSON.parse(fs.readFileSync(fxFolderFile(), 'utf8')).folder; return typeof f === 'string' && fs.statSync(f).isDirectory() ? f : null; } catch { return null; }
  }
  const fxRoots = (f) => { const sh = path.join(f, 'Shaders'); try { if (fs.statSync(sh).isDirectory()) return [sh]; } catch { /* f is it */ } return [f]; };
  function fxList() {
    const folder = fxFolder();
    if (!folder) return null;
    const effects = [], seen = new Set();
    const walk = (d, rel, depth) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (effects.length >= 3000 || e.name.startsWith('.')) continue;
        const full = path.join(d, e.name);
        if (e.isDirectory()) { if (depth < 3 && !/^textures$/i.test(e.name)) walk(full, rel ? `${rel}/${e.name}` : e.name, depth + 1); continue; }
        if (!/\.fx$/i.test(e.name) || seen.has(full.toLowerCase())) continue;
        seen.add(full.toLowerCase());
        effects.push({ file: full, name: e.name.replace(/\.fx$/i, ''), dir: rel });
      }
    };
    for (const r of fxRoots(folder)) walk(r, '', 0);
    effects.sort((a, b) => vpLib.naturalCmp(a.name.toLowerCase(), b.name.toLowerCase()));
    return { folder, effects };
  }
  ipcMain.handle('vp-fx-folder', () => fxList());
  ipcMain.handle('vp-fx-folder-pick', async () => {
    const res = await dialog.showOpenDialog(W(), { title: 'Your ReShade shaders folder (reshade-shaders, or its Shaders folder)', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    fs.writeFileSync(fxFolderFile(), JSON.stringify({ folder: res.filePaths[0] }));
    return fxList();
  });
  ipcMain.handle('vp-fx-folder-forget', () => { try { fs.unlinkSync(fxFolderFile()); } catch { /* none */ } return true; });
  ipcMain.handle('vp-fx-pick', async () => {
    const res = await dialog.showOpenDialog(W(), { title: 'A ReShade effect (.fx)', properties: ['openFile'], filters: [{ name: 'ReShade effects', extensions: ['fx'] }] });
    if (res.canceled || !res.filePaths[0]) return null;
    return fxRead(res.filePaths[0]);
  });
  // A screenshot of the frame at t (the original's full picture), into "Nabbit Screenshots" in your
  // downloads folder.
  ipcMain.handle('vp-shot', async (_e, id, t) => {
    const o = vpFile(id);
    const at = Math.max(0, Number(t) || 0);
    const dir = path.join(downloadDir(), 'Nabbit Screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const out = uniquePath(dir, `${path.parse(o.file).name} ${vpLib.clock(at).replace(/:/g, '-')}`, 'png');
    await new Promise((resolve, reject) => execFile(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', at.toFixed(3), '-i', o.file, '-frames:v', '1', out],
      { windowsHide: true, timeout: 60000 }, (err) => (err ? reject(new Error('Couldn\'t take the screenshot.')) : resolve())));
    return out;
  });
  // Where you were in each video (picked up when you open it again), kept in video-resume.json.
  let vpResumeData = null, vpResumeT = 0;
  const vpResumeFile = () => path.join(app.getPath('userData'), 'video-resume.json');
  function vpResume() {
    if (!vpResumeData) { try { vpResumeData = JSON.parse(fs.readFileSync(vpResumeFile(), 'utf8')) || {}; } catch { vpResumeData = {}; } }
    return vpResumeData;
  }
  ipcMain.handle('vp-progress', (_e, file, t, d) => {
    if (typeof file !== 'string' || !vpOpen.size || ![...vpOpen.values()].some((o) => o.file === file)) return false;
    const r = vpResume();
    t = Math.max(0, Number(t) || 0); d = Math.max(0, Number(d) || 0);
    r[file] = { t, d, at: Date.now(), done: d > 0 && t > d - Math.min(60, d * 0.05) };
    // (the 3000 most recent: enough for every episode of a few long shows)
    const keys = Object.keys(r).sort((x, y) => r[y].at - r[x].at);
    for (const k of keys.slice(3000)) delete r[k];
    clearTimeout(vpResumeT);
    vpResumeT = setTimeout(() => { try { fs.writeFileSync(vpResumeFile(), JSON.stringify(r)); } catch { /* next time */ } }, 1500);
    return true;
  });
  // The sidebar's Continue watching: what you were in the middle of (your shows and other videos: vp-shows).
  ipcMain.handle('vp-list', () => {
    const r = vpResume();
    const going = Object.entries(r).filter(([f, x]) => !x.done && x.t > 10 && isFile(f)).sort((a, b) => b[1].at - a[1].at).slice(0, 12)
      .map(([f, x]) => ({ file: f, name: path.basename(f), t: x.t, d: x.d, ep: vpLib.episodeOf(f) }));
    return { going, files: [], root: downloadDir() };
  });
  // Off Continue watching: where you were in it forgotten (the file itself is left alone).
  ipcMain.handle('vp-forget', (_e, file) => {
    const r = vpResume();
    if (typeof file !== 'string' || !r[file]) return false;
    delete r[file];
    clearTimeout(vpResumeT);
    try { fs.writeFileSync(vpResumeFile(), JSON.stringify(r)); } catch { /* next time */ }
    return true;
  });
  // ---------- Next and previous: the other videos in its folder, in watching order ----------
  // At the end of a folder, on into the next folder beside it ("Season 2" → "Season 3"); at its start,
  // back to the last of the one before.
  const isVid = (n) => vpLib.VIDEO_EXT.includes(path.extname(n).slice(1).toLowerCase()) && !/\.part$|\.tmp\./i.test(n);
  const vidsIn = (d) => { try { return vpLib.watchOrder(fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile() && isVid(e.name)).map((e) => path.join(d, e.name))); } catch { return []; } };
  const dirsIn = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(d, e.name)).sort(vpLib.naturalCmp); } catch { return []; } };
  function nearOf(file) {
    const dir = path.dirname(file), here = vidsIn(dir), i = here.findIndex((f) => f === file);
    let prev = i > 0 ? here[i - 1] : null, next = i >= 0 && i < here.length - 1 ? here[i + 1] : null;
    if (!next || !prev) {
      const sibs = dirsIn(path.dirname(dir)), j = sibs.indexOf(dir);
      if (j >= 0) {
        if (!next) for (const d of sibs.slice(j + 1)) { const v = vidsIn(d); if (v.length) { next = v[0]; break; } }
        if (!prev) for (const d of sibs.slice(0, j).reverse()) { const v = vidsIn(d); if (v.length) { prev = v[v.length - 1]; break; } }
      }
    }
    const one = (f) => (f ? { file: f, name: path.basename(f), ep: vpLib.episodeOf(f) } : null);
    return { prev: one(prev), next: one(next), index: i, count: here.length };
  }
  ipcMain.handle('vp-near', (_e, file) => (typeof file === 'string' && isFile(file) ? nearOf(file) : { prev: null, next: null }));

  // ---------- Your shows: the videos in your video folders, as shows → seasons → episodes ----------
  // Folders kept in video-folders.json (at first: only Nabbit's own Videos folder, with its downloads,
  // conversions and trims; Windows' Videos folder isn't looked through unless you add it).
  const vfFile = () => path.join(app.getPath('userData'), 'video-folders.json');
  const nabbitVideos = () => path.dirname(downloadDir());
  function videoFolders() {
    try {
      const j = JSON.parse(fs.readFileSync(vfFile(), 'utf8'));
      if (Array.isArray(j.folders)) {
        let f = j.folders.filter((x) => typeof x === 'string');
        // (lists saved before v2 had Windows' Videos folder put in by Nabbit itself: taken out)
        if (j.v !== 2) { let win = ''; try { win = path.resolve(app.getPath('videos')).toLowerCase(); } catch { /* none */ } f = f.filter((x) => path.resolve(x).toLowerCase() !== win); saveFolders(f); }
        return f;
      }
    } catch { /* first time */ }
    return [nabbitVideos()];
  }
  function saveFolders(folders) { try { fs.writeFileSync(vfFile(), JSON.stringify({ v: 2, folders })); } catch { /* not kept */ } }
  let vfScan = null; // { at, files, folders: the list it was made from }
  async function scanVideos(force) {
    const folders = videoFolders();
    if (!force && vfScan && Date.now() - vfScan.at < 600e3 && JSON.stringify(vfScan.folders) === JSON.stringify(folders)) return vfScan;
    const files = [], seen = new Set();
    const walk = async (d, depth) => {
      if (files.length >= 20000) return;
      let real = d;
      try { real = await fs.promises.realpath(d); } catch { /* as it is */ }
      if (seen.has(real.toLowerCase())) return;
      seen.add(real.toLowerCase());
      let ents = [];
      try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const en of ents) {
        if (en.name.startsWith('.') || en.name.startsWith('$')) continue;
        const p = path.join(d, en.name);
        if (en.isDirectory()) { if (depth < 6 && en.name !== 'Nabbit Screenshots') await walk(p, depth + 1); continue; }
        if (!isVid(en.name)) continue;
        try { const st = await fs.promises.stat(p); if (st.size > 1e6) files.push({ file: p, name: en.name, size: st.size, at: st.mtimeMs }); } catch { /* gone */ }
      }
    };
    for (const f of folders) await walk(f, 0);
    vfScan = { at: Date.now(), files, folders };
    return vfScan;
  }
  const seenOf = (r, f) => (r[f] ? { t: r[f].t, d: r[f].d, done: !!r[f].done } : null);
  ipcMain.handle('vp-shows', async (_e, force) => {
    const sc = await scanVideos(!!force), r = vpResume();
    const g = vpLib.groupShows(sc.files.map((f) => ({ ...f, seen: seenOf(r, f.file) })));
    for (const sh of g.shows) {
      const eps = sh.seasons.flatMap((x) => x.eps);
      sh.watched = eps.filter((e) => e.seen && e.seen.done).length;
      // (where to carry on: after the last one you finished or were in, else the first)
      let k = -1;
      eps.forEach((e, i) => { if (e.seen && (e.seen.done || e.seen.t > 10)) k = e.seen.done ? i + 1 : i; });
      sh.upNext = eps[Math.max(0, Math.min(k, eps.length - 1))].file;
      sh.at = Math.max(0, ...eps.map((e) => (r[e.file] ? r[e.file].at : 0)));
    }
    g.rest.sort((a, b) => b.at - a.at);
    // (a film, by its name: the home page's Movies)
    return { folders: sc.folders, shows: g.shows, rest: g.rest.slice(0, 3000).map((f) => ({ ...f, seen: seenOf(r, f.file), movie: vpLib.movieOf(f.file) })), count: sc.files.length };
  });
  ipcMain.handle('vp-folder-add', async () => {
    const res = await dialog.showOpenDialog(W(), { title: 'A folder with your videos or shows', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const folders = videoFolders(), d = path.resolve(res.filePaths[0]);
    if (!folders.some((x) => x.toLowerCase() === d.toLowerCase())) folders.push(d);
    saveFolders(folders);
    vfScan = null;
    return folders;
  });
  ipcMain.handle('vp-folder-remove', (_e, dir) => {
    const folders = videoFolders().filter((x) => x !== dir);
    saveFolders(folders);
    vfScan = null;
    return folders;
  });
  // Marked watched (or not) by hand.
  ipcMain.handle('vp-mark', (_e, file, done) => {
    if (typeof file !== 'string' || !isFile(file)) return false;
    const r = vpResume();
    if (done) r[file] = { t: (r[file] && r[file].d) || 1, d: (r[file] && r[file].d) || 1, at: Date.now(), done: true };
    else delete r[file];
    clearTimeout(vpResumeT);
    try { fs.writeFileSync(vpResumeFile(), JSON.stringify(r)); } catch { /* next time */ }
    return true;
  });
  ipcMain.handle('vp-pick', async () => {
    const r = await dialog.showOpenDialog(W(), { title: 'Open a video', properties: ['openFile'], filters: [{ name: 'Videos', extensions: vpLib.VIDEO_EXT }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  return { vpLib, videoMoves, ytMovingSet, vpServer, vpServerInfo: () => ({ port: vpPort, baseUrl: vpPort ? `http://127.0.0.1:${vpPort}` : '' }) };
};
