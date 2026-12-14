// The Video section (Toolbox / Player / Video): a video player for your own files.
// main.js opens a file (ffprobe), says how it plays (video-player.js: as it is, repacked as it plays, or
// converted as it plays), streams it, reads its subtitles, makes the seek bar's previews and screenshots,
// and keeps where you were in each. Here: the sidebar (what you were watching, your downloads), the
// player and its controls, subtitles drawn over the picture, the A-B loop (→ the Trimmer), keys.
(() => {
  const api = window.api;
  // (the mini player: the player moved into its own small window; its parts are looked up there then)
  let pipWin = null;
  const $ = (id) => document.getElementById(id) || (pipWin && pipWin.document.getElementById(id));
  if (!api || !api.vpOpen || !$('vp')) return;
  const video = $('vp-video'), stage = $('vp-stage');
  const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const clean = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const clock = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const hh = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
  };
  const isVideo = (p) => /\.(mp4|m4v|mkv|webm|mov|avi|wmv|flv|ts|m2ts|mts|mpg|mpeg|ogv|3gp|vob|divx|f4v|asf)$/i.test(p || '');

  // What this computer's player can show (H.265 needs hardware support; AV1 nearly always).
  const mse = (t) => { try { return window.MediaSource && MediaSource.isTypeSupported(t); } catch { return false; } };
  api.vpCaps({ hevc: mse('video/mp4; codecs="hvc1.1.6.L93.B0"'), av1: mse('video/mp4; codecs="av01.0.05M.08"') }).catch(() => {});

  // ---------- What's open ----------
  // cur: { id, file, info, mode, a (sound track), sub, cues, thumbs { times, dir, have }, ab [A, B],
  // tried (ways that didn't play), ms (a streamed one's Media Source: { ms, sb, ctrl, gen }) }
  // A streamed one is fed to the player's Media Source at its place in the file (timestampOffset), so
  // the player's clock is the file's: seeking in what's loaded is instant; past it, a new stream.
  let cur = null, seq = 0;
  const abs = () => (cur ? (cur.follow ? cur.follow.heard() : video.currentTime || 0) : 0); // where you are in the file (or the song)
  const dur = () => (cur ? (cur.follow ? cur.follow.duration : cur.info.duration) || 0 : 0);
  // Speed, as the music player's slider: -50% to +300%, either Speed (like a record: faster is higher)
  // or Stretch (faster or slower, the pitch kept); off: 100%. Kept between runs (its own: not the music's).
  const sp = { on: false, v: 0, mode: 'stretch' };
  try { const x = JSON.parse(localStorage.getItem('vp.speed') || 'null'); if (x) { sp.on = !!x.on; sp.v = Math.max(-50, Math.min(300, Number(x.v) || 0)); sp.mode = x.mode === 'speed' ? 'speed' : 'stretch'; } } catch { /* defaults */ }
  const rate = () => (sp.on ? Math.max(0.5, Math.min(4, 1 + sp.v / 100)) : 1);
  let vol = 1, muted = false;
  try { vol = Math.min(1, Math.max(0, Number(localStorage.getItem('vp.vol') ?? 1))); muted = localStorage.getItem('vp.muted') === '1'; } catch { /* defaults */ }

  function closeNativeEmbed() {
    if ($('vp-embed')) { $('vp-embed').src = 'about:blank'; $('vp-embed').classList.add('hidden'); }
    if ($('vp-embed-bar')) $('vp-embed-bar').classList.add('hidden');
    if (api.vpEmbedClose) api.vpEmbedClose().catch(() => {});
  }

  async function load(file, at) {
    if (!file) return;
    closeNativeEmbed();
    const my = ++seq;
    saveProgress();
    if (cur) api.vpStop(cur.id);
    busy('Opening…');
    $('vp-empty').classList.add('hidden');
    goHome(false);
    stopFollow();
    document.body.classList.remove('vp-mv');
    let r;
    try { r = await api.vpOpen(file); } catch (e) { if (my === seq) { busy(null); osd(clean(e)); if (!cur) $('vp-empty').classList.remove('hidden'); } return; }
    if (my !== seq) return;
    teardown();
    stage.classList.add('has');
    cur = { id: r.id, file, info: r.info, mode: '', a: 0, sub: null, cues: [], thumbs: null, ab: [null, null], tried: [], ms: null, near: null, up: { dismissed: false, timer: 0 }, ...timingOf(file) };
    hideUpNext(); paintSkip(); paintNear();
    // (a YouTube download: its details and SponsorBlock's marked parts)
    cur.yt = null; cur.sb = [];
    loadYt(cur);
    // (the videos before and after it: its folder, in order)
    if (api.vpNear) api.vpNear(file).then((n) => { if (cur && cur.file === file) { cur.near = n; paintNear(); } }).catch(() => {});
    // The sound track: the one marked default, else the first.
    const da = r.info.audio.findIndex((x) => x.def);
    cur.a = da > 0 ? da : 0;
    // Where to start: where you were (not near the end), else the start.
    let start = Number(at) || 0, resumed = false;
    const rs = r.resume;
    if (at == null && rs && !rs.done && rs.t > 10 && rs.t < dur() - 15) { start = rs.t; resumed = true; }
    paintMeta(); paintMarks(); paintAB(); paintList();
    // (the one before it, now in Continue watching: the list again once where you were is kept)
    setTimeout(refresh, 400);
    document.title = `${r.info.title || file.split(/[\\/]/).pop()} · Nabbit`;
    // (music playing: paused, so the two don't play over each other)
    if (window.Player && window.Player.setPlaying) window.Player.setPlaying(false);
    await setSrc(start, true);
    if (my !== seq) return;
    if (resumed) osd(`Picked up where you left off (${clock(start)})`, { label: 'Start over', fn: () => seekTo(0) }, 5000);
    if (cur.subDelay || cur.audioDelay) setTimeout(() => { if (cur && cur.file === file) osd(timingText()); }, resumed ? 5200 : 300);
    // Subtitles on if the file marks some as default or forced.
    const ds = r.info.subs.find((x) => (x.def || x.forced) && !x.picture);
    if (ds) setSub({ n: ds.n }, true);
    // The seek bar's previews, in the background.
    api.vpThumbs(r.id).then((t) => { if (cur && cur.id === r.id) cur.thumbs = t; }).catch(() => {});
    stage.focus({ preventScroll: true });
  }
  // Play from the file's time T: the file as it is, or streamed: its picture and its sound as two
  // streams, each in its own buffer of a Media Source, each placed at exactly the time in the file it
  // starts at (main.js / video-player.js work that out), so they can't slip against each other.
  const forceOf = (c) => (c.tried.includes('remux') ? 'transcode' : c.tried.includes('direct') ? 'remux' : null);
  async function setSrc(T, play) {
    const my = seq, c = cur;
    if (!c) return;
    let s;
    // (how late the sound effects make the sound: its stream starts that much early to make up for it)
    c.fxComp = sfx && !c.follow ? Math.round(sfx.delay() * 1000) / 1000 : 0;
    try { s = await api.vpSrc(c.id, T, c.a, forceOf(c), !!sfx); } catch (e) { busy(null); osd(clean(e)); return; }
    if (my !== seq || c !== cur) return;
    c.mode = s.mode;
    c.web = !!s.web;
    paintMode();
    teardown();
    if (s.mode === 'direct' && (c.audioDelay || c.fxComp)) {
      // (the sound moved against the picture: only the streamed way can)
      if (!c.tried.includes('direct')) c.tried.push('direct');
      return setSrc(T, play);
    }
    if (s.mode === 'direct') {
      // (from the local server: read across, so the sound effects and picture effects can use it)
      if (s.web) video.crossOrigin = 'anonymous'; else video.removeAttribute('crossorigin');
      video.src = s.url;
      applyRate();
      await new Promise((res) => video.addEventListener('loadedmetadata', res, { once: true }));
      if (my !== seq) return;
      if (T > 0) video.currentTime = T;
    } else {
      busy(s.mode === 'transcode' ? 'Converting as it plays…' : 'Loading…');
      const ms = new MediaSource();
      video.src = URL.createObjectURL(ms);
      await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
      if (my !== seq || c !== cur) return;
      const bufs = [];
      try {
        ms.duration = dur() || Infinity;
        for (const t of s.tracks) {
          const mime = MediaSource.isTypeSupported(t.mime) ? t.mime : t.mime.replace(/avc1\.[0-9A-F]+/i, 'avc1.640033');
          const sb = ms.addSourceBuffer(mime);
          sb.mode = 'segments';
          bufs.push({ kind: t.kind, sb, ctrl: null, gen: 0 });
        }
      } catch {
        // (the player won't take these streams: the next way)
        if (!c.tried.includes(s.mode)) c.tried.push(s.mode);
        if (s.mode === 'transcode') { busy(null); osd('This video can\'t be played.'); return; }
        return setSrc(T, play);
      }
      c.ms = { ms, bufs, mode: s.mode, gen: 0 };
      startFeeds(c, s.tracks);
      video.currentTime = T;
    }
    applyRate();
    if (play) video.play().catch(() => {});
    paintTime();
  }
  // Stop feeding (and the streams): before a new source, or another video.
  function teardown(keepUrl) {
    const m = cur && cur.ms;
    if (m) { m.gen++; for (const b of m.bufs) if (b.ctrl) b.ctrl.abort(); cur.ms = null; }
    if (!keepUrl && video.src && video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
  }
  const idle = (sb) => (sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : Promise.resolve());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Each track's stream into its buffer at its place (timestampOffset); when all have ended, the end.
  function startFeeds(c, tracks) {
    const m = c.ms, gen = ++m.gen;
    let left = tracks.length;
    for (const t of tracks) {
      const b = m.bufs.find((x) => x.kind === t.kind);
      if (!b) { left--; continue; }
      // (the sound's timing, moved by hand (later is +), and early by what the sound effects hold it back)
      feed(c, m, b, gen, t.url, t.offset + (t.kind === 'a' ? (c.audioDelay || 0) - (c.fxComp || 0) : 0)).then((ended) => {
        if (ended && --left === 0 && gen === m.gen && c.ms === m && m.ms.readyState === 'open') { try { m.ms.endOfStream(); } catch { /* fine */ } }
      });
    }
  }
  // One stream into one buffer: no more than ~2 minutes ahead of where you are (so memory stays small).
  // → true when it got to the end.
  async function feed(c, m, b, gen, url, offset) {
    if (b.ctrl) b.ctrl.abort();
    const ctrl = new AbortController();
    b.ctrl = ctrl;
    const live = () => gen === m.gen && c === cur && c.ms === m;
    try {
      await idle(b.sb);
      if (!live()) return false;
      if (m.ms.readyState === 'open') b.sb.abort();
      b.sb.timestampOffset = offset;
      const res = await fetch(url, { signal: ctrl.signal });
      const rd = res.body.getReader();
      for (;;) {
        const { value, done } = await rd.read();
        if (!live()) { rd.cancel().catch(() => {}); return false; }
        if (done) { await idle(b.sb); return live(); }
        while (live() && aheadOf(b.sb) > 120) await sleep(400);
        if (!live()) { rd.cancel().catch(() => {}); return false; }
        await append(b.sb, value);
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return false;
      if (live()) console.warn('Video feed:', e);
      return false;
    }
  }
  const aheadOf = (sb) => { const t = video.currentTime, r = sb.buffered; for (let i = 0; i < r.length; i++) if (t >= r.start(i) - 1 && t <= r.end(i)) return r.end(i) - t; return 0; };
  async function append(sb, chunk) {
    for (let tries = 0; tries < 3; tries++) {
      await idle(sb);
      try { sb.appendBuffer(chunk); await idle(sb); return; } catch (e) {
        if (e.name !== 'QuotaExceededError') throw e;
        // (full: let go of what's well behind)
        const t = video.currentTime, r = sb.buffered;
        if (r.length && t - r.start(0) > 20) { sb.remove(r.start(0), t - 15); await idle(sb); } else await sleep(500);
      }
    }
  }
  // (now and then, what's long behind let go)
  setInterval(async () => {
    const m = cur && cur.ms;
    if (!m || video.paused) return;
    const t = video.currentTime;
    for (const b of m.bufs) {
      const r = b.sb.buffered;
      if (!b.sb.updating && r.length && t - r.start(0) > 150) { try { b.sb.remove(r.start(0), t - 60); } catch { /* busy */ } }
    }
  }, 10000);
  // A way that didn't play: try the next (as it is → repacked → converted).
  video.addEventListener('error', () => {
    if (!cur || !video.getAttribute('src')) return;
    if (cur.follow) {
      // (once more, then it says so: the error and the file in the log)
      const err = video.error, c = cur;
      if (api.vpLog) api.vpLog(`music video error ${err ? `${err.code} ${err.message || ''}` : '?'} · ${c.follow.url}${c.followRetry ? ' (again)' : ''}`).catch(() => {});
      if (!c.followRetry) { c.followRetry = true; setTimeout(() => { if (cur === c) { video.src = c.follow.url; video.load(); followTick(true); } }, 300); return; }
      osd('This music video can\'t be shown here.');
      return;
    }
    const way = cur.mode;
    if (!cur.tried.includes(way)) cur.tried.push(way);
    if (way === 'transcode') { busy(null); osd('This video can\'t be played.'); return; }
    osd(way === 'direct' ? 'Repacking it to play…' : 'Converting it to play…');
    setSrc(abs() || 0, true);
  });
  video.addEventListener('playing', () => busy(null));
  video.addEventListener('seeked', () => { if (!video.paused) busy(null); });
  video.addEventListener('waiting', () => { if (cur && cur.mode !== 'direct') busy(cur.mode === 'transcode' ? 'Converting as it plays…' : 'Loading…'); });

  // After a seek (and at the start): how far the picture shown is behind the player's clock (the sound),
  // measured frame by frame for 5 s, and frames dropped, into the log (finding what's off when it is).
  let probeN = 0;
  function syncProbe(why) {
    if (!cur || cur.follow || !video.requestVideoFrameCallback || !api.vpLog) return;
    const my = ++probeN, c = cur, t0 = performance.now(), lags = [];
    const q0 = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    const step = (now, md) => {
      if (my !== probeN || c !== cur) return;
      if (!video.paused) lags.push([Math.round(now - t0), Math.round((video.currentTime - md.mediaTime) * 1000)]);
      if (now - t0 < 5000) video.requestVideoFrameCallback(step);
      else {
        const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
        const at = (ms) => { const x = lags.find(([t]) => t >= ms); return x ? `${x[1]}` : '-'; };
        api.vpLog(`${why} · mode ${c.mode} · picture behind sound (ms) at 0.2s ${at(200)}, 0.5s ${at(500)}, 1s ${at(1000)}, 2s ${at(2000)}, 4s ${at(4000)} · `
          + `frames shown ${lags.length}, dropped ${q && q0 ? q.droppedVideoFrames - q0.droppedVideoFrames : '?'} · rate ${video.playbackRate} · now ${video.currentTime.toFixed(2)}`);
      }
    };
    video.requestVideoFrameCallback(step);
  }
  video.addEventListener('seeked', () => syncProbe(`seeked to ${video.currentTime.toFixed(2)}${cur && cur.ms ? (inBuf(video.currentTime) ? ' (in what was loaded)' : '') : ''}`));
  video.addEventListener('playing', () => { if (cur && !cur.probedStart) { cur.probedStart = true; syncProbe('start'); } });

  // Seek to the file's time T: in what's loaded if it's there, else (streamed) a new stream from T.
  const inBuf = (T) => { const b = video.buffered; for (let i = 0; i < b.length; i++) if (T >= b.start(i) && T <= b.end(i) - 0.2) return true; return false; };
  let reseek = 0;
  async function seekTo(T, force) {
    if (!cur) return;
    if (cur.follow) { cur.follow.seek(Math.max(0, Math.min(T, dur() - 0.25))); followTick(true); return; }
    T = Math.max(0, Math.min(T, Math.max(0, dur() - 0.25)));
    const m = cur.ms;
    if (!m || (!force && inBuf(T))) { video.currentTime = T; paintTime(); return; }
    // Past what's loaded: both streams again from there (after the last of quick seeks).
    video.currentTime = T;
    paintTime(T);
    const my = ++reseek, c = cur;
    await sleep(120);
    if (my !== reseek || c !== cur || c.ms !== m) return;
    let s;
    try { s = await api.vpSrc(c.id, T, c.a, m.mode === 'transcode' ? 'transcode' : forceOf(c)); } catch (e) { osd(clean(e)); return; }
    if (my !== reseek || c !== cur || c.ms !== m || !s.tracks) return;
    // (what was loaded let go: the new streams start there)
    m.gen++;
    for (const b of m.bufs) {
      if (b.ctrl) b.ctrl.abort();
      await idle(b.sb);
      try { if (m.ms.readyState === 'open') b.sb.abort(); b.sb.remove(0, Infinity); await idle(b.sb); } catch { /* fine */ }
    }
    if (c.ms !== m) return;
    busy(m.mode === 'transcode' ? 'Converting as it plays…' : 'Loading…');
    startFeeds(c, s.tracks);
    video.currentTime = T;
  }
  const playPause = () => { if (cur && cur.follow) { cur.follow.toggle(); setTimeout(paintPlay, 30); return; } if (!cur) return; if (video.paused || video.ended) video.play().catch(() => {}); else video.pause(); };

  // ---------- Where you were (kept: main.js) ----------
  let lastSave = 0;
  function saveProgress() { if (cur && !cur.follow && dur()) api.vpProgress(cur.file, abs(), dur()).catch(() => {}); }
  video.addEventListener('timeupdate', () => {
    paintTime();
    // The A-B loop.
    if (cur && cur.ab[1] != null && abs() >= cur.ab[1]) seekTo(cur.ab[0]);
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveProgress(); }
    checkUpNext(); paintSkip(); sbCheck();
  });
  // (while it plays, Nabbit and his pet step out of the way: they're back when it's paused)
  // (a music video: he stays, dancing to it: vp-mv)
  const watching = (on) => document.body.classList.toggle('vp-playing', on && !(cur && cur.follow));
  video.addEventListener('pause', () => { saveProgress(); paintPlay(); idleShow(); watching(false); });
  video.addEventListener('play', () => { paintPlay(); idleArm(); watching(true); if (cur && !cur.follow && window.Player && window.Player.setPlaying) window.Player.setPlaying(false); });
  video.addEventListener('ended', () => { saveProgress(); paintPlay(); setTimeout(refresh, 600); watching(false); endedNext(); });
  addEventListener('beforeunload', saveProgress);

  // ---------- The controls ----------
  function paintPlay() { const p = cur && cur.follow ? cur.follow.paused : video.paused || video.ended; $('vp-play').textContent = p ? '▶' : '❚❚'; $('vp-play').setAttribute('aria-label', p ? 'Play' : 'Pause'); }
  function paintTime(at) {
    const t = at != null ? at : abs(), d = dur();
    $('vp-time').textContent = `${clock(t)} / ${clock(d)}`;
    const pct = d ? Math.min(100, (t / d) * 100) : 0;
    $('vp-fill').style.width = `${pct}%`;
    $('vp-knob').style.left = `${pct}%`;
    $('vp-seek').setAttribute('aria-valuemax', String(Math.round(d)));
    $('vp-seek').setAttribute('aria-valuenow', String(Math.round(t)));
    $('vp-seek').setAttribute('aria-valuetext', `${clock(t)} of ${clock(d)}`);
    // (what's loaded ahead of where you are)
    const b = video.buffered, rel = video.currentTime;
    let end = 0;
    for (let i = 0; i < b.length; i++) if (rel >= b.start(i) - 0.5 && rel <= b.end(i) + 0.5) end = b.end(i);
    const endPct = d && cur && !cur.follow && end ? Math.min(100, (end / d) * 100) : pct;
    $('vp-buf').style.left = `${pct}%`;
    $('vp-buf').style.width = `${Math.max(0, endPct - pct)}%`;
    paintSubs(t);
  }
  function paintMode() {
    const m = cur && cur.mode;
    modeText = m === 'remux' ? 'Repacked as it plays (picture as it is)' : m === 'transcode' ? 'Converted as it plays (busier for your processor)' : m === 'direct' ? 'Playing the file as it is' : '';
    repaintSettings();
  }
  function paintMeta() {
    const i = cur.info, v = i.video;
    const size = i.size ? (i.size >= 1e9 ? `${(i.size / 1e9).toFixed(2)} GB` : `${Math.round(i.size / 1e6)} MB`) : '';
    $('vp-meta').textContent = '';
    $('vp-meta').append(h('b', null, i.title || cur.file.split(/[\\/]/).pop()),
      h('span', null, [v ? `${v.width}×${v.height}` : 'sound only', v && v.fps ? `${Math.round(v.fps * 100) / 100} fps` : '', v ? v.codec.toUpperCase().replace('HEVC', 'H.265').replace('H264', 'H.264') : '',
        i.audio.length > 1 ? `${i.audio.length} sound tracks` : '', i.subs.length + (i.external || []).length ? `${i.subs.length + (i.external || []).length} subtitles` : '', clock(i.duration), size].filter(Boolean).join(' · ')));
  }
  // Chapters as marks on the bar.
  function paintMarks() {
    const m = $('vp-marks');
    m.textContent = '';
    if (!cur || !dur()) return;
    for (const c of cur.info.chapters.slice(1)) { const i = h('i'); i.style.left = `${(c.start / dur()) * 100}%`; m.append(i); }
    // (SponsorBlock's marked parts, coloured by kind; its highlight a dot)
    if (sbMode !== 'off') for (const g of cur.sb || []) {
      const b = h('b', `vp-sb vp-sb-${g.cat}`);
      b.style.left = `${(g.a / dur()) * 100}%`;
      if (g.cat !== 'poi_highlight') b.style.width = `${(Math.max(0, Math.min(g.b, dur()) - g.a) / dur()) * 100}%`;
      b.title = g.cat === 'poi_highlight' ? 'The highlight (SponsorBlock)' : `${SB_NAMES[g.cat] || g.cat} (SponsorBlock)`;
      m.append(b);
    }
  }
  // ---------- SponsorBlock: a downloaded YouTube video's marked parts (the community's list) ----------
  // Shown on the seek bar; while one plays, a button skips it (or it's skipped on its own). Not for a
  // video downloaded with those parts cut out, nor one whose length doesn't match SponsorBlock's.
  const SB_NAMES = { sponsor: 'sponsor', selfpromo: 'self-promotion', interaction: 'subscribe reminder', intro: 'intro', outro: 'outro', preview: 'preview', filler: 'tangent', music_offtopic: 'non-music part' };
  let sbMode = 'button';
  try { sbMode = ['auto', 'button', 'off'].includes(localStorage.getItem('vp.sb')) ? localStorage.getItem('vp.sb') : 'button'; } catch { /* button */ }
  async function loadYt(c) {
    if (!api.ytInfo) return;
    const m = await api.ytInfo(c.file).catch(() => null);
    if (cur !== c || !m) return;
    c.yt = m;
    const r = await (api.ytSponsor ? api.ytSponsor(c.file) : Promise.resolve(null)).catch(() => null);
    if (cur !== c || !r || !r.segs) return;
    const len = dur() || r.duration;
    c.sb = r.segs.filter((g) => !g.len || !len || Math.abs(g.len - len) < 3);
    paintMarks();
    repaintSettings();
  }
  function sbCheck() {
    const b = $('vp-sbskip');
    if (!b) return;
    const c = cur;
    const g = c && !c.follow && sbMode !== 'off' && (c.sb || []).find((x) => x.cat !== 'poi_highlight' && abs() >= x.a && abs() < x.b - 0.5);
    if (!g) { b.classList.add('hidden'); return; }
    if (sbMode === 'auto' && !g.skipped) {
      g.skipped = true;
      seekTo(g.b);
      osd(`Skipped the ${SB_NAMES[g.cat] || 'marked part'} (SponsorBlock)`, { label: 'Undo', fn: () => seekTo(g.a + 0.05) }, 4000);
      return;
    }
    if (sbMode === 'auto') { b.classList.add('hidden'); return; }
    b.textContent = `Skip the ${SB_NAMES[g.cat] || 'marked part'} ⏭`;
    b.dataset.to = String(g.b);
    b.classList.remove('hidden');
  }
  {
    const b = h('button', 'vp-skip vp-sbskip hidden');
    b.type = 'button';
    b.id = 'vp-sbskip';
    b.onclick = (e) => { e.stopPropagation(); const to = Number(b.dataset.to); b.classList.add('hidden'); if (to) seekTo(to); };
    $('vp-skip').after(b);
  }
  // ---------- About this video: a YouTube download's details (its description, timestamps to jump to) ----------
  function aboutUi() {
    const y = cur && cur.yt;
    const box = h('div', 'vp-sp vp-about');
    if (!y) return box;
    box.append(h('b', 'vp-about-t', y.title || cur.file.split(/[\\/]/).pop()));
    const when = /^\d{8}$/.test(y.uploaded || '') ? new Date(Number(y.uploaded.slice(0, 4)), Number(y.uploaded.slice(4, 6)) - 1, Number(y.uploaded.slice(6))).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    box.append(h('span', 'vp-about-c', [y.channel, when].filter(Boolean).join(' · ')));
    const desc = h('div', 'vp-about-d');
    // (times in it jump there; links open in your browser)
    const text = String(y.desc || '');
    const re = /(\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)|(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]])/g;
    let at = 0;
    for (const m of text.matchAll(re)) {
      desc.append(document.createTextNode(text.slice(at, m.index)));
      if (m[1]) {
        const secsAt = m[1].split(':').reduce((a, v) => a * 60 + Number(v), 0);
        const t = h('button', 'vp-about-ts', m[1]);
        t.type = 'button';
        t.disabled = secsAt > dur() + 1;
        t.onclick = () => { seekTo(secsAt); if (video.paused) video.play().catch(() => {}); };
        desc.append(t);
      } else {
        const a = h('a', null, m[2]);
        a.href = '#';
        a.title = m[2];
        a.onclick = (e) => { e.preventDefault(); if (api.openExternal) api.openExternal(m[2]).catch(() => {}); };
        desc.append(a);
      }
      at = m.index + m[0].length;
    }
    desc.append(document.createTextNode(text.slice(at)));
    if (!text.trim()) desc.append(h('i', null, 'No description.'));
    box.append(desc);
    return box;
  }
  function paintAB() {
    const [A, B] = cur ? cur.ab : [null, null], el = $('vp-ab');
    el.classList.toggle('hidden', A == null);
    if (A != null) { el.style.left = `${(A / dur()) * 100}%`; el.style.width = B != null ? `${((B - A) / dur()) * 100}%` : '2px'; }
    repaintSettings();
  }

  $('vp-play').onclick = playPause;
  video.addEventListener('click', playPause);
  // Double-click the picture: full screen (not the controls, the settings panel, the keys or a message).
  stage.addEventListener('dblclick', (e) => { if (e.target.closest('.vp-ctrl, .vp-set, .vp-keys, .vp-osd, .vp-upnext, button, input')) return; full(); });

  // The seek bar: click or drag to go there; hover for that point's picture (and chapter).
  const seek = $('vp-seek');
  const tAt = (x) => { const r = seek.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)) * dur(); };
  let dragging = false;
  seek.addEventListener('pointerdown', (e) => { if (!cur || e.button !== 0) return; dragging = true; seek.setPointerCapture(e.pointerId); paintTime(tAt(e.clientX)); tip(e.clientX); });
  seek.addEventListener('pointermove', (e) => { if (!cur) return; tip(e.clientX); if (dragging) paintTime(tAt(e.clientX)); });
  seek.addEventListener('pointerup', (e) => { if (!dragging) return; dragging = false; seekTo(tAt(e.clientX)); });
  seek.addEventListener('pointerleave', () => { if (!dragging) $('vp-tip').classList.add('hidden'); });
  seek.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); seekTo(abs() + (e.key === 'ArrowLeft' ? -5 : 5)); }
  });
  function tip(x) {
    const t = tAt(x), r = seek.getBoundingClientRect(), el = $('vp-tip');
    el.classList.remove('hidden');
    const th = cur.thumbs, img = $('vp-tip-img');
    let best = -1;
    if (th && th.times.length) {
      let d = Infinity;
      th.times.forEach((tt, i) => { if (th.have[i] && Math.abs(tt - t) < d) { d = Math.abs(tt - t); best = i; } });
    }
    img.classList.toggle('hidden', best < 0);
    if (best >= 0) { const src = `${th.dir}/${best}.jpg`; if (img.getAttribute('src') !== src) img.src = src; }
    const ch = cur.info.chapters.filter((c) => c.start <= t).pop();
    $('vp-tip-t').textContent = ch && ch.title ? `${clock(t)} · ${ch.title}` : clock(t);
    const w = el.offsetWidth || 120;
    el.style.left = `${Math.max(0, Math.min(r.width - w, x - r.left - w / 2))}px`;
  }
  api.onVpThumb && api.onVpThumb((v) => { if (cur && cur.thumbs && cur.id === v.id) cur.thumbs.have[v.i] = true; });

  // Volume (kept), speed.
  function paintVol() {
    if (cur && cur.follow) { cur.follow.volume = muted ? 0 : vol; video.muted = true; } else if (sfx) { video.volume = 1; video.muted = false; } else { video.volume = vol; video.muted = muted; }
    // (through the sound effects: the volume comes after them)
    if (sfx) sfx.volume(cur && cur.follow ? 0 : muted ? 0 : vol);
    $('vp-volume').value = String(muted ? 0 : vol);
    $('vp-mute').textContent = muted || vol === 0 ? '🔇' : vol < 0.5 ? '🔈' : '🔉';
    $('vp-mute').setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    try { localStorage.setItem('vp.vol', String(vol)); localStorage.setItem('vp.muted', muted ? '1' : '0'); } catch { /* fine */ }
  }
  // Sound effects: the music player's effects (player-fx.js), with the same settings, on the video's
  // sound. Kept on or off for next time. Once on, the video's sound goes through Web Audio from then on
  // (off: straight through), and a file playing as it is is read from the local server instead.
  let sfx = null, sfxOn = false, sfxWatch = null, sfxT = 0;
  // The effects changed (or the plugins came to the video): the picture waits for the sound again, and
  // the settings show what's on. (A difference under ~12 ms isn't worth streaming again for.)
  function sfxChanged() {
    if (setView === 'main') repaintSettings();
    clearTimeout(sfxT);
    sfxT = setTimeout(() => {
      const c = cur;
      if (!c || c.follow || !sfx || !c.info.audio.length) return;
      const want = Math.round(sfx.delay() * 1000) / 1000;
      if (Math.abs(want - (c.fxComp || 0)) < 0.012) return;
      c.fxComp = want;
      if (c.mode === 'direct' || !c.ms) setSrc(abs(), !video.paused && !video.ended); else seekTo(abs(), true);
    }, 700);
  }
  try { sfxOn = localStorage.getItem('vp.sfx') === '1'; } catch { /* off */ }
  const sfxCan = () => !!(window.PlayerFx && window.PlayerFx.video);
  async function setSfx(on) {
    sfxOn = !!on;
    try { localStorage.setItem('vp.sfx', sfxOn ? '1' : '0'); } catch { /* not kept */ }
    if (sfxOn && !sfx) {
      sfx = await window.PlayerFx.video(video).catch(() => null);
      if (!sfx) { sfxOn = false; osd('The sound effects couldn\'t start'); repaintSettings(); return; }
      // (a file read as it is from file:// can't be heard through them: read again from the server)
      if (cur && !cur.follow && cur.mode === 'direct' && !cur.web) setSrc(abs(), !video.paused && !video.ended);
    }
    if (sfx && !sfxWatch) sfxWatch = sfx.onChange(sfxChanged);
    if (sfx) sfx.on(sfxOn);
    paintVol();
    repaintSettings();
  }
  // (player-fx.js loads after this file: on as soon as it's there)
  const sfxStart = (n = 0) => { if (!sfxOn || sfx) return; if (sfxCan()) setSfx(true); else if (n < 100) setTimeout(() => sfxStart(n + 1), 100); };
  setTimeout(sfxStart, 0);
  $('vp-volume').oninput = (e) => { vol = Number(e.target.value); muted = vol === 0; paintVol(); };
  $('vp-mute').onclick = () => { muted = !muted; paintVol(); osd(muted ? 'Muted' : `Volume ${Math.round(vol * 100)}%`); };
  paintVol();
  // Scroll anywhere on the player: the volume, 5% a notch (not in the settings panel: it scrolls, and its
  // speed slider has its own).
  stage.addEventListener('wheel', (e) => {
    if (!cur || (e.target.closest && e.target.closest('.vp-set, .vp-keys'))) return;
    e.preventDefault();
    const d = e.deltaY || e.deltaX;
    if (!d) return;
    vol = Math.round(Math.max(0, Math.min(1, vol + (d < 0 ? 0.05 : -0.05))) * 100) / 100;
    muted = vol === 0;
    paintVol();
    osd(muted ? 'Muted' : `Volume ${Math.round(vol * 100)}%`);
    if (!video.paused) idleArm(); else idleShow();
  }, { passive: false });
  // The speed onto the player (Stretch: the pitch kept), the slider and its % painted, kept.
  function applyRate() {
    video.preservesPitch = sp.mode === 'stretch';
    video.playbackRate = rate(); video.defaultPlaybackRate = rate();
    paintSpeed();
    try { localStorage.setItem('vp.speed', JSON.stringify(sp)); } catch { /* fine */ }
  }
  const pctText = () => `${Math.round((sp.on ? 100 + sp.v : 100) * 10) / 10}%`;
  function setSpeedPct(v, quiet) {
    sp.v = Math.max(-50, Math.min(300, Math.round(v * 10) / 10));
    sp.on = sp.v !== 0 || sp.on;
    applyRate();
    if (!quiet) osd(`${sp.mode === 'stretch' ? 'Stretch' : 'Speed'} ${pctText()}`);
  }
  // [ ] : 5% slower / faster (the slider follows); Backspace: 100%.
  const stepSpeed = (d) => { if (cur && cur.follow) { osd('Speed: set it in the music player'); return; } if (!sp.on) { sp.on = true; sp.v = 0; } setSpeedPct(Math.round((sp.v + d * 5) / 5) * 5); };
  const resetSpeed = () => { if (cur && cur.follow) return; sp.v = 0; applyRate(); osd(`${sp.mode === 'stretch' ? 'Stretch' : 'Speed'} 100%`); };
  function switchSpeedMode() { sp.mode = sp.mode === 'stretch' ? 'speed' : 'stretch'; applyRate(); osd(sp.mode === 'stretch' ? 'Stretch: the pitch kept' : 'Speed: like a record (faster is higher)'); }
  // The slider in the settings panel, painted from sp (it's built there: speedUi).
  function paintSpeed() {
    const box = stage.querySelector('.vp-speed');
    if (!box) return;
    box.querySelector('input[type=checkbox]').checked = sp.on;
    const r = box.querySelector('input[type=range]');
    if (document.activeElement !== r || !r.matches(':active')) r.value = String(sp.v);
    r.disabled = !sp.on;
    box.querySelector('.vp-sp-name').textContent = sp.mode === 'stretch' ? 'Stretch' : 'Speed';
    box.querySelector('em').textContent = pctText();
    box.classList.toggle('stretch', sp.mode === 'stretch');
    r.title = sp.mode === 'stretch' ? 'Stretch: faster or slower, the pitch kept. Right-click: Speed instead · double-click: 100%'
      : 'Speed: like a record (faster is higher). Scroll for one semitone; right-click: Stretch instead · double-click: 100%';
  }
  function speedUi() {
    const box = h('div', 'vp-sp vp-speed');
    const lab = h('label', 'vp-sp-on');
    const cb = h('input');
    cb.type = 'checkbox';
    cb.setAttribute('aria-label', 'Speed on');
    const em = h('em');
    em.title = 'Double-click to type the speed';
    lab.append(cb, h('span', 'vp-sp-name'), em);
    const r = h('input');
    r.type = 'range'; r.min = '-50'; r.max = '300'; r.step = '0.1';
    r.setAttribute('aria-label', 'Playback speed');
    const ends = h('div', 'vp-sp-ends');
    ends.append(h('span', null, '-50%'), h('span', null, '300%'));
    box.append(lab, r, ends);
    cb.onchange = () => { sp.on = cb.checked; applyRate(); };
    r.oninput = () => { sp.on = true; sp.v = Number(r.value); applyRate(); };
    r.ondblclick = () => resetSpeed();
    // Scroll: one semitone (Speed) or 5% (Stretch).
    r.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (!sp.on) { sp.on = true; sp.v = 0; }
      const up = e.deltaY < 0;
      if (sp.mode === 'speed') setSpeedPct((rate() * 2 ** ((up ? 1 : -1) / 12) - 1) * 100, true); else setSpeedPct(sp.v + (up ? 5 : -5), true);
    }, { passive: false });
    for (const el of [r, lab]) el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); switchSpeedMode(); });
    // Double-click the %: type it.
    em.addEventListener('dblclick', (e) => {
      e.preventDefault();
      const inp = h('input', 'vp-sp-in');
      inp.type = 'text'; inp.value = String(Math.round((100 + (sp.on ? sp.v : 0)) * 10) / 10);
      em.replaceWith(inp);
      inp.select();
      const done = (ok) => { if (ok) { const n = parseFloat(inp.value); if (Number.isFinite(n)) { sp.on = true; setSpeedPct(Math.max(50, Math.min(400, n)) - 100, true); } } inp.replaceWith(em); paintSpeed(); r.focus(); };
      inp.onkeydown = (k) => { k.stopPropagation(); if (k.key === 'Enter') done(true); else if (k.key === 'Escape') done(false); };
      inp.onblur = () => done(true);
    });
    lab.addEventListener('click', (e) => { if (e.target === em) e.preventDefault(); });
    return box;
  }


  // Sound tracks.
  const trackName = (x, i) => [x.title, x.lang, x.codec.toUpperCase(), x.ch ? (x.ch === 2 ? 'stereo' : x.ch === 1 ? 'mono' : `${x.ch} ch`) : ''].filter(Boolean).join(' · ') || `Track ${i + 1}`;
  function setAudio(n) {
    if (!cur || n === cur.a || !cur.info.audio[n]) return;
    cur.a = n;
    cur.tried = [];
    osd(`Sound: ${trackName(cur.info.audio[n], n)}`);
    setSrc(abs(), !video.paused); // (a new source: the sound's type can change)
  }


  // Subtitles: drawn here over the picture (so they follow the stream's offset, and can be styled).
  const subName = (x) => [x.title, x.lang, x.forced ? 'forced' : ''].filter(Boolean).join(' · ') || x.codec.toUpperCase();
  async function setSub(which, quiet) {
    if (!cur) return;
    const c = cur;
    if (!which) { c.sub = null; c.cues = []; paintSubs(abs()); if (!quiet) osd('Subtitles off'); repaintSettings(); return; }
    if (!quiet) osd('Loading subtitles…');
    try {
      const cues = await api.vpSubs(c.id, which);
      if (c !== cur) return;
      c.sub = which; c.cues = cues;
      repaintSettings();
      const x = which.file != null ? (c.info.external || []).find((e) => e.file === which.file) : c.info.subs[which.n];
      if (!quiet) osd(`Subtitles: ${which.file != null ? x.title : subName(x)}`);
      paintSubs(abs());
    } catch (e) { if (!quiet) osd(clean(e)); }
  }
  const subChoices = () => cur ? [null, ...cur.info.subs.filter((x) => !x.picture).map((x) => ({ n: x.n })), ...(cur.info.external || []).map((x) => ({ file: x.file }))] : [];
  const same = (a, b) => (!a && !b) || (a && b && a.n === b.n && a.file === b.file);
  const subNow = () => { if (!cur || !cur.sub) return 'Off'; if (cur.sub.file != null) { const x = (cur.info.external || []).find((e) => e.file === cur.sub.file); return x ? x.title : 'File'; } const x = cur.info.subs[cur.sub.n]; return x ? subName(x) : 'On'; };
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let subShown = '';
  function paintSubs(t) {
    const st = t - ((cur && cur.subDelay) || 0); // (subtitles moved by hand: later is +)
    const on = cur && cur.cues.length ? cur.cues.filter((c) => st >= c.start && st < c.end) : [];
    const html = on.map((c) => `<span dir="auto">${esc(c.text).replace(/&lt;(\/?)(i|b|u)&gt;/g, '<$1$2>').replace(/\n/g, '<br>')}</span>`).join('<br>');
    if (!html && subShown === 'sample') return; // (the subtitle look's example line, for a moment)
    if (html !== subShown) { $('vp-subs').innerHTML = html; subShown = html; }
  }

  // Screenshot: the frame at this moment, full size, from the original (main.js).
  async function shot() {
    if (!cur || !cur.info.video) return;
    try { const p = await api.vpShot(cur.id, abs()); osd('Screenshot saved', { label: 'Show', fn: () => api.showItem(p) }, 4000); } catch (e) { osd(clean(e)); }
  }

  // The A-B loop: first press sets the start, the second the end (it loops), the third clears it.
  function loopKey() {
    if (!cur) return;
    const [A, B] = cur.ab, t = abs();
    if (A == null) { cur.ab = [t, null]; osd(`Loop start ${clock(t)}: press L (or A-B) again at the end`); }
    else if (B == null) {
      if (Math.abs(t - A) < 0.5) { osd('The loop needs to be longer'); return; }
      cur.ab = t > A ? [A, t] : [t, A];
      osd(`Looping ${clock(cur.ab[0])} – ${clock(cur.ab[1])}`, { label: '✂ Trim this', fn: toTrim }, 4000);
      seekTo(cur.ab[0]);
    } else { cur.ab = [null, null]; osd('Loop off'); }
    paintAB();
  }
  function toTrim() {
    if (!cur || cur.ab[1] == null || !window.Trimmer) return;
    video.pause();
    const range = cur.ab.slice();
    if (window.NabbitMode) window.NabbitMode.set('toolbox');
    window.Trimmer.open(cur.file, range);
  }

  // Full screen: the whole screen, taskbar and all (the window goes full screen: main.js, as the
  // visualizer does; the page's own full screen can't cover the taskbar on a glass window), the player
  // filling it.
  const isFull = () => stage.classList.contains('vp-full');
  function full(on = !isFull()) {
    if (pipWin) { pipWin.close(); if (!on) return; }
    stage.classList.toggle('vp-full', on);
    document.body.classList.toggle('vp-fullscreen', on);
    $('vp-full').textContent = on ? '⤢' : '⛶';
    $('vp-full').setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
    if (api.winFullscreen) api.winFullscreen(on).catch(() => {});
    else if (on) stage.requestFullscreen().catch(() => {}); else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    stage.focus({ preventScroll: true });
  }
  $('vp-full').onclick = () => full();

  // Frame by frame (paused): , and .
  function frame(d) {
    if (!cur || !cur.info.video) return;
    video.pause();
    const f = 1 / (cur.info.video.fps || 30);
    seekTo(abs() + d * f);
    osd(`Frame ${d > 0 ? '→' : '←'} ${clock(abs())}.${String(Math.floor((abs() % 1) * 1000)).padStart(3, '0')}`);
  }

  // ---------- Messages over the picture (OSD) ----------
  let osdT = 0;
  function osd(text, act, ms = 1600) {
    const el = $('vp-osd');
    el.textContent = '';
    el.append(h('span', null, text));
    if (act) { const b = h('button', 'vp-osd-b', act.label); b.type = 'button'; b.onclick = (e) => { e.stopPropagation(); el.classList.remove('on'); act.fn(); }; el.append(b); }
    el.classList.add('on');
    clearTimeout(osdT);
    osdT = setTimeout(() => el.classList.remove('on'), ms);
  }
  function busy(text) { $('vp-busy').classList.toggle('hidden', !text); $('vp-busy-text').textContent = text || ''; }

  // ---------- Settings (⚙): speed, sound track, subtitles, the A-B loop, screenshot, keys ----------
  // A panel over the controls: each setting with what it is now; one opens its own list (‹ back).
  let modeText = '', setView = null; // the panel's view: 'main', 'audio', 'subs' (null: closed)
  const gear = $('vp-gear');
  function settingsRows(view) {
    if (!cur) return [];
    if (cur.follow) return [
      { label: 'Back to the music player', fn: () => { closeSettings(); if (isFull()) full(false); if (window.NabbitMode) window.NabbitMode.set('player'); } },
      { label: 'Keyboard shortcuts', key: '?', fn: () => { closeSettings(); keysHelp(); } },
    ];
    const i = cur.info;
    if (view === 'audio') return i.audio.map((x, n) => ({ label: trackName(x, n), on: n === cur.a, fn: () => { setAudio(n); openSettings('main'); } }));
    if (view === 'subs') {
      const rows = [{ label: 'Off', on: !cur.sub, fn: () => { setSub(null); openSettings('main'); } }];
      for (const x of i.subs) rows.push({ label: subName(x) + (x.picture ? ' (pictures: not yet)' : ''), on: same(cur.sub, { n: x.n }), off: x.picture, fn: () => { setSub({ n: x.n }); openSettings('main'); } });
      for (const x of i.external || []) rows.push({ label: `${x.title} (file)`, on: same(cur.sub, { file: x.file }), fn: () => { setSub({ file: x.file }); openSettings('main'); } });
      if (rows.length === 1) rows.push({ label: 'None in this video', off: true });
      return rows;
    }
    const stay = (v, fn) => () => { fn(); openSettings(v); };
    if (view === 'timing') return [
      { label: 'Subtitles earlier', value: secs(cur.subDelay), key: 'G', fn: stay('timing', () => nudge('s', -0.1)) },
      { label: 'Subtitles later', value: secs(cur.subDelay), key: 'H', fn: stay('timing', () => nudge('s', 0.1)) },
      { label: 'Sound earlier', value: secs(cur.audioDelay), key: '-', fn: stay('timing', () => nudge('a', -0.05)) },
      { label: 'Sound later', value: secs(cur.audioDelay), key: '=', fn: stay('timing', () => nudge('a', 0.05)) },
      { label: 'Back to as it was', off: !cur.subDelay && !cur.audioDelay, fn: stay('timing', () => { nudge('s', -cur.subDelay); nudge('a', -cur.audioDelay); }) },
    ];
    if (/^fx:/.test(view)) { const v = window.ReshadeFx && window.ReshadeFx.view(Number(view.slice(3)), fxCtx()); return v ? v.rows : []; }
    if (view === 'picture') {
      const rows = [{ label: 'Back to as it was', off: picPlain(), fn: () => { picAdj = { ...ADJ0 }; savePicture(); applyPicture(); openSettings('picture'); } }];
      if (window.ReshadeFx && api.vpFxPick) rows.push(...window.ReshadeFx.rows(fxCtx()));
      return rows;
    }
    if (view === 'sfx') return [
      { label: 'Off', on: !sfxOn, fn: () => { setSfx(false); openSettings('sfx'); } },
      { label: 'On: the music player\'s effects', on: sfxOn, fn: () => { setSfx(true); openSettings('sfx'); } },
      { label: 'Change the effects…', off: !sfxOn, fn: () => { const g = gear; closeSettings(); window.PlayerFx.openPanel(g); } },
    ];
    if (view === 'about') {
      const y = cur.yt;
      if (!y) return [];
      return [
        { label: 'Open on YouTube, from here', value: clock(abs()), fn: () => { if (api.openExternal) api.openExternal(`${y.url}${y.url.includes('?') ? '&' : '?'}t=${Math.floor(abs())}s`).catch(() => {}); } },
        { label: 'Copy its link', fn: () => { navigator.clipboard.writeText(y.url).then(() => osd('Link copied')).catch(() => {}); } },
      ];
    }
    if (view === 'look') return [
      { label: 'Bigger', value: `${Math.round(look.size * 100)}%`, fn: stay('look', () => setLook({ size: look.size + 0.1 })) },
      { label: 'Smaller', value: `${Math.round(look.size * 100)}%`, fn: stay('look', () => setLook({ size: look.size - 0.1 })) },
      { label: 'Background darker', value: `${Math.round(look.bg * 100)}%`, fn: stay('look', () => setLook({ bg: look.bg + 0.15 })) },
      { label: 'Background lighter', value: `${Math.round(look.bg * 100)}%`, fn: stay('look', () => setLook({ bg: look.bg - 0.15 })) },
      { label: 'Higher', value: `${look.pos}%`, fn: stay('look', () => setLook({ pos: look.pos + 3 })) },
      { label: 'Lower', value: `${look.pos}%`, fn: stay('look', () => setLook({ pos: look.pos - 3 })) },
      { label: 'Back to as it was', fn: stay('look', () => setLook({ ...LOOK0 })) },
    ];
    const [A, B] = cur.ab;
    // The main page, in groups: sound and subtitles; the picture; playing; this video (a YouTube
    // download); the rest.
    const rows = [
      { head: 'Sound and subtitles' },
      { label: 'Sound track', value: i.audio[cur.a] ? (i.audio[cur.a].title || i.audio[cur.a].lang || trackName(i.audio[cur.a], cur.a)) : 'None', to: i.audio.length > 1 ? 'audio' : null },
      ...(sfxCan() ? [{ label: 'Sound effects', value: sfxOn && sfx ? sfx.summary() : 'Off', to: 'sfx' }] : []),
      { label: 'Subtitles', value: subNow(), to: 'subs' },
      { label: 'Subtitle look', value: look.size === 1 && look.bg === LOOK0.bg && look.pos === LOOK0.pos ? 'As it was' : `${Math.round(look.size * 100)}%`, to: 'look' },
      { label: 'Timing', value: cur.subDelay || cur.audioDelay ? [cur.subDelay ? `subtitles ${secs(cur.subDelay)}` : '', cur.audioDelay ? `sound ${secs(cur.audioDelay)}` : ''].filter(Boolean).join(', ') : 'As it is', to: 'timing' },
    ];
    if (i.video) rows.push(
      { head: 'Picture' },
      { label: 'Colour and effects', value: picPlain() && !fxEffects.list.some((e) => e.on) ? 'As it is' : [picPlain() ? '' : 'adjusted', ...fxEffects.list.filter((e) => e.on).map((e) => e.name)].filter(Boolean).join(', '), to: 'picture' },
      { label: 'Fit', value: fillOn ? 'Fill the screen (edges cut)' : 'Whole picture', key: 'Z', fn: () => { toggleFill(); } },
      { label: 'Ambient glow', value: glowOn ? 'On' : 'Off', fn: () => { glowOn = !glowOn; try { localStorage.setItem('vp.glow', glowOn ? '1' : '0'); } catch { /* not kept */ } repaintSettings(); } },
    );
    rows.push(
      { head: 'Playing' },
      { label: 'A-B loop', value: A == null ? 'Off' : B == null ? `From ${clock(A)}: set the end` : `${clock(A)} – ${clock(B)}`, key: 'L', fn: () => { loopKey(); } },
      ...(B != null ? [{ label: '✂ Trim this part', fn: () => { closeSettings(); toTrim(); } }] : []),
      { label: 'Play the next one by itself', value: autoNext ? 'On' : 'Off', fn: () => { autoNext = !autoNext; try { localStorage.setItem('vp.autonext', autoNext ? '1' : '0'); } catch { /* not kept */ } repaintSettings(); } },
      ...(i.video ? [{ label: 'Mini player', key: 'I', fn: () => { closeSettings(); miniPlayer(); } }] : []),
    );
    if (cur.yt) {
      rows.push({ head: 'This video' }, { label: 'About this video', value: cur.yt.channel || '', to: 'about' });
      const hl = (cur.sb || []).find((g) => g.cat === 'poi_highlight');
      if (hl && sbMode !== 'off') rows.push({ label: 'Jump to the highlight', value: clock(hl.a), fn: () => { closeSettings(); seekTo(hl.a); } });
      rows.push({ label: 'SponsorBlock', value: `${{ auto: 'Skips them on its own', button: 'A skip button', off: 'Off' }[sbMode]}${cur.sb && cur.sb.length ? '' : ' · none marked'}`, fn: () => {
        sbMode = { button: 'auto', auto: 'off', off: 'button' }[sbMode];
        try { localStorage.setItem('vp.sb', sbMode); } catch { /* not kept */ }
        paintMarks(); sbCheck(); repaintSettings();
      } });
    }
    rows.push(
      { head: 'More' },
      ...(i.video ? [{ label: 'Screenshot', key: 'S', fn: () => { closeSettings(); shot(); } }] : []),
      { label: 'Keyboard shortcuts', key: '?', fn: () => { closeSettings(); keysHelp(); } },
    );
    return rows;
  }
  function openSettings(view = 'main') {
    if (!cur) return;
    let m = stage.querySelector('.vp-set');
    const fresh = !m;
    if (!m) { m = h('div', 'vp-menu vp-set'); m.setAttribute('role', 'menu'); m.setAttribute('aria-label', 'Settings'); stage.append(m); }
    setView = view;
    m.textContent = '';
    // (one ReShade effect's own view: its settings)
    const fxv = !window.ReshadeFx ? null : /^fx:(\d+)$/.test(view) ? window.ReshadeFx.view(Number(view.slice(3)), fxCtx()) : view === 'fxlib' && window.ReshadeFx.library ? window.ReshadeFx.library(fxCtx()) : null;
    if ((/^fx:/.test(view) || view === 'fxlib') && !fxv) { openSettings('picture'); return; }
    if (view !== 'main') {
      const back = h('button', 'vp-set-back', `‹ ${fxv ? fxv.title : { audio: 'Sound track', subs: 'Subtitles', timing: 'Timing', look: 'Subtitle look', picture: 'Colour and effects', about: 'About this video', sfx: 'Sound effects' }[view]}`);
      back.type = 'button';
      back.onclick = () => openSettings(fxv ? 'picture' : 'main');
      m.append(back);
    }
    if (fxv) m.append(fxv.el);
    if (view === 'main' && !cur.follow) { m.append(speedUi()); paintSpeed(); }
    if (view === 'picture') m.append(pictureUi());
    if (view === 'about') m.append(aboutUi());
    for (const r of fxv && view === 'fxlib' ? fxv.rows : settingsRows(view)) {
      if (r.head) { m.append(h('div', 'vp-set-h', r.head)); continue; }
      const b = h('button', `vp-set-row${r.on ? ' on' : ''}`);
      b.type = 'button';
      b.setAttribute('role', view === 'main' ? 'menuitem' : 'menuitemradio');
      if (view !== 'main') b.setAttribute('aria-checked', String(!!r.on));
      if (r.off) b.disabled = true;
      b.append(h('span', 'vp-set-l', r.label));
      if (r.value != null) b.append(h('span', 'vp-set-v', r.value));
      if (r.to) b.append(h('span', 'vp-set-c', '›'));
      else if (r.key) b.append(h('kbd', 'vp-set-k', r.key));
      b.onclick = () => { if (r.to) openSettings(r.to); else if (r.fn) r.fn(); };
      m.append(b);
    }
    if (view === 'main' && cur.follow) m.append(h('div', 'vp-set-foot', `Following the song (its sound: the music player) · ${cur.follow.from}`));
    else if (view === 'main' && modeText) m.append(h('div', 'vp-set-foot', modeText));
    gear.setAttribute('aria-expanded', 'true');
    gear.classList.add('on');
    if (fresh) setTimeout(() => addEventListener('pointerdown', outside, true));
    (m.querySelector('.vp-set-row.on:not(:disabled)') || m.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
  }
  function closeSettings() {
    const m = stage.querySelector('.vp-set');
    if (m) m.remove();
    setView = null;
    gear.setAttribute('aria-expanded', 'false');
    gear.classList.remove('on');
    removeEventListener('pointerdown', outside, true);
  }
  function outside(e) { const m = stage.querySelector('.vp-set'); if (m && !m.contains(e.target) && !gear.contains(e.target)) closeSettings(); }
  // (what it shows changed while it's open: painted again, the same view)
  function repaintSettings() { if (setView) { const f = document.activeElement && stage.querySelector('.vp-set') && stage.querySelector('.vp-set').contains(document.activeElement) ? [...stage.querySelectorAll('.vp-set button')].indexOf(document.activeElement) : -1; openSettings(setView); if (f >= 0) stage.querySelectorAll('.vp-set button')[f]?.focus({ preventScroll: true }); } }
  gear.onclick = () => (setView ? closeSettings() : openSettings('main'));
  // In the panel: ↑ ↓ to move, → or Enter into a list, ← back, Esc closes.
  stage.addEventListener('keydown', (e) => {
    const m = stage.querySelector('.vp-set');
    if (!m || !m.contains(e.target)) return;
    if (e.target.matches('input[type=text]')) return; // (typing the speed)
    // [ ] and Backspace: the speed, here too (the slider moves with them)
    if (e.key === '[' || e.key === ']') { e.preventDefault(); e.stopPropagation(); stepSpeed(e.key === ']' ? 1 : -1); return; }
    if (e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); resetSpeed(); return; }
    const bs = [...m.querySelectorAll('button:not(:disabled), input:not(:disabled)')], i = bs.indexOf(document.activeElement);
    if (e.target.matches('input[type=range]') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) { e.stopPropagation(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); bs[(i + (e.key === 'ArrowDown' ? 1 : bs.length - 1)) % bs.length].focus(); }
    else if (e.key === 'ArrowRight' && document.activeElement.querySelector('.vp-set-c')) { e.preventDefault(); document.activeElement.click(); }
    else if (e.key === 'ArrowLeft' && setView !== 'main') { e.preventDefault(); openSettings('main'); }
    else if (e.key === 'Escape') { e.preventDefault(); if (setView !== 'main') openSettings('main'); else { closeSettings(); gear.focus(); } }
    else if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Tab') return;
    e.stopPropagation();
  });

  // ---------- Controls hide while it plays and the mouse is still ----------
  let idleT = 0;
  const idleShow = () => { stage.classList.remove('idle'); clearTimeout(idleT); };
  const idleArm = () => { idleShow(); idleT = setTimeout(() => { if (!video.paused && !stage.querySelector('.vp-menu') && !stage.matches(':focus-within .vp-ctrl *')) stage.classList.add('idle'); }, 2500); };
  stage.addEventListener('pointermove', () => { if (!video.paused) idleArm(); else idleShow(); });

  // ---------- Keys (in the Video section, not while typing) ----------
  const KEYS = [['Space / K', 'Play / pause'], ['← →', 'Back / forward 5 s'], ['Shift + ← →', '1 s'], ['↑ ↓', 'Volume'], ['M', 'Mute'], ['[ ]', 'Speed 5% down / up'], ['Backspace', 'Speed 100%'],
    [', .', 'A frame back / forward (paused)'], ['N P', 'Next / previous video'], ['A', 'Next sound track'], ['C', 'Next subtitles'], ['G H', 'Subtitles 0.1 s earlier / later'], ['- =', 'Sound 0.05 s earlier / later'],
    ['L', 'A-B loop: start, end, off'], ['S', 'Screenshot'], ['Z', 'Whole picture / fill the screen'], ['I', 'Mini player'], ['F', 'Full screen'], ['0 – 9', 'Jump to 0 – 90%'], ['?', 'These keys']];
  function keysHelp() {
    const k = $('vp-keys');
    if (!k.classList.contains('hidden')) { k.classList.add('hidden'); return; }
    k.textContent = '';
    const t = h('table');
    for (const [a, b] of KEYS) { const tr = h('tr'); tr.append(h('th', null, a), h('td', null, b)); t.append(tr); }
    k.append(h('b', null, 'Keys'), t);
    k.classList.remove('hidden');
  }
  // ---------- Home: arrow keys (and a game controller) move between the cards ----------
  const NAV = '.vh-card:not(.vh-dl), .vh-ep, .vh-hero .primary, .vh-now .primary, .vh-more, .vh-fold-h, .vh-tabs button, .vh-back, .vh-show-top .primary, .vh-ch-btns button';
  const navTargets = () => [...homeEl.querySelectorAll(NAV)].filter((x) => x.offsetParent !== null && !x.disabled);
  function homeMove(dir) {
    const all = navTargets();
    if (!all.length) return;
    homeEl.classList.add('vh-kbd');
    const a = document.activeElement;
    const go = (b) => { b.focus({ preventScroll: true }); b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); };
    if (!all.includes(a)) { go(all[0]); return; }
    // (the nearest one that way: straight ahead counts more than off to the side)
    const r = a.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const [dx, dy] = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[dir];
    let best = null, bs = Infinity;
    for (const b of all) {
      if (b === a) continue;
      const q = b.getBoundingClientRect(), vx = q.left + q.width / 2 - cx, vy = q.top + q.height / 2 - cy;
      const along = vx * dx + vy * dy;
      if (along <= 4) continue;
      const score = along + Math.abs(vx * dy - vy * dx) * 2.5;
      if (score < bs) { bs = score; best = b; }
    }
    if (best) go(best);
  }
  const homeBack = () => { if (homeShow || homeChannel) { homeShow = null; homeChannel = null; homeSig = ''; paintHome(); return true; } return false; };
  $('vp-home').addEventListener('pointerdown', () => $('vp-home').classList.remove('vh-kbd'));
  function homeNav(e) {
    if (!homeOn || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable], .vp-menu, .set-modal')) return false;
    const dir = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[e.key];
    if (dir) { e.preventDefault(); homeMove(dir); return true; }
    if (e.key === 'Backspace' && homeBack()) { e.preventDefault(); return true; }
    if (e.key === '/') { e.preventDefault(); qIn.focus(); return true; }
    return false;
  }
  // A controller (Xbox / PlayStation layout): the D-pad or left stick moves (on the home page) or seeks
  // and sets the volume (playing); A picks / plays or pauses; B goes back (to home); Start plays.
  let padRAF = 0, padRep = 0;
  const padWas = {};
  function padLoop() {
    padRAF = 0;
    const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
    if (!pads.length) return;
    padRAF = requestAnimationFrame(padLoop);
    if (!document.body.classList.contains('mode-video') || !document.hasFocus()) return;
    const p = pads[0], b = (i) => !!(p.buttons[i] && p.buttons[i].pressed);
    const ax = p.axes[0] || 0, ay = p.axes[1] || 0;
    const dir = b(12) || ay < -0.6 ? 'up' : b(13) || ay > 0.6 ? 'down' : b(14) || ax < -0.6 ? 'left' : b(15) || ax > 0.6 ? 'right' : null;
    const now = performance.now();
    if (dir && (dir !== padWas.dir || now > padRep)) { padRep = now + (dir === padWas.dir ? 150 : 400); padDir(dir); }
    padWas.dir = dir;
    for (const [i, fn] of [[0, padA], [1, padB], [9, padStart]]) { const on = b(i); if (on && !padWas[i]) fn(); padWas[i] = on; }
  }
  function padDir(dir) {
    if (homeOn) { homeMove(dir); return; }
    if (!cur) return;
    if (dir === 'left' || dir === 'right') { seekTo(abs() + (dir === 'right' ? 10 : -10)); osd(dir === 'right' ? '+10 s' : '−10 s'); return; }
    vol = Math.max(0, Math.min(1, vol + (dir === 'up' ? 0.05 : -0.05)));
    muted = false;
    paintVol();
    osd(`Volume ${Math.round(vol * 100)}%`);
  }
  function padA() {
    if (homeOn) { const a = document.activeElement; if (a && homeEl.contains(a) && a.matches(NAV)) a.click(); else homeMove('down'); return; }
    playPause();
  }
  function padB() { if (homeOn) { homeBack(); return; } if (isFull()) full(false); else goHome(true); }
  function padStart() { if (homeOn) { if (cur && !cur.follow) { goHome(false); video.play().catch(() => {}); } return; } playPause(); }
  addEventListener('gamepadconnected', () => { if (!padRAF) padRAF = requestAnimationFrame(padLoop); });
  function onKey(e) {
    if (!(document.body.classList.contains('mode-video') || (pipWin && e.view === pipWin)) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (homeNav(e)) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable], .vp-menu, .set-modal')) return;
    if (e.key === 'Escape' && isFull()) { e.preventDefault(); full(false); return; }
    if (document.querySelector('.set-modal:not(.hidden)')) return;
    const k = e.key;
    const act = {
      ' ': playPause, k: playPause, K: playPause,
      ArrowLeft: () => seekTo(abs() - (e.shiftKey ? 1 : 5)), ArrowRight: () => seekTo(abs() + (e.shiftKey ? 1 : 5)),
      ArrowUp: () => { vol = Math.min(1, vol + 0.05); muted = false; paintVol(); osd(`Volume ${Math.round(vol * 100)}%`); },
      ArrowDown: () => { vol = Math.max(0, vol - 0.05); paintVol(); osd(`Volume ${Math.round(vol * 100)}%`); },
      m: () => $('vp-mute').click(), M: () => $('vp-mute').click(),
      '[': () => stepSpeed(-1), ']': () => stepSpeed(1), Backspace: resetSpeed,
      ',': () => frame(-1), '.': () => frame(1),
      a: () => cur && cur.info.audio.length > 1 && setAudio((cur.a + 1) % cur.info.audio.length), A: () => cur && cur.info.audio.length > 1 && setAudio((cur.a + 1) % cur.info.audio.length),
      c: nextSub, C: nextSub,
      l: loopKey, L: loopKey, s: shot, S: shot, f: full, F: full, '?': keysHelp,
      n: () => playNear('next'), N: () => playNear('next'), p: () => playNear('prev'), P: () => playNear('prev'),
      g: () => nudge('s', -0.1, true), G: () => nudge('s', -0.1, true), h: () => nudge('s', 0.1, true), H: () => nudge('s', 0.1, true),
      '-': () => nudge('a', -0.05, true), '=': () => nudge('a', 0.05, true), '+': () => nudge('a', 0.05, true),
      z: toggleFill, Z: toggleFill, i: miniPlayer, I: miniPlayer,
      Home: () => seekTo(0), End: () => seekTo(dur() - 1),
    }[k] || (/^[0-9]$/.test(k) && cur ? () => seekTo((Number(k) / 10) * dur()) : null);
    if (!act || (!cur && k !== '?')) return;
    if (cur && cur.follow && /^[aAcClLsSnNpPgGhH,.\[\]=+-]$|^Backspace$/.test(k)) { e.preventDefault(); osd('Not for a music video'); return; }
    // (Space on a focused button: that button's own click, not play / pause too)
    if (k === ' ' && e.target.closest && e.target.closest('button') && e.target !== stage) return;
    e.preventDefault();
    act();
  }
  document.addEventListener('keydown', onKey);
  function nextSub() {
    const ch = subChoices();
    if (!cur || ch.length < 2) { osd('No subtitles in this video'); return; }
    const i = ch.findIndex((x) => same(x, cur.sub));
    setSub(ch[(i + 1) % ch.length]);
  }



  // ---------- Home: what you're watching, your shows and your videos, with pictures ----------
  // Shown when nothing's open, and by ⌂ Home (the open video waits, paused). A show opens its own page:
  // its picture, seasons as tabs, episodes with stills (a run of them plays while the pointer is on one).
  let homeOn = true, homeShow = null, homeSeason = null, homeSig = '';
  function goHome(on = true) {
    homeOn = on;
    $('vp').classList.toggle('home', on);
    if (on) {
      closeNativeEmbed();
      if (cur && !video.paused && !mini()) video.pause();
      homeSig = ''; paintHome(); pollDls();
    } else { homeShow = null; homeChannel = null; }
    placeGlow();
  }
  $('vp-home-btn').onclick = () => goHome(true);
  // A 16:9 picture, asked for once it's about to scroll into sight.
  const picIO = new IntersectionObserver((ents) => {
    for (const en of ents) {
      if (!en.isIntersecting) continue;
      picIO.unobserve(en.target);
      const ask = en.target._ask;
      en.target._ask = null;
      if (ask) Promise.resolve().then(ask).then((u) => {
        const url = u && (typeof u === 'string' ? u : u.url);
        if (!url || !en.target.isConnected) return;
        const img = new Image();
        img.alt = '';
        img.decoding = 'async';
        img.onload = () => img.classList.add('in');
        img.src = url;
        en.target.append(img);
        if (en.target._got) en.target._got(url);
      }).catch(() => {});
    }
  }, { rootMargin: '300px' });
  function pic(ask, placeholder) {
    const d = h('div', 'vh-pic');
    if (placeholder) d.append(h('span', 'vh-ph', placeholder));
    if (ask && api.vpStill) { d._ask = ask; picIO.observe(d); }
    return d;
  }
  // While the pointer rests on it (half a second): a run of stills across the video.
  function strip(card, p, file) {
    let timer = 0, wait = 0, img = null, urls = null, i = 0, on = false;
    card.addEventListener('pointerenter', () => {
      on = true;
      wait = setTimeout(async () => {
        if (!api.vpStrip) return;
        if (!urls) urls = await api.vpStrip(file).catch(() => []);
        if (!on || !urls.length) return;
        img = img || p.appendChild(Object.assign(new Image(), { className: 'in', alt: '' }));
        const step = () => { img.src = urls[i++ % urls.length]; };
        step();
        timer = setInterval(step, 700);
      }, 500);
    });
    card.addEventListener('pointerleave', () => { on = false; clearTimeout(wait); clearInterval(timer); if (img) { img.remove(); img = null; } i = 0; });
  }
  const bar = (p, frac) => { if (frac > 0) { const b = h('i', 'vh-bar'); b.style.width = `${Math.min(100, frac * 100)}%`; p.append(b); } };
  const sec = (title, cls) => { const s = h('section', 'vh-sec'); const hd = h('div', 'vh-h'); hd.append(h('b', null, title)); s.append(hd); const body = h('div', cls); s.append(body); return [s, body, hd]; };
  const nice = (f) => (f.ep ? `${f.ep.show} · ${epCode(f.ep)}` : f.name.replace(/\.[^.]+$/, ''));
  function card(title, sub, p, onClick) {
    const c = h('button', 'vh-card');
    c.type = 'button';
    c.append(p, h('span', 'vh-t', title), h('span', 'vh-s', sub));
    c.onclick = onClick;
    return c;
  }
  // ---------- The home page's own state: search, sort, hide watched, by folder (kept) ----------
  const homePref = { sort: 'new', hide: false, byFolder: false };
  try { Object.assign(homePref, JSON.parse(localStorage.getItem('vp.home') || '{}')); } catch { /* defaults */ }
  const saveHomePref = () => { try { localStorage.setItem('vp.home', JSON.stringify(homePref)); } catch { /* not kept */ } };
  let folded = new Set();
  try { folded = new Set(JSON.parse(localStorage.getItem('vp.homeFold') || '[]')); } catch { /* none */ }
  let homeQ = '', homeAll = false, homeChannel = null, yt = null, dls = [];
  let homeView = 'home', homeCatalogDetail = null, homeCatalogSeason = 1;
  let vapiHome = null, vapiBookmarks = [], vapiPlugins = [], vapiCfg = null;
  let discoverState = { source: 'auto', type: 'movie', genre: '', sortBy: 'trending', page: 1, q: '', items: [], hasMore: false, loading: false, error: '' };
  const homeEl = $('vp-home');
  const toolbar = h('div', 'vh-tools');
  const navGroup = h('div', 'vh-nav');
  const navBtns = {};
  for (const [k, label] of [['home', 'Home'], ['discover', 'Discover'], ['watchlist', 'Watchlist']]) {
    const b = h('button', `vh-tool${k === 'home' ? ' on' : ''}`, label);
    b.type = 'button';
    b.onclick = () => {
      homeView = k;
      homeCatalogDetail = null;
      homeShow = null;
      homeChannel = null;
      for (const [kk, btn] of Object.entries(navBtns)) btn.classList.toggle('on', kk === k);
      if (k === 'discover' && !discoverState.items.length) loadVapiDiscover(false);
      if (k === 'watchlist') loadVapiBookmarks();
      homeSig = '';
      paintHome();
    };
    navBtns[k] = b;
    navGroup.append(b);
  }
  const pluginsBtn = h('button', 'vh-tool', 'Plugins (0)');
  pluginsBtn.type = 'button';
  pluginsBtn.title = 'Connect streaming plugins to Nabbit endpoints';
  pluginsBtn.onclick = () => openPluginModal();
  const qIn = h('input');
  qIn.type = 'search';
  qIn.placeholder = 'Search videos & catalog…';
  qIn.setAttribute('aria-label', 'Search your videos and catalog');
  let discoverSearchT = 0;
  qIn.oninput = () => {
    homeQ = qIn.value.trim().toLowerCase();
    if (homeView === 'discover') {
      discoverState.q = qIn.value.trim();
      clearTimeout(discoverSearchT);
      discoverSearchT = setTimeout(() => loadVapiDiscover(false), 320);
    }
    homeSig = '';
    paintHome();
  };
  qIn.onkeydown = (e) => { if (e.key === 'Enter' && homeQ && !homeEl.querySelector('.vh-card')) goYouTube(qIn.value.trim()); if (e.key === 'Escape') { qIn.value = ''; qIn.oninput(); } };
  const sortSel = h('select');
  sortSel.setAttribute('aria-label', 'Sort videos');
  for (const [v, t] of [['new', 'Newest first'], ['name', 'By name'], ['size', 'Biggest first'], ['unwatched', 'Not watched first']]) { const o = h('option', null, t); o.value = v; sortSel.append(o); }
  sortSel.value = homePref.sort;
  sortSel.onchange = () => { homePref.sort = sortSel.value; saveHomePref(); homeSig = ''; paintHome(); };
  const tbtn = (label, fn, title) => { const b = h('button', 'vh-tool', label); b.type = 'button'; if (title) b.title = title; b.onclick = fn; return b; };
  const hideBtn = tbtn('Hide watched', () => { homePref.hide = !homePref.hide; saveHomePref(); homeSig = ''; paintHome(); }, 'Leave out videos you\'ve watched');
  const luckyBtn = tbtn('🎲 Surprise me', () => surprise(), 'Play something you haven\'t watched yet');
  const followBtn = tbtn('+ Follow a channel', () => { followBox.classList.toggle('hidden'); if (!followBox.classList.contains('hidden')) fIn.focus(); }, 'New uploads from a YouTube channel or playlist, downloaded for you');
  const ytBtn = tbtn('', () => goYouTube(qIn.value.trim()));
  ytBtn.classList.add('vh-yt');
  toolbar.append(navGroup, qIn, ytBtn, sortSel, hideBtn, luckyBtn, followBtn, pluginsBtn);
  // Following a channel or playlist: its link, and how many of its newest to get now.
  const followBox = h('form', 'vh-follow hidden');
  const fIn = h('input');
  fIn.type = 'url';
  fIn.placeholder = 'A YouTube channel, playlist, or one of its videos';
  fIn.setAttribute('aria-label', 'Channel or playlist link');
  const fGrab = h('select');
  for (const [v, t] of [['3', 'Its newest 3 now'], ['0', 'Only new ones'], ['10', 'Its newest 10 now']]) { const o = h('option', null, t); o.value = v; fGrab.append(o); }
  const fQ = h('select');
  for (const [v, t] of [['best', 'Best quality'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']]) { const o = h('option', null, t); o.value = v; fQ.append(o); }
  const fGo = h('button', 'primary', 'Follow');
  fGo.type = 'submit';
  const fMsg = h('span', 'vh-follow-msg');
  const fNote = h('p', 'vh-follow-note', 'Nabbit checks it a few times a day and downloads new uploads (one at a time, with the pauses in Settings → Video Downloader).');
  const fSubs = h('button', 'vh-hbtn', 'Or bring in your YouTube subscriptions…');
  fSubs.type = 'button';
  fSubs.onclick = () => { followBox.classList.add('hidden'); importSubs(); };
  followBox.append(fIn, fGrab, fQ, fGo, fMsg, fNote, fSubs);
  followBox.onsubmit = async (e) => {
    e.preventDefault();
    const url = fIn.value.trim();
    if (!url) { fIn.focus(); return; }
    fGo.disabled = true;
    fMsg.textContent = 'Looking it up…';
    try {
      const s = await api.ytFollow(url, { grab: Number(fGrab.value), quality: fQ.value });
      fMsg.textContent = `Following ${s.name}`;
      fIn.value = '';
      setTimeout(() => { followBox.classList.add('hidden'); fMsg.textContent = ''; }, 1800);
      refresh();
    } catch (err) { fMsg.textContent = clean(err); }
    fGo.disabled = false;
  };
  const dlBox = h('section', 'vh-sec vh-dls hidden');
  const homeBody = h('div', 'vh-body');
  homeEl.append(toolbar, followBox, homeBody);
  // Words in the search box: on YouTube (the Video Downloader's search: its results there)
  function goYouTube(q) {
    if (!q) return;
    if (window.NabbitMode) window.NabbitMode.set('toolbox');
    const tab = document.querySelector('.tab[data-mode="video"]');
    if (tab && !tab.classList.contains('active')) tab.click();
    const u = $('dl-url'), f = $('dl-form');
    if (!u || !f) return;
    u.value = q;
    f.requestSubmit();
  }

  // ---------- What the home page shows, worked out from your folders and YouTube's details ----------
  const metaOf = (f) => (yt && yt.meta && yt.meta[f]) || null;
  const doneOf = (f) => !!(f.seen && f.seen.done);
  const inDir = (file, dir) => !!dir && file.toLowerCase().startsWith(`${dir.toLowerCase().replace(/[\\/]+$/, '')}${file.includes('\\') ? '\\' : '/'}`);
  const dirOf = (file) => file.replace(/[\\/][^\\/]*$/, '');
  const matchQ = (...xs) => !homeQ || xs.some((x) => String(x || '').toLowerCase().includes(homeQ));
  const hideOk = (f) => !homePref.hide || !doneOf(f);
  const WEEK = 7 * 864e5;
  function homeData() {
    const rest = shows ? shows.rest : [];
    const going = list ? list.going.filter((f) => !(cur && cur.file === f.file)) : [];
    const goingSet = new Set(going.map((f) => f.file));
    const later = rest.filter((f) => (metaOf(f.file) && metaOf(f.file).later) || inDir(f.file, yt && yt.laterDir));
    const laterSet = new Set(later.map((f) => f.file));
    // Channels: the ones you follow, and any with 2 or more of its videos here
    const ch = new Map();
    for (const s of (yt && yt.follows) || []) ch.set(`f:${s.id}`, { key: `f:${s.id}`, name: s.name, follow: s, files: [] });
    const byFeed = new Map(((yt && yt.follows) || []).map((s) => [s.feedId, `f:${s.id}`]));
    for (const f of rest) {
      const m = metaOf(f.file);
      if (!m || laterSet.has(f.file)) continue;
      const key = m.sub && ch.has(`f:${m.sub}`) ? `f:${m.sub}` : byFeed.get(m.channelId) || `c:${m.channelId || m.channel}`;
      if (!ch.has(key)) ch.set(key, { key, name: m.channel || 'A channel', channelId: m.channelId, follow: null, files: [] });
      ch.get(key).files.push({ ...f, yt: m });
    }
    const channels = [...ch.values()].filter((c) => c.follow || c.files.length >= 2);
    for (const c of channels) c.files.sort((a, b) => String(b.yt.uploaded || '').localeCompare(String(a.yt.uploaded || '')) || b.at - a.at);
    const inCh = new Set(channels.flatMap((c) => c.files.map((f) => f.file)));
    const movies = rest.filter((f) => f.movie && !metaOf(f.file) && !laterSet.has(f.file));
    const movieSet = new Set(movies.map((f) => f.file));
    const videos = rest.filter((f) => !laterSet.has(f.file) && !inCh.has(f.file) && !movieSet.has(f.file));
    // Up next: the next episode of each show you're part way through (not one you're in the middle of)
    const upNext = [];
    for (const x of (shows ? shows.shows : []).slice().sort((a, b) => b.at - a.at)) {
      if (!x.watched || x.watched >= x.count) continue;
      const e = x.seasons.flatMap((n) => n.eps).find((y) => y.file === x.upNext);
      if (e && !goingSet.has(e.file) && !doneOf(e)) upNext.push({ show: x, e });
    }
    // Recently added: the last week's, newest first (episodes too)
    const eps = (shows ? shows.shows : []).flatMap((x) => x.seasons.flatMap((n) => n.eps.map((e) => ({ ...e, showName: x.name }))));
    const recent = [...rest, ...eps].filter((f) => Date.now() - f.at < WEEK && !doneOf(f) && !goingSet.has(f.file)).sort((a, b) => b.at - a.at).slice(0, 20);
    return { going, later, channels, movies, videos, upNext, recent };
  }
  const isNew = (f) => Date.now() - (f.at || 0) < WEEK && !doneOf(f) && !(f.seen && f.seen.t > 10);
  function sortVideos(xs) {
    const by = homePref.sort;
    const nm = (f) => f.name.toLowerCase();
    return xs.slice().sort(by === 'name' ? (a, b) => nm(a).localeCompare(nm(b), undefined, { numeric: true })
      : by === 'size' ? (a, b) => b.size - a.size
      : by === 'unwatched' ? (a, b) => doneOf(a) - doneOf(b) || b.at - a.at
      : (a, b) => b.at - a.at);
  }
  // A video's card: its still (a run of them while the pointer rests on it), how far you got, New.
  function videoCard(f, title, sub, at = '0.2') {
    const p = pic(() => api.vpStill(f.file, at));
    if (f.seen && f.seen.d) bar(p, f.seen.done ? 1 : f.seen.t / f.seen.d);
    if (doneOf(f)) p.append(h('span', 'vh-done', 'Watched'));
    else if (isNew(f)) p.append(h('span', 'vh-new', 'New'));
    const c = card(title, sub, p, () => load(f.file));
    c.title = f.file;
    strip(c, p, f.file);
    return c;
  }
  const dateOf = (f) => new Date(f.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  const ytDate = (d) => (/^\d{8}$/.test(d || '') ? new Date(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6))).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  function surprise() {
    const d = homeData();
    const pool = [...d.upNext.map((u) => u.e.file), ...[...d.videos, ...d.movies, ...d.later, ...d.channels.flatMap((c) => c.files)].filter((f) => !doneOf(f) && !(f.seen && f.seen.t > 10)).map((f) => f.file)];
    if (!pool.length) { osd('Nothing left you haven\'t watched'); return; }
    load(pool[Math.floor(Math.random() * pool.length)]);
  }
  // A select in a shelf's heading (its setting).
  function headSel(label, opts, val, onChange) {
    const l = h('label', 'vh-hsel');
    const s = h('select');
    for (const [v, t] of opts) { const o = h('option', null, t); o.value = String(v); s.append(o); }
    s.value = String(val);
    s.onchange = () => onChange(s.value);
    l.append(h('span', null, label), s);
    return l;
  }
  const headBtn = (label, fn) => { const b = h('button', 'vh-hbtn', label); b.type = 'button'; b.onclick = fn; return b; };

  // ---------- FishyStream-style Backend API (video-api.js) ----------
  async function loadVapiHome(force) {
    if (!api.vapiHome) return;
    const [hm, bms, pls, cfg] = await Promise.all([
      api.vapiHome({ force: force === true }).catch(() => null),
      api.vapiBookmarks().catch(() => []),
      api.vapiPlugins().catch(() => []),
      api.vapiConfig().catch(() => null),
    ]);
    if (hm) vapiHome = hm;
    if (Array.isArray(bms)) vapiBookmarks = bms;
    if (Array.isArray(pls)) {
      vapiPlugins = pls;
      pluginsBtn.textContent = `Plugins (${pls.length})`;
    }
    if (cfg) vapiCfg = cfg;
    homeSig = '';
    paintHome();
  }

  async function loadVapiBookmarks() {
    if (!api.vapiBookmarks) return;
    vapiBookmarks = await api.vapiBookmarks().catch(() => []);
    homeSig = '';
    paintHome();
  }

  async function loadVapiDiscover(more = false) {
    if (!api.vapiDiscover) return;
    discoverState.loading = true;
    discoverState.error = '';
    if (!more) { discoverState.page = 1; discoverState.items = []; }
    else discoverState.page += 1;
    homeSig = '';
    paintHome();
    try {
      const r = await api.vapiDiscover({
        source: discoverState.source,
        type: discoverState.type,
        genre: discoverState.genre,
        sortBy: discoverState.sortBy,
        page: discoverState.page,
        limit: 24,
        q: discoverState.q,
      });
      discoverState.items = more ? [...discoverState.items, ...(r.items || [])] : (r.items || []);
      discoverState.hasMore = !!r.hasMore;
    } catch (e) {
      discoverState.error = clean(e);
    }
    discoverState.loading = false;
    homeSig = '';
    paintHome();
  }

  const isBookmarked = (id) => vapiBookmarks.some((b) => b._id === id);

  async function toggleCatalogBookmark(item) {
    if (!api.vapiBookmarkToggle || !item) return;
    await api.vapiBookmarkToggle(item).catch(() => {});
    vapiBookmarks = await api.vapiBookmarks().catch(() => vapiBookmarks);
    homeSig = '';
    paintHome();
  }

  function catalogCard(item, { dismissible = false } = {}) {
    const p = h('div', 'vh-pic vh-poster');
    if (item.posterUrl) {
      const img = new Image();
      img.className = 'in';
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = item.posterUrl;
      img.onerror = () => img.remove();
      p.append(img);
    } else {
      p.append(h('span', 'vh-ph', item.title));
    }
    if (item.new) p.append(h('span', 'vh-new', 'NEW'));
    if (item.voteAverage) p.append(h('span', 'vh-dur', `★ ${item.voteAverage}`));
    if (item.progress > 0 && item.progress < 1) bar(p, item.progress);
    p.append(h('span', 'vh-play', '▶'));

    const sub = [item.type === 'tv' ? 'TV' : 'Movie', item.year, (item.genre || []).slice(0, 2).join(', ')].filter(Boolean).join(' · ');
    const c = card(item.title, sub, p, () => openCatalogDetail(item));
    c.dataset.k = `cat:${item._id}`;

    const bm = h('button', `vh-x${dismissible ? ' vh-x2' : ''}`, isBookmarked(item._id) ? '★' : '☆');
    bm.type = 'button';
    bm.title = isBookmarked(item._id) ? 'Remove from Watchlist' : 'Save to Watchlist (improves recommendations)';
    bm.onclick = (e) => { e.stopPropagation(); toggleCatalogBookmark(item); };
    p.append(bm);

    if (dismissible) {
      const no = h('button', 'vh-x', '✕');
      no.type = 'button';
      no.title = 'Not interested';
      no.onclick = async (e) => {
        e.stopPropagation();
        await api.vapiRecsDismiss(item._id).catch(() => {});
        if (vapiHome && vapiHome.recommendations) {
          vapiHome.recommendations.items = vapiHome.recommendations.items.filter((x) => x._id !== item._id);
        }
        homeSig = '';
        paintHome();
      };
      p.append(no);
    }
    return c;
  }

  async function openCatalogDetail(item) {
    if (!item || !api.vapiDetail) return;
    homeCatalogDetail = { loading: true, item, detail: null, episodes: [], sources: null, subtitles: null, season: 1 };
    homeCatalogSeason = 1;
    homeShow = null;
    homeChannel = null;
    homeSig = '';
    if (homeOn) paintHome(); else goHome(true);
    $('vp-home').scrollTop = 0;

    try {
      const det = await api.vapiDetail(item.type || 'movie', item._id);
      if (!homeCatalogDetail || homeCatalogDetail.item._id !== item._id) return;
      homeCatalogDetail.detail = det;
      homeCatalogDetail.loading = false;
      const [srcRes, epRes] = await Promise.all([
        api.vapiSources({
          type: det.isAnime ? 'anime' : det.type,
          tmdbId: det.tmdbId,
          imdbId: det.imdbId,
          anilistId: det.anilistId,
          season: det.type === 'tv' ? 1 : undefined,
          episode: det.type === 'tv' ? 1 : undefined,
          title: det.title,
        }).catch(() => ({ sources: [], pluginsConnected: 0 })),
        det.type === 'tv' ? api.vapiSeason(det.type, det._id, 1).catch(() => ({ episodes: [] })) : Promise.resolve({ episodes: [] }),
      ]);
      if (!homeCatalogDetail || homeCatalogDetail.item._id !== item._id) return;
      homeCatalogDetail.sources = srcRes;
      homeCatalogDetail.episodes = epRes.episodes || det.episodesList || [];
      homeSig = '';
      paintHome();
    } catch (e) {
      if (homeCatalogDetail && homeCatalogDetail.item._id === item._id) {
        homeCatalogDetail.loading = false;
        homeCatalogDetail.error = clean(e);
        homeSig = '';
        paintHome();
      }
    }
  }

  let activeEmbedQueue = [], activeEmbedIdx = 0, activeEmbedDet = null, activeEmbedEp = null, embedFallbackTimer = 0, embedStarted = false;
  function clearEmbedTimer() { clearTimeout(embedFallbackTimer); embedFallbackTimer = 0; }
  function embedStageBounds() {
    const r = stage.getBoundingClientRect();
    const topBar = 40;
    return { x: r.left, y: r.top + topBar, width: Math.max(0, r.width), height: Math.max(0, r.height - topBar) };
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      const embBar = $('vp-embed-bar');
      if (api.vpEmbedBounds && embBar && !embBar.classList.contains('hidden') && !homeOn) {
        api.vpEmbedBounds(embedStageBounds()).catch(() => {});
      }
    }).observe(stage);
  }
  if (api.onVpEmbedEvent) {
    api.onVpEmbedEvent((ev) => {
      if (!ev) return;
      const curSrc = activeEmbedQueue[activeEmbedIdx];
      if (ev.type === 'loaded') {
        embedStarted = true;
        clearEmbedTimer();
        if (curSrc && api.vapiProviderRate) api.vapiProviderRate(curSrc.pluginId, true, 0).catch(() => {});
      } else if (ev.type === 'error' && activeEmbedQueue.length > 1) {
        clearEmbedTimer();
        if (curSrc && api.vapiProviderRate) api.vapiProviderRate(curSrc.pluginId, false, 0).catch(() => {});
        if (activeEmbedIdx + 1 < activeEmbedQueue.length) {
          activeEmbedIdx += 1;
          osd(`Load failed (${ev.code}). Trying ${activeEmbedQueue[activeEmbedIdx].name}…`);
          playCatalogSource(activeEmbedQueue[activeEmbedIdx], activeEmbedDet, activeEmbedEp);
        }
      }
    });
  }
  window.addEventListener('message', (ev) => {
    const emb = $('vp-embed');
    if (!emb || emb.classList.contains('hidden')) return;
    if (ev.source !== emb.contentWindow) return;
    embedStarted = true;
    clearEmbedTimer();
  });
  async function playBestCatalogSource(det, ep, preloaded) {
    if (!det || !api.vapiSources) return;
    let sources = Array.isArray(preloaded) ? preloaded : null;
    if (!sources) {
      osd('Checking plugins concurrently…');
      const sr = await api.vapiSources({
        type: det.isAnime ? 'anime' : det.type,
        tmdbId: det.tmdbId,
        imdbId: det.imdbId,
        anilistId: det.anilistId,
        season: ep ? (ep.seasonNumber || homeCatalogSeason) : (det.type === 'tv' ? 1 : undefined),
        episode: ep ? ep.episodeNumber : (det.type === 'tv' ? 1 : undefined),
        title: det.title,
      }).catch(() => ({ sources: [] }));
      sources = sr.sources || [];
    }
    if (!sources.length) {
      osd('No plugins are actively serving this title.');
      return;
    }
    activeEmbedQueue = sources;
    activeEmbedDet = det;
    activeEmbedEp = ep;
    for (let i = 0; i < sources.length; i++) {
      activeEmbedIdx = i;
      const ok = await playCatalogSource(sources[i], det, ep);
      if (ok) return;
    }
    osd('Could not start playback from any active plugin.');
  }

  async function playCatalogSource(src, det, ep) {
    if (!src || !api.vapiScrape) return false;
    osd(`Loading ${src.pluginName || src.pluginId}…`);
    try {
      const res = await api.vapiScrape({ url: src.url, pluginId: src.pluginId, source: src.server });
      if (!res || !res.streamUrl) throw new Error('Plugin did not return a streamUrl.');
      goHome(false);
      stage.classList.add('has');
      $('vp-empty').classList.add('hidden');
      const emb = $('vp-embed'), embBar = $('vp-embed-bar'), embBack = $('vp-embed-back'), embNext = $('vp-embed-next');
      if (res.mediaType === 'embed' && (api.vpEmbedOpen || emb)) {
        video.pause();
        video.removeAttribute('src');
        clearEmbedTimer();
        embedStarted = false;
        if (embBar) embBar.classList.remove('hidden');
        if (embBack) embBack.onclick = () => { clearEmbedTimer(); goHome(true); };
        if (embNext) {
          embNext.classList.toggle('hidden', activeEmbedQueue.length <= 1);
          embNext.onclick = () => {
            clearEmbedTimer();
            if (!activeEmbedQueue.length) return;
            activeEmbedIdx = (activeEmbedIdx + 1) % activeEmbedQueue.length;
            playCatalogSource(activeEmbedQueue[activeEmbedIdx], activeEmbedDet || det, activeEmbedEp || ep);
          };
        }
        if (api.vpEmbedOpen) {
          if (emb) { emb.src = 'about:blank'; emb.classList.add('hidden'); }
          requestAnimationFrame(() => api.vpEmbedOpen(res.streamUrl, embedStageBounds()).catch(() => {}));
        } else if (emb) {
          emb.referrerPolicy = src.referrerPolicy || 'no-referrer-when-downgrade';
          emb.src = res.streamUrl;
          emb.classList.remove('hidden');
        }
        // Verbatim FishyStream 15s auto-fallback if the embed player doesn't start
        if (activeEmbedQueue.length > 1) {
          embedFallbackTimer = setTimeout(() => {
            if (embedStarted || (embBar && embBar.classList.contains('hidden'))) return;
            if (api.vapiProviderRate) api.vapiProviderRate(src.pluginId, false, 0).catch(() => {});
            if (activeEmbedIdx + 1 < activeEmbedQueue.length) {
              activeEmbedIdx += 1;
              osd(`${src.pluginName || src.pluginId} did not start. Trying ${activeEmbedQueue[activeEmbedIdx].name}…`);
              playCatalogSource(activeEmbedQueue[activeEmbedIdx], activeEmbedDet || det, activeEmbedEp || ep);
            }
          }, 15000);
        }
      } else {
        clearEmbedTimer();
        closeNativeEmbed();
        video.src = res.streamUrl;
        video.play().catch(() => {});
      }
      if (api.vapiProgress && det) {
        api.vapiProgress({
          contentId: det._id,
          title: det.title,
          type: det.type,
          posterUrl: det.posterUrl,
          genre: det.genre,
          tmdbId: det.tmdbId,
          imdbId: det.imdbId,
          anilistId: det.anilistId,
          seasonNumber: ep ? ep.seasonNumber : undefined,
          episodeNumber: ep ? ep.episodeNumber : undefined,
          positionSeconds: 10,
          durationSeconds: 3600,
        }).catch(() => {});
      }
      return true;
    } catch (e) {
      osd(clean(e));
      return false;
    }
  }

  function paintCatalogDetail(el) {
    const d = homeCatalogDetail;
    const det = d.detail || d.item;
    const top = h('div', 'vh-show-top');
    const bg = h('div', 'vh-show-bg');
    if (det.backdropUrl || det.posterUrl) bg.style.backgroundImage = `url("${det.backdropUrl || det.posterUrl}")`;
    const back = h('button', 'vh-back', '‹ Back');
    back.type = 'button';
    back.onclick = () => { homeCatalogDetail = null; homeSig = ''; paintHome(); };

    const metaBits = [det.type === 'tv' ? 'TV Series' : 'Movie', det.year, det.duration, det.voteAverage ? `★ ${det.voteAverage}` : '', (det.genre || []).join(', ')].filter(Boolean);
    const activeSources = (d.sources && d.sources.sources) || [];
    const btns = h('div', 'vh-ch-btns');
    const playBtn = h('button', 'primary', d.loading ? 'Checking plugins…' : activeSources.length ? `▶ Play (${activeSources[0].name})` : '▶ Play');
    playBtn.type = 'button';
    playBtn.disabled = d.loading || !activeSources.length;
    playBtn.onclick = () => playBestCatalogSource(det, det.type === 'tv' ? (d.episodes[0] || { seasonNumber: homeCatalogSeason, episodeNumber: 1 }) : null, det.type === 'tv' && homeCatalogSeason !== 1 ? null : activeSources);
    const bmBtn = h('button', 'vh-hbtn', isBookmarked(det._id) ? '★ In Watchlist' : '☆ Add to Watchlist');
    bmBtn.type = 'button';
    bmBtn.onclick = () => toggleCatalogBookmark(det);
    const plugBtn = h('button', 'vh-hbtn', 'Plugin Endpoints…');
    plugBtn.type = 'button';
    plugBtn.onclick = () => openPluginModal();
    btns.append(playBtn, bmBtn, plugBtn);
    top.append(bg, back, h('h2', null, det.title), h('p', null, metaBits.join(' · ')), btns);
    el.append(top);

    if (det.description) el.append(h('p', 'vh-cat-desc', det.description));

    const [srcSec, srcBody, srcHd] = sec('Playback Sources (Actively Serving)', 'vh-sources');
    if (d.sources && d.sources.checkedCount) {
      srcHd.append(h('span', 'vh-count', `${activeSources.length} of ${d.sources.checkedCount} active`));
    }
    if (d.loading) {
      srcBody.append(h('p', 'vh-none', 'Concurrently checking connected plugins…'));
    } else if (d.error) {
      srcBody.append(h('p', 'vh-err', d.error));
    } else if (activeSources.length) {
      for (const s of activeSources) {
        const rel = s.rating && (s.rating.ok + s.rating.fail) > 0 ? `${Math.round(((s.rating.ok + 1) / (s.rating.ok + s.rating.fail + 2)) * 100)}%` : '';
        const meta = [s.preferred ? '★' : '', rel, s.latencyMs != null ? `${s.latencyMs}ms` : ''].filter(Boolean).join(' · ');
        const wrap = h('div', 'vh-src-chip');
        const b = h('button', `vh-tool${s.preferred ? ' on' : ''}`, `▶ ${s.name}${meta ? ` (${meta})` : ''}`);
        b.type = 'button';
        b.onclick = () => playCatalogSource(s, det);
        const prefBtn = h('button', 'vh-tool', s.preferred ? '★' : '☆');
        prefBtn.type = 'button';
        prefBtn.title = s.preferred ? 'Unpin preferred provider' : 'Prefer this provider first';
        prefBtn.onclick = async () => {
          if (!api.vapiProviderPrefsSet) return;
          await api.vapiProviderPrefsSet({ preferId: s.pluginId });
          openCatalogDetail(det);
        };
        const hideSrcBtn = h('button', 'vh-tool', '✕');
        hideSrcBtn.type = 'button';
        hideSrcBtn.title = 'Block this provider';
        hideSrcBtn.onclick = async () => {
          if (!api.vapiProviderPrefsSet) return;
          await api.vapiProviderPrefsSet({ blockId: s.pluginId });
          openCatalogDetail(det);
        };
        wrap.append(b, prefBtn, hideSrcBtn);
        srcBody.append(wrap);
      }
    } else {
      const note = h('div', 'vh-recs-note');
      const btn = h('button', 'primary', 'Connect Plugin…');
      btn.type = 'button';
      btn.onclick = () => openPluginModal();
      note.append(h('span', null, 'No connected plugins are actively serving this title right now. You can connect an external plugin endpoint in Plugins.'), btn);
      srcBody.append(note);
    }
    el.append(srcSec);

    if (det.type === 'tv' && (det.seasons || d.episodes.length)) {
      const count = Math.max(1, Number(det.seasons) || 1);
      const tabs = h('div', 'vh-tabs');
      for (let sn = 1; sn <= Math.min(count, 25); sn++) {
        const b = h('button', sn === homeCatalogSeason ? 'on' : null, `Season ${sn}`);
        b.type = 'button';
        b.onclick = async () => {
          homeCatalogSeason = sn;
          const r = await api.vapiSeason(det.type, det._id, sn).catch(() => ({ episodes: [] }));
          if (homeCatalogDetail) { homeCatalogDetail.episodes = r.episodes || []; homeSig = ''; paintHome(); }
        };
        tabs.append(b);
      }
      el.append(tabs);
      if (d.episodes.length) {
        const epList = h('div', 'vh-eps');
        for (const ep of d.episodes) {
          const row = h('div', 'vh-ep');
          const p = h('div', 'vh-pic');
          const epImg = ep.stillUrl || det.backdropUrl || det.posterUrl;
          if (epImg) {
            const img = new Image(); img.className = 'in'; img.src = epImg; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
            p.append(img);
          } else {
            p.append(h('span', 'vh-ph', `E${ep.episodeNumber}`));
          }
          const tx = h('div', 'vh-ep-t');
          tx.append(h('b', null, `E${ep.episodeNumber} · ${ep.name}`), h('span', null, ep.overview || ep.airDate || ''));
          row.append(p, tx);
          row.onclick = () => playBestCatalogSource(det, ep);
          epList.append(row);
        }
        el.append(epList);
      }
    }

    if (det.related && det.related.length) {
      const [rSec, rRow] = sec('More Like This', 'vh-row');
      for (const rel of det.related.slice(0, 16)) rRow.append(catalogCard(rel));
      el.append(rSec);
    }
  }

  function paintDiscover(el) {
    const bar2 = h('div', 'vh-disc-bar');
    const mkSel = (opts, val, onChange) => {
      const sel = h('select');
      for (const [v, t] of opts) { const o = h('option', null, t); o.value = v; sel.append(o); }
      sel.value = val;
      sel.onchange = () => { onChange(sel.value); loadVapiDiscover(false); };
      return sel;
    };
    bar2.append(
      mkSel([['auto', 'Auto Source'], ['tmdb', 'TMDB (Movies/TV)'], ['anime', 'Anime (AniList)']], discoverState.source, (v) => { discoverState.source = v; }),
      mkSel([['movie', 'Movies'], ['tv', 'TV Shows']], discoverState.type, (v) => { discoverState.type = v; }),
      mkSel([['trending', 'Trending'], ['popular', 'Popular'], ['new', 'New Releases'], ['rating', 'Top Rated']], discoverState.sortBy, (v) => { discoverState.sortBy = v; }),
      mkSel([['', 'All Genres'], ['action', 'Action'], ['adventure', 'Adventure'], ['animation', 'Animation'], ['comedy', 'Comedy'], ['crime', 'Crime'], ['drama', 'Drama'], ['fantasy', 'Fantasy'], ['horror', 'Horror'], ['mystery', 'Mystery'], ['romance', 'Romance'], ['sci-fi', 'Sci-Fi'], ['thriller', 'Thriller']], discoverState.genre, (v) => { discoverState.genre = v; }),
    );
    el.append(bar2);
    if (discoverState.error) el.append(h('p', 'vh-err', discoverState.error));
    const [s, grid] = sec(discoverState.q ? `Search: ${discoverState.q}` : 'Discover Catalog', 'vh-grid');
    for (const item of discoverState.items) grid.append(catalogCard(item));
    if (!discoverState.items.length && !discoverState.loading) grid.append(h('p', 'vh-none', 'No catalog items found.'));
    el.append(s);
    if (discoverState.loading) el.append(h('p', 'vh-none', 'Loading catalog…'));
    if (discoverState.hasMore && !discoverState.loading) {
      const more = h('button', 'vh-more', 'Load more');
      more.type = 'button';
      more.onclick = () => loadVapiDiscover(true);
      el.append(more);
    }
  }

  function paintWatchlist(el) {
    const [s, grid, hd] = sec('Watchlist & Recommendation Seeds', 'vh-grid');
    hd.append(h('span', 'vh-count', `${vapiBookmarks.length} saved`));
    for (const item of vapiBookmarks) grid.append(catalogCard(item));
    if (!vapiBookmarks.length) grid.append(h('p', 'vh-none', 'Star any movie, show, or anime on Home or Discover to save it here and personalise recommendations.'));
    el.append(s);
  }

  async function openPluginModal() {
    const cfg = await api.vapiConfig().catch(() => vapiCfg || {});
    vapiPlugins = await api.vapiPlugins().catch(() => vapiPlugins);
    const box = h('div', 'vh-modal');
    const panel = h('div', 'vh-modal-p');
    const close = () => box.remove();
    box.onclick = (e) => { if (e.target === box) close(); };
    box.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };

    panel.append(
      h('b', null, 'Streaming Plugin Endpoints & API'),
      h('p', 'vh-modal-n', `Nabbit Video API: ${cfg.apiUrl || 'http://127.0.0.1:<port>/api'} · Endpoints: POST /api/plugins/register, GET /api/sources, GET /api/scrape, GET /api/subtitles`),
    );

    const tmdbRow = h('div', 'vh-plug-row');
    const tmdbIn = h('input');
    tmdbIn.type = 'password';
    tmdbIn.placeholder = cfg.hasTmdbKey ? 'TMDB API Key configured (enter new to replace)' : 'Optional TMDB API Key (for Movies/TV catalog)';
    const tmdbSave = h('button', 'vh-tool', 'Save Key');
    tmdbSave.type = 'button';
    tmdbSave.onclick = async () => {
      await api.vapiConfigSet({ tmdbApiKey: tmdbIn.value.trim() }).catch(() => {});
      tmdbIn.value = '';
      loadVapiHome(true);
      close();
    };
    tmdbRow.append(tmdbIn, tmdbSave);
    panel.append(tmdbRow);

    const listBox = h('div', 'vh-modal-l');
    const renderList = () => {
      listBox.textContent = '';
      if (!vapiPlugins.length) {
        listBox.append(h('p', 'vh-none', 'No streaming plugins connected.'));
        return;
      }
      for (const pl of vapiPlugins) {
        const row = h('div', 'vh-plug-item');
        row.append(h('span', null, `${pl.name} (${pl.id}) · ${pl.endpoint}`), h('small', null, pl.capabilities.join(', ')));
        const rm = h('button', 'vh-tool', 'Disconnect');
        rm.type = 'button';
        rm.onclick = async () => {
          await api.vapiPluginUnregister(pl.id).catch(() => {});
          vapiPlugins = await api.vapiPlugins().catch(() => []);
          pluginsBtn.textContent = `Plugins (${vapiPlugins.length})`;
          renderList();
        };
        row.append(rm);
        listBox.append(row);
      }
    };
    renderList();
    panel.append(listBox);

    const regForm = h('form', 'vh-plug-form');
    const idIn = h('input'); idIn.placeholder = 'Plugin ID (e.g. my-stream-plugin)';
    const nameIn = h('input'); nameIn.placeholder = 'Display Name';
    const urlIn = h('input'); urlIn.type = 'url'; urlIn.placeholder = 'Endpoint URL (e.g. http://127.0.0.1:8787)';
    const msg = h('span', 'vh-follow-msg');
    const addBtn = h('button', 'primary', 'Connect Plugin');
    addBtn.type = 'submit';
    regForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api.vapiPluginRegister({ id: idIn.value.trim(), name: nameIn.value.trim() || idIn.value.trim(), endpoint: urlIn.value.trim(), capabilities: ['sources', 'resolve', 'subtitles'] });
        vapiPlugins = await api.vapiPlugins().catch(() => []);
        pluginsBtn.textContent = `Plugins (${vapiPlugins.length})`;
        idIn.value = ''; nameIn.value = ''; urlIn.value = '';
        msg.textContent = 'Connected.';
        renderList();
      } catch (err) { msg.textContent = clean(err); }
    };
    regForm.append(idIn, nameIn, urlIn, addBtn, msg);
    panel.append(regForm);

    const btns = h('div', 'vh-modal-b');
    const doneBtn = h('button', 'ghost', 'Close');
    doneBtn.type = 'button';
    doneBtn.onclick = close;
    btns.append(doneBtn);
    panel.append(btns);
    box.append(panel);
    homeEl.append(box);
  }

  // ---------- Recommendations (youtube-home.js): your YouTube home feed, or picks without signing in ----------
  // A card downloads the video and starts it when it's ready (⏱: into Watch later instead; ✕: not
  // interested, gone from here).
  let recs = null;
  const getting = new Map(); // video id → { job, later }
  async function loadRecs(force) {
    if (!api.ytRecs) return;
    const r = await api.ytRecs(force === true).catch(() => null);
    if (!r) return;
    recs = r;
    homeSig = '';
    paintHome();
  }
  const views = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));
  async function getIt(x, toLater) {
    if (getting.has(x.id)) { osd(getting.get(x.id).later ? 'Already on its way to Watch later' : 'Already downloading: it starts when it\'s ready'); return; }
    try {
      const job = await api.ytGet(x.id, { later: !!toLater, title: x.title });
      getting.set(x.id, { job, later: !!toLater });
      osd(toLater ? `Saving for later: ${x.title}` : `Downloading: ${x.title} (it starts when it's ready)`);
    } catch (e) { osd(clean(e)); }
    homeSig = '';
    paintHome();
  }
  if (api.onDone) api.onDone((d) => {
    const hit = [...getting].find(([, g]) => g.job === d.id);
    if (!hit) return;
    getting.delete(hit[0]);
    // (one you picked to watch: started, unless something else is playing now)
    if (d.ok && !hit[1].later && d.output && (homeOn || !cur || video.paused)) load(d.output);
    else if (!d.ok && d.error !== 'Cancelled') osd(`Couldn't download it: ${d.error || ''}`);
    refresh(true);
  });
  function remoteCard(x) {
    const p = h('div', 'vh-pic');
    const img = new Image();
    img.className = 'in';
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = `https://i.ytimg.com/vi/${x.id}/mqdefault.jpg`;
    p.append(img);
    if (x.duration) p.append(h('span', 'vh-dur', clock(x.duration)));
    const g = getting.get(x.id);
    if (g) p.append(h('span', 'vh-new', g.later ? 'Saving for later…' : 'Downloading…'));
    else p.append(h('span', 'vh-play', '⬇'));
    const sub = [x.channel, x.views ? `${views(x.views)} views` : '', x.published ? ago(x.published) : ''].filter(Boolean).join(' · ');
    const c = card(x.title || x.id, sub, p, () => getIt(x, false));
    c.title = `${x.title}\nClick to download it and watch`;
    c.dataset.k = `y:${x.id}`;
    const later = h('button', 'vh-x vh-x2', '⏱');
    later.type = 'button';
    later.title = 'Watch later (download it into Watch later)';
    later.setAttribute('aria-label', `Watch ${x.title} later`);
    later.onclick = (e) => { e.stopPropagation(); getIt(x, true); };
    const no = h('button', 'vh-x', '✕');
    no.type = 'button';
    no.title = 'Not interested (gone from here)';
    no.setAttribute('aria-label', `Not interested in ${x.title}`);
    no.onclick = async (e) => {
      e.stopPropagation();
      await api.ytRecsHide(x.id).catch(() => {});
      for (const gr of recs.groups) gr.items = gr.items.filter((y) => y.id !== x.id);
      homeSig = '';
      paintHome();
    };
    p.append(later, no);
    return c;
  }
  function paintRecs(el) {
    if (!recs || homeQ) return;
    const controls = (hd) => {
      hd.append(headSel('Recommendations', [['account', 'From your YouTube account'], ['public', 'Without signing in'], ['off', 'Off']], recs.mode, async (v) => { recs = await api.ytRecsMode(v).catch(() => recs); homeSig = ''; paintHome(); if (v !== 'off') loadRecs(true); }));
      if (recs.mode !== 'off') hd.append(headBtn(recs.busy ? 'Looking…' : 'Refresh', async (e) => { e.target.textContent = 'Looking…'; await loadRecs(true); }));
    };
    const groups = recs.groups.filter((g) => g.items.length);
    if (recs.mode === 'off' || (!groups.length && !(recs.mode === 'account' && !recs.signedIn))) {
      // (nothing to show yet, or turned off: only the setting, at the end of the page)
      return 'tail';
    }
    let first = true;
    if (recs.mode === 'account' && !recs.signedIn) {
      const [s, row, hd] = sec('Recommended for you', 'vh-row');
      controls(hd);
      const note = h('div', 'vh-recs-note');
      const sign = h('button', 'primary', 'Sign in…');
      sign.type = 'button';
      sign.onclick = async () => { try { await api.ytmSignIn(); } catch { /* closed */ } loadRecs(true); };
      note.append(h('span', null, 'Sign in with your YouTube (YouTube Music) account to see what YouTube recommends you. Until then, these are picks from what you watch.'), sign);
      row.replaceWith(note);
      el.append(s);
      first = false;
    }
    for (const g of groups) {
      const [s, row, hd] = sec(g.title, 'vh-row');
      if (first) { controls(hd); first = false; }
      if (g.key === 'rec' && recs.error) hd.append(h('span', 'vh-err', recs.error));
      if (g.key === 'ytlater') hd.append(headBtn(`Download all ${g.items.length}`, async (e) => { e.target.disabled = true; for (const x of g.items) if (!getting.has(x.id)) await getIt(x, true); }));
      for (const x of g.items.slice(0, 30)) row.append(remoteCard(x));
      el.append(s);
    }
    return '';
  }
  // Your YouTube subscriptions, to follow (picked from a list).
  async function importSubs() {
    const box = h('div', 'vh-modal');
    const panel = h('div', 'vh-modal-p');
    const close = () => box.remove();
    box.onclick = (e) => { if (e.target === box) close(); };
    box.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    panel.append(h('b', null, 'Your YouTube subscriptions'), h('p', 'vh-modal-n', 'Reading them from your YouTube account…'));
    box.append(panel);
    homeEl.append(box);
    let list;
    try { list = await api.ytSubs(); } catch (e) { panel.querySelector('.vh-modal-n').textContent = clean(e); return; }
    panel.textContent = '';
    const fresh = list.filter((c) => !c.followed);
    panel.append(h('b', null, 'Your YouTube subscriptions'), h('p', 'vh-modal-n', fresh.length
      ? `Pick the ones to follow here: their new uploads download for you from now on (nothing older). These are the channels in your subscriptions feed; one that hasn't uploaded in a long while may be missing.`
      : 'You already follow every channel in your subscriptions feed.'));
    const all = h('label', 'vh-modal-all');
    const allBox = h('input');
    allBox.type = 'checkbox';
    all.append(allBox, h('span', null, 'All of them'));
    const ul = h('div', 'vh-modal-l');
    const boxes = [];
    for (const c of fresh) {
      const l = h('label');
      const b = h('input');
      b.type = 'checkbox';
      b.onchange = () => paintN();
      boxes.push([b, c]);
      l.append(b, h('span', null, c.name), h('small', null, `${c.count} recent`));
      ul.append(l);
    }
    allBox.onchange = () => { for (const [b] of boxes) b.checked = allBox.checked; paintN(); };
    const go = h('button', 'primary', 'Follow');
    go.type = 'button';
    const cancel = h('button', 'ghost', 'Cancel');
    cancel.type = 'button';
    cancel.onclick = close;
    const paintN = () => { const n = boxes.filter(([b]) => b.checked).length; go.textContent = n ? `Follow ${n}` : 'Follow'; go.disabled = !n; };
    paintN();
    go.onclick = async () => {
      const pick = boxes.filter(([b]) => b.checked).map(([, c]) => ({ channelId: c.channelId, name: c.name }));
      go.disabled = true;
      go.textContent = `Following ${pick.length}…`;
      const r = await api.ytFollowMany(pick).catch((e) => ({ followed: 0, errors: [clean(e)] }));
      osd(`Following ${r.followed} channel${r.followed === 1 ? '' : 's'}${r.errors.length ? ` (${r.errors.length} couldn't be)` : ''}`);
      close();
      refresh();
    };
    const btns = h('div', 'vh-modal-b');
    btns.append(cancel, go);
    if (fresh.length) panel.append(all, ul);
    panel.append(btns);
    (fresh.length ? allBox : cancel).focus();
  }

  function paintHome() {
    if (!homeOn) return;
    const sig = JSON.stringify([homeView, homeCatalogDetail && [homeCatalogDetail.item._id, homeCatalogDetail.loading, homeCatalogSeason, homeCatalogDetail.episodes.length, homeCatalogDetail.sources && homeCatalogDetail.sources.sources.length],
      vapiHome && [vapiHome.featured.length, vapiHome.continueWatching.length, vapiHome.recommendations.items.map((x) => x._id), vapiHome.shelves.map((s) => s.key)],
      vapiBookmarks.map((b) => b._id), discoverState.page, discoverState.loading, discoverState.items.length, discoverState.error,
      homeShow, homeSeason, homeChannel, homeQ, homePref, homeAll, [...folded], cur && cur.file, list && list.going.map((f) => [f.file, Math.round(f.t / 30)]),
      shows && shows.shows.map((x) => [x.key, x.watched, x.upNext]), shows && shows.rest.map((f) => [f.file, f.seen && f.seen.done]), shows && shows.folders,
      yt && [yt.follows.map((s) => [s.id, s.name, s.keep, s.days, s.quality, s.shorts, s.error, s.last]), Object.keys(yt.meta).length, yt.prefs],
      recs && [recs.mode, recs.signedIn, recs.busy, recs.error, recs.groups.map((g) => [g.key, g.items.map((x) => x.id).join()])], [...getting.keys()]]);
    if (sig === homeSig) return;
    homeSig = sig;
    const el = homeBody, keep = homeEl.scrollTop;
    const focusKey = document.activeElement && homeEl.contains(document.activeElement) ? document.activeElement.dataset.k : null;
    el.textContent = '';
    const page = homeShow || homeChannel || homeCatalogDetail;
    toolbar.classList.toggle('hidden', !!page);
    if (page) followBox.classList.add('hidden');
    hideBtn.setAttribute('aria-pressed', String(homePref.hide));
    hideBtn.classList.toggle('on', homePref.hide);
    sortSel.value = homePref.sort;
    ytBtn.classList.toggle('hidden', !homeQ);
    ytBtn.textContent = `Search YouTube for “${qIn.value.trim().slice(0, 40)}” ›`;
    if (homeCatalogDetail) { paintCatalogDetail(el); return; }
    if (homeShow) { paintShowPage(el); return; }
    if (homeChannel) { paintChannelPage(el); return; }
    if (homeView === 'discover') { paintDiscover(el); return; }
    if (homeView === 'watchlist') { paintWatchlist(el); return; }
    const d = homeData();
    // What's open (paused while you're here), else the big picture: what to carry on with
    if (!homeQ && cur && !cur.follow) {
      const now = h('div', 'vh-now'), c = cur, t = abs();
      const p = pic(() => api.vpStill(c.file, t));
      bar(p, dur() ? t / dur() : 0);
      const tx = h('div', 'vh-now-t');
      const back = h('button', 'primary', '▶ Back to it');
      back.type = 'button';
      back.onclick = () => { goHome(false); video.play().catch(() => {}); };
      tx.append(h('small', null, 'Open now'), h('b', null, c.info.title || c.file.split(/[\\/]/).pop()), h('span', 'vh-s', `${clock(t)} of ${clock(dur())}`), back);
      now.append(p, tx);
      el.append(now);
    } else if (!homeQ) {
      const g = d.going[0], u = d.upNext[0], r = d.recent[0];
      const pickHero = g ? { file: g.file, at: g.t, title: nice(g), sub: `${clock(Math.max(0, g.d - g.t))} left`, label: '▶ Carry on', small: 'Continue watching' }
        : u ? { file: u.e.file, at: '0.3', title: `${u.show.name} · ${epCode(u.e)}`, sub: u.e.title || '', label: '▶ Play next', small: 'Up next', show: u.show }
        : r ? { file: r.file, at: '0.25', title: r.showName ? `${r.showName} · ${epCode(r)}` : (metaOf(r.file) && metaOf(r.file).title) || r.name.replace(/\.[^.]+$/, ''), sub: `Added ${dateOf(r)}`, label: '▶ Play', small: 'New' } : null;
      if (pickHero) {
        const hero = h('div', 'vh-hero');
        const bg = h('div', 'vh-hero-bg');
        const shown = (u2) => { const url = u2 && (typeof u2 === 'string' ? u2 : u2.url); if (url) bg.style.backgroundImage = `url("${url}")`; };
        (pickHero.show && api.vpPoster ? api.vpPoster(pickHero.show.seasons.flatMap((n) => n.eps.map((e) => e.file))) : api.vpStill(pickHero.file, pickHero.at)).then(shown).catch(() => {});
        const go = h('button', 'primary', pickHero.label);
        go.type = 'button';
        go.dataset.k = 'hero';
        go.onclick = () => load(pickHero.file);
        hero.append(bg, h('small', null, pickHero.small), h('h2', null, pickHero.title), h('p', null, pickHero.sub), go);
        el.append(hero);
      } else if (vapiHome && vapiHome.featured && vapiHome.featured.length) {
        const feat = vapiHome.featured[0];
        const hero = h('div', 'vh-hero');
        const bg = h('div', 'vh-hero-bg');
        if (feat.backdropUrl || feat.posterUrl) bg.style.backgroundImage = `url("${feat.backdropUrl || feat.posterUrl}")`;
        const go = h('button', 'primary', '▶ View Details');
        go.type = 'button';
        go.dataset.k = 'hero';
        go.onclick = () => openCatalogDetail(feat);
        hero.append(bg, h('small', null, 'Featured'), h('h2', null, feat.title), h('p', null, feat.description ? feat.description.slice(0, 140) : (feat.genre || []).join(' · ')), go);
        el.append(hero);
      }
    }
    // FishyStream-style Catalog Continue Watching, Picked For Your Queue & Shelves
    if (!homeQ && vapiHome) {
      if (vapiHome.continueWatching && vapiHome.continueWatching.length) {
        const [s, row] = sec('Continue Watching (Catalog)', 'vh-row');
        for (const item of vapiHome.continueWatching) row.append(catalogCard(item));
        el.append(s);
      }
      if (vapiHome.recommendations && vapiHome.recommendations.items && vapiHome.recommendations.items.length) {
        const [s, row, hd] = sec('Picked For Your Queue', 'vh-row');
        if (vapiHome.recommendations.topGenres && vapiHome.recommendations.topGenres.length) {
          hd.append(h('span', 'vh-count', vapiHome.recommendations.topGenres.join(' · ')));
        }
        hd.append(headBtn('Refresh', async (e) => { e.target.textContent = 'Refreshing…'; await loadVapiHome(true); }));
        for (const item of vapiHome.recommendations.items) row.append(catalogCard(item, { dismissible: true }));
        el.append(s);
      }
      for (const sh of vapiHome.shelves || []) {
        if (!sh.items || !sh.items.length) continue;
        const [s, row] = sec(sh.title, 'vh-row');
        for (const item of sh.items.slice(0, 24)) row.append(catalogCard(item));
        el.append(s);
      }
    }
    // Downloading now (painted on its own as it goes: paintDls)
    if (!homeQ) { el.append(dlBox); paintDls(); }
    // Continue watching
    const going = d.going.filter((f) => matchQ(f.name, f.ep && f.ep.show));
    if (going.length) {
      const [s, row] = sec('Continue watching', 'vh-row');
      for (const f of going) {
        const p = pic(() => api.vpStill(f.file, f.t));
        bar(p, f.d ? f.t / f.d : 0);
        p.append(h('span', 'vh-play', '▶'));
        const c = card(nice(f), `${f.ep && f.ep.title ? `${f.ep.title} · ` : ''}${clock(Math.max(0, f.d - f.t))} left`, p, () => load(f.file));
        c.dataset.k = `g:${f.file}`;
        const x = h('button', 'vh-x', '✕');
        x.type = 'button';
        x.title = 'Remove from Continue watching';
        x.setAttribute('aria-label', `Remove ${f.name} from Continue watching`);
        x.onclick = async (e) => { e.stopPropagation(); await api.vpForget(f.file).catch(() => {}); refresh(); };
        p.append(x);
        row.append(c);
      }
      el.append(s);
    }
    // Up next
    const up = d.upNext.filter((u) => matchQ(u.show.name, u.e.title));
    if (up.length) {
      const [s, row] = sec('Up next', 'vh-row');
      for (const u of up) {
        const c = videoCard(u.e, `${u.show.name} · ${epCode(u.e)}`, u.e.title || `Episode ${u.e.ep}`, '0.3');
        c.dataset.k = `u:${u.e.file}`;
        row.append(c);
      }
      el.append(s);
    }
    // Watch later
    const later = d.later.filter((f) => hideOk(f) && matchQ(f.name, metaOf(f.file) && metaOf(f.file).channel));
    if (later.length || (!homeQ && d.later.length)) {
      const [s, row, hd] = sec('Watch later', 'vh-row');
      hd.append(headSel('Watched ones', [[0, 'Kept'], [1, 'To the Recycle Bin after a day'], [7, 'To the Recycle Bin after 7 days']], (yt && yt.prefs.laterDays) || 0, async (v) => { await api.ytPrefs({ laterDays: Number(v) }).catch(() => {}); refresh(); }));
      for (const f of later) {
        const m = metaOf(f.file);
        const c = videoCard(f, (m && m.title) || f.name.replace(/\.[^.]+$/, ''), [m && m.channel, `saved ${dateOf(f)}`].filter(Boolean).join(' · '));
        c.dataset.k = `l:${f.file}`;
        row.append(c);
      }
      if (!later.length) row.append(h('p', 'vh-none', 'All watched.'));
      el.append(s);
    }
    // Recommendations
    const recTail = paintRecs(el);
    // Recently added
    const recent = d.recent.filter((f) => matchQ(f.name, f.showName));
    if (recent.length && !homeQ) {
      const [s, row] = sec('Recently added', 'vh-row');
      for (const f of recent) {
        const m = metaOf(f.file);
        const c = videoCard(f, f.showName ? `${f.showName} · ${epCode(f)}` : (m && m.title) || f.name.replace(/\.[^.]+$/, ''), [m && m.channel, `added ${dateOf(f)}`].filter(Boolean).join(' · '));
        c.dataset.k = `r:${f.file}`;
        row.append(c);
      }
      el.append(s);
    }
    // Channels
    const chans = d.channels.filter((c) => matchQ(c.name) || c.files.some((f) => matchQ(f.yt.title)));
    if (chans.length) {
      const [s, grid, hd] = sec('Channels', 'vh-grid');
      if (recs && recs.signedIn) hd.append(headBtn('Bring in your YouTube subscriptions', () => importSubs()));
      if (yt && yt.follows.length) hd.append(headBtn(yt.checking ? 'Checking…' : 'Check for new videos', async (e) => { e.target.textContent = 'Checking…'; await api.ytCheck().catch(() => {}); refresh(); }));
      hd.append(headSel('Watched YouTube downloads', [[0, 'Kept'], [7, 'To the Recycle Bin after 7 days'], [30, 'To the Recycle Bin after 30 days']], (yt && yt.prefs.cleanDays) || 0, async (v) => { await api.ytPrefs({ cleanDays: Number(v) }).catch(() => {}); refresh(); }));
      for (const c of chans) {
        const files = c.files.filter(hideOk);
        const newest = c.files[0];
        const p = pic(newest ? () => api.vpStill(newest.file, '0.2') : null, c.name);
        const notSeen = c.files.filter((f) => !doneOf(f) && !(f.seen && f.seen.t > 10)).length;
        if (notSeen) p.append(h('span', 'vh-new', `${notSeen} new`));
        if (c.follow) p.append(h('span', 'vh-follow-tag', 'Following'));
        const sub = c.follow && c.follow.error ? `! ${c.follow.error}` : `${files.length} video${files.length === 1 ? '' : 's'}${c.follow && !c.files.length ? ' · the first ones are on their way' : ''}`;
        const cd = card(c.name, sub, p, () => { homeChannel = c.key; homeSig = ''; paintHome(); homeEl.scrollTop = 0; });
        cd.dataset.k = `c:${c.key}`;
        grid.append(cd);
      }
      el.append(s);
    }
    // Shows
    const sh = shows ? shows.shows.filter((x) => matchQ(x.name) && (!homePref.hide || x.watched < x.count)) : [];
    if (sh.length) {
      const [s, grid] = sec('Shows', 'vh-grid');
      for (const x of sh) {
        const files = x.seasons.flatMap((n) => n.eps.map((e) => e.file));
        const p = pic(() => api.vpPoster(files), x.name);
        bar(p, x.watched / x.count);
        const upE = x.seasons.flatMap((n) => n.eps).find((e) => e.file === x.upNext);
        const sub = x.watched === x.count ? `All ${x.count} watched` : x.watched && upE ? `Next: ${epCode(upE)}` : `${x.seasons.length > 1 ? `${x.seasons.length} seasons · ` : ''}${x.count} episodes`;
        const c = card(x.name, sub, p, () => openShowPage(x.key));
        c.dataset.k = `s:${x.key}`;
        grid.append(c);
      }
      el.append(s);
    }
    // Movies
    const mv = sortVideos(d.movies.filter((f) => hideOk(f) && matchQ(f.name, f.movie.title)));
    if (mv.length) {
      const [s, grid] = sec('Movies', 'vh-grid');
      for (const f of mv) {
        const c = videoCard(f, f.movie.title, `${f.movie.year} · ${size(f.size)}`, '0.15');
        c.dataset.k = `m:${f.file}`;
        grid.append(c);
      }
      el.append(s);
    }
    // Other videos: newest first (or as you sort them), all of them, or by folder
    const vids = sortVideos(d.videos.filter((f) => hideOk(f) && matchQ(f.name)));
    if (vids.length) {
      const [s, grid, hd] = sec('Videos', 'vh-grid');
      const fb = headBtn(homePref.byFolder ? '▦ All together' : '▤ By folder', () => { homePref.byFolder = !homePref.byFolder; saveHomePref(); homeSig = ''; paintHome(); });
      hd.append(h('span', 'vh-count', String(vids.length)), fb);
      const one = (f) => { const c = videoCard(f, f.name.replace(/\.[^.]+$/, ''), `${size(f.size)} · ${dateOf(f)}`); c.dataset.k = `v:${f.file}`; return c; };
      if (homePref.byFolder) {
        grid.className = 'vh-folders';
        const by = new Map();
        for (const f of vids) { const dd = dirOf(f.file); if (!by.has(dd)) by.set(dd, []); by.get(dd).push(f); }
        for (const [dd, fs] of [...by].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
          const box = h('div', 'vh-fold');
          const shut = folded.has(dd);
          const tb = h('button', `vh-fold-h${shut ? ' shut' : ''}`);
          tb.type = 'button';
          tb.dataset.k = `d:${dd}`;
          tb.setAttribute('aria-expanded', String(!shut));
          tb.title = dd;
          tb.append(h('span', 'vh-fold-c', shut ? '▸' : '▾'), h('b', null, dd.split(/[\\/]/).slice(-2).join(' › ')), h('span', 'vh-count', String(fs.length)));
          tb.onclick = () => { if (folded.has(dd)) folded.delete(dd); else folded.add(dd); try { localStorage.setItem('vp.homeFold', JSON.stringify([...folded].slice(-200))); } catch { /* not kept */ } homeSig = ''; paintHome(); };
          box.append(tb);
          if (!shut) { const g2 = h('div', 'vh-grid'); for (const f of fs) g2.append(one(f)); box.append(g2); }
          grid.append(box);
        }
      } else {
        const n = homeAll || homeQ ? vids.length : Math.min(vids.length, 60);
        for (const f of vids.slice(0, n)) grid.append(one(f));
        if (n < vids.length) {
          const more = h('button', 'vh-more', `Show all ${vids.length}`);
          more.type = 'button';
          more.dataset.k = 'more';
          more.onclick = () => { homeAll = true; homeSig = ''; paintHome(); };
          s.append(more);
        }
      }
      el.append(s);
    }
    if (recTail === 'tail' && !homeQ && api.ytRecs) {
      const s = h('section', 'vh-sec vh-recs-off');
      const hd = h('div', 'vh-h');
      hd.append(h('b', null, 'Recommendations'));
      hd.append(headSel('', [['account', 'From your YouTube account'], ['public', 'Without signing in'], ['off', 'Off']], recs.mode, async (v) => { recs = await api.ytRecsMode(v).catch(() => recs); homeSig = ''; paintHome(); if (v !== 'off') loadRecs(true); }));
      if (recs.mode !== 'off') hd.append(h('span', 'vh-count', recs.busy ? 'Looking for some…' : 'None yet: they come from what you download from YouTube and watch'));
      s.append(hd);
      el.append(s);
    }
    if (!el.querySelector('.vh-sec:not(.vh-dls):not(.vh-recs-off), .vh-now, .vh-hero')) {
      const e = h('div', 'vh-empty');
      const row = h('div', 'vh-empty-row');
      if (homeQ) {
        const go = h('button', 'primary', `Search YouTube for “${qIn.value.trim().slice(0, 40)}”`);
        go.type = 'button';
        go.onclick = () => goYouTube(qIn.value.trim());
        row.append(go);
        e.append(h('b', null, 'Nothing here matches'), h('p', null, homePref.hide ? 'Watched videos are hidden (Hide watched, above).' : 'None of your videos, shows or channels have that in their name.'), row);
      } else {
        const open = h('button', 'primary', 'Open a video…');
        open.type = 'button';
        open.onclick = () => $('vp-open').click();
        const add = h('button', 'ghost', '+ Add a folder');
        add.type = 'button';
        add.onclick = async () => { const f = await api.vpFolderAdd().catch(() => null); if (f) refresh(true); };
        row.append(open, add);
        e.append(h('b', null, shows ? 'Your videos will show up here' : 'Looking for your videos…'), h('p', null, 'Videos you download with Nabbit land here on their own. Add the folders your shows are in and they\'re put together by show and season (from names like "S02E07"). Follow a YouTube channel (above) and its new videos come here too. Or drop a video anywhere on this window.'), row);
      }
      el.append(e);
    }
    homeEl.scrollTop = keep;
    // (the card you were on, still focused after a repaint)
    if (focusKey) { const f = [...homeEl.querySelectorAll('[data-k]')].find((x) => x.dataset.k === focusKey); if (f) f.focus({ preventScroll: true }); }
  }
  // ---------- Downloading now: video downloads running (Nabbit's jobs), as they go ----------
  let dlSig = '', dlTimer = 0;
  function paintDls() {
    const sig = JSON.stringify(dls.map((j) => [j.id, j.status, Math.round(j.percent)]));
    if (sig === dlSig && dlBox.childNodes.length) return;
    dlSig = sig;
    dlBox.textContent = '';
    dlBox.classList.toggle('hidden', !dls.length);
    if (!dls.length) return;
    const hd = h('div', 'vh-h');
    hd.append(h('b', null, 'Downloading now'));
    dlBox.append(hd);
    const row = h('div', 'vh-row');
    for (const j of dls) {
      const c = h('div', 'vh-card vh-dl');
      const p = h('div', 'vh-pic');
      p.append(h('span', 'vh-ph', `${Math.round(j.percent || 0)}%`));
      const b = h('i', 'vh-bar');
      b.style.width = `${Math.max(2, Math.min(100, j.percent || 0))}%`;
      p.append(b);
      c.append(p, h('span', 'vh-t', String(j.title).replace(/^(Video|Watch later|Following)\s·\s/, '')), h('span', 'vh-s', j.status || ''));
      row.append(c);
    }
    dlBox.append(row);
  }
  async function pollDls() {
    clearTimeout(dlTimer);
    if (!api.ytDownloads) return;
    const visible = homeOn && document.body.classList.contains('mode-video') && !document.hidden;
    if (visible) {
      let now = await api.ytDownloads().catch(() => []);
      if (!Array.isArray(now)) now = [];
      const ended = dls.some((j) => !now.some((x) => x.id === j.id));
      dls = now;
      if (!homeShow && !homeChannel) paintDls();
      // (one finished: it's playable now; the folders looked through again)
      if (ended) refresh(true);
    }
    dlTimer = setTimeout(pollDls, visible && dls.length ? 1500 : 4000);
  }
  setTimeout(pollDls, 1500);
  if (api.onYtHomeChanged) api.onYtHomeChanged(() => refresh());

  // ---------- A channel's page: its videos, newest first; following it, and how ----------
  function paintChannelPage(el) {
    const d = homeData();
    const c = d.channels.find((x) => x.key === homeChannel);
    if (!c) { homeChannel = null; homeSig = ''; paintHome(); return; }
    const s = c.follow;
    const top = h('div', 'vh-show-top');
    const bg = h('div', 'vh-show-bg');
    if (c.files[0]) api.vpStill(c.files[0].file, '0.3').then((u) => { const url = u && (typeof u === 'string' ? u : u.url); if (url) bg.style.backgroundImage = `url("${url}")`; }).catch(() => {});
    const back = h('button', 'vh-back', '‹ Home');
    back.type = 'button';
    back.onclick = () => { homeChannel = null; homeSig = ''; paintHome(); };
    const watched = c.files.filter(doneOf).length;
    const info = `${c.files.length} video${c.files.length === 1 ? '' : 's'} here · ${watched} watched${s ? ` · following${s.last ? `, last looked ${ago(s.last)}` : ''}` : ''}`;
    const btns = h('div', 'vh-ch-btns');
    if (s) {
      btns.append(headBtn('Check for new videos', async (e) => { e.target.textContent = 'Checking…'; await api.ytCheck().catch(() => {}); refresh(); }));
      btns.append(headBtn('Stop following', async () => { await api.ytUnfollow(s.id).catch(() => {}); refresh(); }));
    } else if (c.channelId) {
      const f = h('button', 'primary', '+ Follow');
      f.type = 'button';
      f.onclick = async () => { f.disabled = true; try { await api.ytFollow(`https://www.youtube.com/channel/${c.channelId}`, { grab: 0 }); refresh(); } catch (err) { osd(clean(err)); f.disabled = false; } };
      btns.append(f);
    }
    top.append(bg, back, h('h2', null, c.name), h('p', null, info), ...(s && s.error ? [h('p', 'vh-err', s.error)] : []), btns);
    el.append(top);
    // How it's followed
    if (s) {
      const set = h('div', 'vh-ch-set');
      const upd = (p) => api.ytFollowSet(s.id, p).then(() => refresh()).catch((e) => osd(clean(e)));
      set.append(
        headSel('Keep', [[0, 'All of them'], [5, 'The newest 5'], [10, 'The newest 10'], [20, 'The newest 20'], [50, 'The newest 50']], s.keep || 0, (v) => upd({ keep: Number(v) })),
        headSel('Watched ones', [[0, 'Kept'], [1, 'To the Recycle Bin after a day'], [7, 'After 7 days'], [30, 'After 30 days']], s.days || 0, (v) => upd({ days: Number(v) })),
        headSel('Quality', [['best', 'Best'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']], s.quality || 'best', (v) => upd({ quality: v })),
        headSel('Shorts', [['0', 'Leave them'], ['1', 'Get them too']], s.shorts ? '1' : '0', (v) => upd({ shorts: v === '1' })),
      );
      el.append(set);
    }
    const grid = h('div', 'vh-grid');
    for (const f of c.files.filter(hideOk)) {
      const cd = videoCard(f, f.yt.title || f.name.replace(/\.[^.]+$/, ''), [ytDate(f.yt.uploaded), f.seen && f.seen.d ? clock(f.seen.d) : ''].filter(Boolean).join(' · '));
      cd.dataset.k = `cv:${f.file}`;
      grid.append(cd);
    }
    if (!c.files.length) grid.append(h('p', 'vh-none', 'Nothing downloaded from it yet: new uploads come here as they come out.'));
    el.append(grid);
  }
  function openShowPage(key) {
    homeShow = key;
    homeChannel = null;
    homeSeason = null;
    homeSig = '';
    if (homeOn) paintHome(); else goHome(true);
    $('vp-home').scrollTop = 0;
  }
  function paintShowPage(el) {
    const x = shows && shows.shows.find((y) => y.key === homeShow);
    if (!x) { homeShow = null; homeSig = ''; paintHome(); return; }
    const eps = x.seasons.flatMap((n) => n.eps);
    const up = eps.find((e) => e.file === x.upNext) || eps[0];
    // The top: its picture behind, its name, carry on
    const top = h('div', 'vh-show-top');
    const bg = h('div', 'vh-show-bg');
    if (api.vpPoster) api.vpPoster(eps.map((e) => e.file)).then((r) => { if (r && r.url) bg.style.backgroundImage = `url("${r.url}")`; }).catch(() => {});
    const back = h('button', 'vh-back', '‹ Home');
    back.type = 'button';
    back.onclick = () => { homeShow = null; homeSig = ''; paintHome(); };
    const go = h('button', 'primary', `${up.seen && up.seen.t > 10 && !up.seen.done ? '▶ Carry on' : x.watched ? '▶ Play next' : '▶ Play'}: ${epCode(up)}${up.title ? ` · ${up.title}` : ''}`);
    go.type = 'button';
    go.onclick = () => load(up.file);
    top.append(bg, back, h('h2', null, x.name), h('p', null, `${x.seasons.length > 1 ? `${x.seasons.length} seasons · ` : `Season ${x.seasons[0].n} · `}${x.count} episodes · ${x.watched} watched`), go);
    el.append(top);
    // Seasons
    const sn = x.seasons.find((n) => n.n === homeSeason) || x.seasons.find((n) => n.eps.includes(up)) || x.seasons[0];
    const tabs = h('div', 'vh-tabs');
    for (const n of x.seasons) {
      const b = h('button', n === sn ? 'on' : null, n.n === 0 ? 'Specials' : `Season ${n.n}`);
      b.type = 'button';
      b.onclick = () => { homeSeason = n.n; homeSig = ''; paintHome(); };
      tabs.append(b);
    }
    const all = sn.eps.every((e) => e.seen && e.seen.done);
    const mk = h('button', 'vh-mark', all ? 'Mark season unwatched' : 'Mark season watched');
    mk.type = 'button';
    mk.onclick = async () => { await Promise.all(sn.eps.map((e) => api.vpMark(e.file, !all).catch(() => {}))); refresh(); };
    tabs.append(mk);
    el.append(tabs);
    // Episodes
    const list2 = h('div', 'vh-eps');
    for (const e of sn.eps) {
      const row = h('div', `vh-ep${cur && cur.file === e.file ? ' on' : ''}`);
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const p = pic(() => api.vpStill(e.file, '0.3'));
      if (e.seen && e.seen.d) bar(p, e.seen.done ? 1 : e.seen.t / e.seen.d);
      if (e.seen && e.seen.done) p.append(h('span', 'vh-done', 'Watched'));
      const t = h('div', 'vh-ep-t');
      const left = e.seen && e.seen.d && !e.seen.done && e.seen.t > 10 ? ` · ${clock(e.seen.d - e.seen.t)} left` : '';
      t.append(h('b', null, `${e.ep}${e.ep2 ? `–${e.ep2}` : ''}. ${e.title || `Episode ${e.ep}`}`), h('span', null, `${epCode(e)}${left}`));
      const done = !!(e.seen && e.seen.done);
      const m = h('button', `vp-ep-x${done ? ' on' : ''}`, '✓');
      m.type = 'button';
      m.title = done ? 'Watched: mark it not watched' : 'Mark watched';
      m.setAttribute('aria-label', `${done ? 'Mark not watched' : 'Mark watched'}: ${epCode(e)}`);
      m.setAttribute('aria-pressed', String(done));
      m.onclick = async (ev) => { ev.stopPropagation(); await api.vpMark(e.file, !done).catch(() => {}); refresh(); };
      row.append(p, t, m);
      row.onclick = () => load(e.file);
      row.onkeydown = (ev) => { if (ev.key === 'Enter') load(e.file); };
      strip(row, p, e.file);
      list2.append(row);
    }
    el.append(list2);
  }

  // ---------- The ambient glow: the picture's colours, softly, around it ----------
  const glow = $('vp-glow'), gctx = glow.getContext('2d');
  let glowOn = true;
  try { glowOn = localStorage.getItem('vp.glow') !== '0'; } catch { /* on */ }
  function placeGlow() {
    const r = stage.getBoundingClientRect(), pr = $('vp').getBoundingClientRect();
    if (!r.width) return;
    // (over the picture itself, inside the stage's black bars)
    let w = r.width, hh = r.height;
    const vw = video.videoWidth, vh = video.videoHeight;
    if (vw && vh && !stage.classList.contains('vp-fill-crop')) { const k = Math.min(r.width / vw, r.height / vh); w = vw * k; hh = vh * k; }
    glow.style.left = `${r.left - pr.left + (r.width - w) / 2}px`;
    glow.style.top = `${r.top - pr.top + (r.height - hh) / 2}px`;
    glow.style.width = `${w}px`;
    glow.style.height = `${hh}px`;
  }
  new ResizeObserver(placeGlow).observe(stage);
  video.addEventListener('loadedmetadata', placeGlow);
  setInterval(() => {
    const can = glowOn && !homeOn && cur && cur.info.video && !pipWin && !isFull() && !document.hidden && document.body.classList.contains('mode-video') && video.readyState >= 2;
    stage.classList.toggle('vp-glowing', !!can);
    if (!can) { glow.classList.remove('on'); return; }
    try { gctx.drawImage(video, 0, 0, glow.width, glow.height); glow.classList.add('on'); } catch { glow.classList.remove('on'); }
  }, 160);


  // ---------- Picture: brightness, contrast, saturation, gamma, hue, warmth, sharpness; effects ----------
  // Drawn over the video with WebGL (src/video-fx.js), for every video, kept. At their defaults: the video
  // as it is, nothing extra drawn.
  const PIC = [
    ['brightness', 'Brightness', -0.5, 0.5, 0.01, (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`],
    ['contrast', 'Contrast', 0.5, 1.8, 0.01, (v) => `${Math.round(v * 100)}%`],
    ['saturation', 'Saturation', 0, 2, 0.01, (v) => `${Math.round(v * 100)}%`],
    ['gamma', 'Gamma', 0.5, 2, 0.01, (v) => v.toFixed(2)],
    ['hue', 'Hue', -180, 180, 1, (v) => `${v > 0 ? '+' : ''}${Math.round(v)}°`],
    ['warmth', 'Warmth', -1, 1, 0.01, (v) => (v ? `${v > 0 ? 'warmer' : 'cooler'} ${Math.round(Math.abs(v) * 100)}` : '0')],
    ['sharpness', 'Sharpness', 0, 2, 0.05, (v) => (v ? `+${Math.round(v * 50)}` : '0')],
  ];
  const ADJ0 = window.VideoFx ? window.VideoFx.ADJUST0 : { brightness: 0, contrast: 1, saturation: 1, gamma: 1, hue: 0, warmth: 0, sharpness: 0 };
  let picAdj = { ...ADJ0 }, fx = null, fxFailed = false;
  try { const x = JSON.parse(localStorage.getItem('vp.picture') || 'null'); if (x) for (const k of Object.keys(ADJ0)) if (Number.isFinite(Number(x[k]))) picAdj[k] = Number(x[k]); } catch { /* as it is */ }
  const picPlain = () => Object.keys(ADJ0).every((k) => picAdj[k] === ADJ0[k]);
  // ReShade effects (src/reshade-fx.js): theirs, in their order
  const fxEffects = { get list() { return window.ReshadeFx ? window.ReshadeFx.effects() : []; } };
  const fxCtx = () => ({ apply: applyPicture, reopen: () => { if (setView) openSettings(setView); }, open: (v) => openSettings(v), osd, api, render: () => { if (fx) fx.render(); } });
  function fxError(e, eff) {
    // (a picture from another place can't be read: streamed instead, which can)
    if (e && e.name === 'SecurityError' && cur && cur.mode === 'direct') { if (!cur.tried.includes('direct')) cur.tried.push('direct'); setSrc(abs(), !video.paused); return; }
    osd(eff ? `${eff.name} stopped: ${String(e && e.message || e).split('\n')[0].slice(0, 120)}` : `The picture adjustments stopped: ${String(e && e.message || e).slice(0, 100)}`);
    if (api.vpLog) api.vpLog(`fx: ${eff ? eff.name : 'adjust'}: ${String(e && e.message || e).slice(0, 400)}`);
  }
  function applyPicture() {
    const want = !picPlain() || fxEffects.list.some((e) => e.on);
    if (want && !fx && !fxFailed && window.VideoFx) {
      try { fx = window.VideoFx.create(video, $('vp-fx'), { onError: fxError }); } catch (e) { fx = null; fxError(e); }
      if (!fx) { fxFailed = true; osd('Picture adjustments need WebGL, which isn\'t available here'); }
    }
    if (fx) { fx.setAdjust(picAdj); fx.setEffects(fxEffects.list); }
    stage.classList.toggle('fx-on', !!(fx && want));
    placeFx();
  }
  function savePicture() { try { localStorage.setItem('vp.picture', JSON.stringify(picAdj)); } catch { /* not kept */ } }
  // The canvas over the picture itself (as the video shows it: whole, or filling the screen).
  function placeFx() {
    const c = $('vp-fx'), r = stage.getBoundingClientRect(), vw = video.videoWidth, vh = video.videoHeight;
    if (!r.width || !vw || !vh) return;
    const k = stage.classList.contains('vp-fill-crop') ? Math.max(r.width / vw, r.height / vh) : Math.min(r.width / vw, r.height / vh);
    const w = vw * k, hh = vh * k;
    Object.assign(c.style, { left: `${(r.width - w) / 2}px`, top: `${(r.height - hh) / 2}px`, width: `${w}px`, height: `${hh}px` });
    if (fx) fx.render();
  }
  new ResizeObserver(placeFx).observe(stage);
  video.addEventListener('loadedmetadata', placeFx);
  function pictureUi() {
    const box = h('div', 'vp-sp vp-pic');
    for (const [k, label, min, max, step, fmt] of PIC) {
      const row = h('label', 'vp-pic-row');
      const v = h('em', null, fmt(picAdj[k]));
      const r = h('input');
      Object.assign(r, { type: 'range', min, max, step, value: picAdj[k] });
      r.setAttribute('aria-label', label);
      r.oninput = () => { picAdj[k] = Number(r.value); v.textContent = fmt(picAdj[k]); applyPicture(); };
      r.onchange = savePicture;
      // (double-click: back to as it was)
      r.ondblclick = (e) => { e.stopPropagation(); picAdj[k] = ADJ0[k]; r.value = ADJ0[k]; v.textContent = fmt(ADJ0[k]); applyPicture(); savePicture(); };
      const top = h('span', 'vp-pic-l');
      top.append(h('span', null, label), v);
      row.append(top, r);
      box.append(row);
    }
    return box;
  }
  applyPicture();
  // (effects kept from before: read again from their files)
  if (window.ReshadeFx && api.vpFxLoad) window.ReshadeFx.restore(api).then(applyPicture).catch(() => {});

  // ---------- Timing: the subtitles and the sound moved by hand (kept for each video) ----------
  const secs = (x) => (x ? `${x > 0 ? '+' : '−'}${Math.abs(x).toFixed(2).replace(/0$/, '')} s` : '0 s');
  function timingAll() { try { return JSON.parse(localStorage.getItem('vp.timing') || '{}') || {}; } catch { return {}; } }
  function timingOf(file) { const x = timingAll()[file] || {}; return { subDelay: Number(x.s) || 0, audioDelay: Number(x.a) || 0 }; }
  function timingSave() {
    const all = timingAll();
    if (cur.subDelay || cur.audioDelay) all[cur.file] = { s: cur.subDelay, a: cur.audioDelay, at: Date.now() }; else delete all[cur.file];
    const keys = Object.keys(all).sort((x, y) => (all[y].at || 0) - (all[x].at || 0));
    for (const k of keys.slice(300)) delete all[k];
    try { localStorage.setItem('vp.timing', JSON.stringify(all)); } catch { /* not kept */ }
  }
  const timingText = () => `Timing for this video: subtitles ${secs(cur.subDelay)}, sound ${secs(cur.audioDelay)}`;
  let restreamT = 0;
  function nudge(which, d, say) {
    if (!cur || cur.follow) return;
    const r3 = (x) => Math.round(x * 1000) / 1000;
    const word = (x) => (x > 0 ? ' later' : x < 0 ? ' earlier' : '');
    if (which === 's') {
      if (say && !cur.cues.length) { osd('No subtitles on: C turns them on'); return; }
      cur.subDelay = r3(Math.max(-60, Math.min(60, cur.subDelay + d)));
      subShown = ''; paintSubs(abs());
      if (say) osd(`Subtitles ${secs(cur.subDelay)}${word(cur.subDelay)}`);
    } else {
      if (!cur.info.audio.length || !d) { if (!d) cur.audioDelay = 0; return; }
      cur.audioDelay = r3(Math.max(-10, Math.min(10, cur.audioDelay + d)));
      if (say) osd(`Sound ${secs(cur.audioDelay)}${word(cur.audioDelay)}`);
      // (the sound streamed again from here, moved: after the last of quick presses)
      clearTimeout(restreamT);
      const c = cur;
      restreamT = setTimeout(() => { if (cur !== c) return; if (c.mode === 'direct' || !c.ms) setSrc(abs(), !video.paused); else seekTo(abs(), true); }, 400);
    }
    timingSave();
  }

  // ---------- How subtitles look: size, background, height (kept, for every video) ----------
  const LOOK0 = { size: 1, bg: 0.35, pos: 8 };
  let look = { ...LOOK0 };
  try { const x = JSON.parse(localStorage.getItem('vp.subLook') || 'null'); if (x) look = { size: Number(x.size) || 1, bg: Number.isFinite(Number(x.bg)) ? Number(x.bg) : LOOK0.bg, pos: Number(x.pos) || LOOK0.pos }; } catch { /* as it was */ }
  function applyLook() {
    const el = $('vp-subs');
    el.style.setProperty('--sub-scale', String(look.size));
    el.style.setProperty('--sub-bg', String(look.bg));
    el.style.setProperty('--sub-pos', `${look.pos}%`);
  }
  function setLook(p) {
    const n = { ...look, ...p };
    look = { size: Math.round(Math.max(0.6, Math.min(2.2, n.size)) * 10) / 10, bg: Math.round(Math.max(0, Math.min(1, n.bg)) * 100) / 100, pos: Math.max(2, Math.min(60, Math.round(n.pos))) };
    try { localStorage.setItem('vp.subLook', JSON.stringify(look)); } catch { /* not kept */ }
    applyLook();
    // (nothing on screen to see it by: a line for a moment)
    if (!subShown || subShown === 'sample') {
      $('vp-subs').innerHTML = '<span dir="auto">Subtitles look like this</span>';
      subShown = 'sample';
      clearTimeout(setLook.t);
      setLook.t = setTimeout(() => { if (subShown === 'sample') { $('vp-subs').textContent = ''; subShown = ''; } }, 2500);
    }
  }
  applyLook();

  // ---------- The whole picture, or the screen filled (its edges cut) ----------
  let fillOn = false;
  function toggleFill() {
    if (!cur || !cur.info.video) return;
    fillOn = !fillOn;
    stage.classList.toggle('vp-fill-crop', fillOn);
    placeFx();
    osd(fillOn ? 'Filling the screen (edges cut)' : 'The whole picture');
    repaintSettings();
  }

  // ---------- Next and previous: the videos beside it in its folder (main.js: vp-near) ----------
  let autoNext = true;
  try { autoNext = localStorage.getItem('vp.autonext') !== '0'; } catch { /* on */ }
  const epCode = (e) => `S${String(e.season).padStart(2, '0')}E${String(e.ep).padStart(2, '0')}${e.ep2 ? `-E${String(e.ep2).padStart(2, '0')}` : ''}`;
  const nearName = (n) => (!n ? '' : n.ep ? `${epCode(n.ep)}${n.ep.title ? ` · ${n.ep.title}` : ''}` : n.name.replace(/\.[^.]+$/, ''));
  function paintNear() {
    const n = cur && !cur.follow ? cur.near : null;
    for (const k of ['prev', 'next']) {
      const b = $(`vp-${k}`), x = n && n[k];
      b.classList.toggle('hidden', !x);
      if (x) b.title = `${k === 'next' ? 'Next (N)' : 'Previous (P)'}: ${nearName(x)}`;
    }
  }
  function playNear(k) {
    const x = cur && !cur.follow && cur.near && cur.near[k];
    if (!x) { osd(k === 'next' ? 'Nothing after this one in its folder' : 'Nothing before this one in its folder'); return; }
    load(x.file);
  }
  $('vp-prev').onclick = () => playNear('prev');
  $('vp-next').onclick = () => playNear('next');
  // Up next: offered at the credits (a chapter called that), else the last 20 s; at the end, played after
  // 5 s (unless "Play the next one by itself" is off, or you said Cancel).
  function upAt() {
    const d = dur(), ch = cur.info.chapters.find((c) => /credit|outro|ending|^ed$|end ?card/i.test(c.title || '') && c.start > d * 0.6);
    return ch ? ch.start : d - Math.min(20, d * 0.1);
  }
  function checkUpNext() {
    if (!cur || cur.follow || !cur.near || !cur.near.next || cur.up.dismissed || !dur()) return;
    if (abs() >= upAt()) showUpNext(0); else if (!cur.up.timer) hideUpNext();
  }
  function showUpNext(count) {
    const el = $('vp-upnext');
    if (!el.classList.contains('hidden') && !count) return;
    el.textContent = '';
    const play = h('button', null, '▶ Play now');
    play.type = 'button';
    play.onclick = (e) => { e.stopPropagation(); playNear('next'); };
    const no = h('button', null, 'Cancel');
    no.type = 'button';
    no.onclick = (e) => { e.stopPropagation(); if (cur) cur.up.dismissed = true; hideUpNext(); };
    if (count) { const bar = h('i', 'vp-upnext-bar'); play.append(bar); bar.animate([{ width: '0%' }, { width: '100%' }], { duration: count, fill: 'forwards' }); }
    const row = h('div', 'vp-upnext-row');
    row.append(play, no);
    el.append(h('small', null, count ? `Up next in ${Math.round(count / 1000)} s` : 'Up next'), h('b', null, nearName(cur.near.next)), row);
    el.classList.remove('hidden');
  }
  function hideUpNext() {
    $('vp-upnext').classList.add('hidden');
    if (cur && cur.up) { clearTimeout(cur.up.timer); cur.up.timer = 0; }
  }
  function endedNext() {
    if (!cur || cur.follow || !cur.near || !cur.near.next || cur.up.dismissed || !autoNext) return;
    const c = cur;
    showUpNext(5000);
    clearTimeout(c.up.timer);
    c.up.timer = setTimeout(() => { if (cur === c && !c.up.dismissed) playNear('next'); }, 5000);
  }

  // ---------- Skip intro: while in a chapter called Intro, Opening or Recap ----------
  const INTRO = /\b(intro|opening|recap|previously)\b|^op$/i;
  function introNow() {
    if (!cur || cur.follow || !cur.info.chapters.length) return null;
    const t = abs();
    return cur.info.chapters.find((c) => INTRO.test(c.title || '') && c.end > c.start && t >= c.start && t < c.end - 1) || null;
  }
  function paintSkip() {
    const c = introNow(), b = $('vp-skip');
    b.classList.toggle('hidden', !c);
    if (c) { b.textContent = /recap|previously/i.test(c.title) ? 'Skip recap ⏭' : 'Skip intro ⏭'; b.dataset.to = String(c.end); }
  }
  $('vp-skip').onclick = (e) => { e.stopPropagation(); const to = Number($('vp-skip').dataset.to); $('vp-skip').classList.add('hidden'); if (to) seekTo(to); };

  // ---------- Mini player: the player in a small window of its own, on top of everything ----------
  // The whole player (picture, subtitles, controls) moves into it, and back when it's closed; it keeps
  // playing while you use the rest of Nabbit. Where that isn't there: the picture alone (picture-in-picture).
  async function miniPlayer() {
    if (!cur || cur.follow || !cur.info.video) { osd('The mini player is for videos'); return; }
    if (pipWin) { pipWin.close(); return; }
    if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(() => {}); return; }
    if (isFull()) full(false);
    closeSettings();
    if (window.documentPictureInPicture) {
      try {
        const w = await window.documentPictureInPicture.requestWindow({ width: 512, height: 288 });
        for (const ss of document.styleSheets) {
          try { const st = w.document.createElement('style'); st.textContent = [...ss.cssRules].map((r) => r.cssText).join('\n'); w.document.head.append(st); } catch {
            if (ss.href) { const l = w.document.createElement('link'); l.rel = 'stylesheet'; l.href = ss.href; w.document.head.append(l); }
          }
        }
        for (const a of document.documentElement.attributes) w.document.documentElement.setAttribute(a.name, a.value);
        w.document.body.className = `${document.body.className} vp-in-pip`;
        w.document.title = document.title;
        const home = stage.parentNode, note = h('div', 'vp-pip-note');
        const back = h('button', 'ghost', 'Bring it back here');
        back.type = 'button';
        back.onclick = () => w.close();
        note.append(back);
        home.insertBefore(note, stage);
        pipWin = w;
        w.document.body.append(stage);
        w.document.addEventListener('keydown', onKey);
        w.addEventListener('pagehide', () => {
          home.insertBefore(stage, note);
          note.remove();
          pipWin = null;
          $('vp-pip').classList.remove('on');
          if (!document.body.classList.contains('mode-video') && !video.paused) video.pause();
        }, { once: true });
        $('vp-pip').classList.add('on');
        stage.focus({ preventScroll: true });
        return;
      } catch { /* the picture alone, then */ }
    }
    try { await video.requestPictureInPicture(); } catch { osd('The mini player isn\'t available here'); }
  }
  $('vp-pip').onclick = () => miniPlayer();
  video.addEventListener('enterpictureinpicture', () => $('vp-pip').classList.add('on'));
  video.addEventListener('leavepictureinpicture', () => { $('vp-pip').classList.remove('on'); if (!document.body.classList.contains('mode-video') && !video.paused) video.pause(); });
  const mini = () => !!(pipWin || document.pictureInPictureElement);

  // ---------- Drop a video on the player ----------
  const vp = $('vp');
  vp.addEventListener('dragover', (e) => { if ([...(e.dataTransfer.items || [])].some((i) => i.kind === 'file')) { e.preventDefault(); vp.classList.add('drop'); } });
  vp.addEventListener('dragleave', (e) => { if (!vp.contains(e.relatedTarget)) vp.classList.remove('drop'); });
  vp.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation(); // (the app's other drop handlers: not this one)
    vp.classList.remove('drop');
    const p = [...(e.dataTransfer.files || [])].map((f) => api.pathForFile(f)).find(Boolean);
    if (p) load(p);
  });
  const pick = async () => { const p = await api.vpPick(); if (p) load(p); };
  $('vp-pick').onclick = pick;
  $('vp-pick2').onclick = pick;

  // ---------- The sidebar: what you were watching; your shows; your other videos; where it looks ----------
  // Shows (show → season → episode) from your video folders (main.js: vp-shows); one opened takes the
  // sidebar (‹ Shows back).
  let list = null, shows = null, showOpen = null;
  async function refresh(force) {
    const [l, sh, y] = await Promise.all([api.vpList().catch(() => ({ going: [], files: [] })), (api.vpShows ? api.vpShows(force === true) : Promise.resolve(null)).catch(() => null),
      (api.ytHome ? api.ytHome() : Promise.resolve(null)).catch(() => null)]);
    list = l; shows = sh; yt = y;
    loadRecs();
    loadVapiHome(force);
    paintList();
  }
  const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
  function item(f, title, extra) {
    const b = h('button', `vp-item${cur && cur.file === f.file ? ' on' : ''}`);
    b.type = 'button';
    b.title = f.file;
    b.append(h('span', 'vp-item-n', title), h('small', null, extra));
    const seen = f.seen || (f.t != null ? { t: f.t, d: f.d } : null);
    if (seen && seen.d) { const bar = h('i', 'vp-item-bar'); bar.style.width = `${seen.done ? 100 : Math.min(100, (seen.t / seen.d) * 100)}%`; b.append(bar); }
    if (f.seen && f.seen.done) b.classList.add('done');
    b.onclick = () => load(f.file);
    return b;
  }
  const SIDE = ['vp-shows-label', 'vp-shows', 'vp-files-label', 'vp-files', 'vp-folders'];
  function paintList() {
    if (!list) return;
    const q = $('vp-q').value.trim().toLowerCase();
    const open = showOpen && shows && shows.shows.find((x) => x.key === showOpen);
    for (const id of SIDE) $(id).classList.toggle('hidden', !!open);
    $('vp-show').classList.toggle('hidden', !open);
    paintGoing();
    paintHome();
    if (open) { paintShow(open, q); return; }
    const match = (n) => !q || String(n).toLowerCase().includes(q);
    // Shows
    const se = $('vp-shows');
    se.textContent = '';
    const sh = shows ? shows.shows.filter((x) => match(x.name)) : [];
    if (!shows) se.append(h('p', 'vp-none', 'Looking through your video folders…'));
    else if (!sh.length) se.append(h('p', 'vp-none', q ? 'No show matches.' : 'No shows found yet. Add the folder your shows are in (below): episodes are found by their names, like "S02E07".'));
    for (const x of sh) {
      const b = h('button', 'vp-item');
      b.type = 'button';
      b.append(h('span', 'vp-item-n', x.name), h('small', null, `${x.seasons.length > 1 ? `${x.seasons.length} seasons · ` : ''}${x.count} episodes${x.watched ? ` · ${x.watched} watched` : ''}`));
      if (x.watched) { const bar = h('i', 'vp-item-bar'); bar.style.width = `${(x.watched / x.count) * 100}%`; b.append(bar); }
      if (x.watched === x.count) b.classList.add('done');
      b.onclick = () => { showOpen = x.key; paintList(); $('vp-side').scrollTop = 0; openShowPage(x.key); };
      se.append(b);
    }
    // Other videos (not episodes), newest first
    const files = $('vp-files');
    files.textContent = '';
    const fs = shows ? shows.rest.filter((f) => match(f.name)) : [];
    $('vp-files-label').classList.toggle('hidden', !fs.length && !!shows && !q);
    if (shows && !fs.length && q) files.append(h('p', 'vp-none', 'Nothing matches.'));
    for (const f of fs.slice(0, 300)) files.append(item(f, f.name.replace(/\.[^.]+$/, ''), `${size(f.size)} · ${new Date(f.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}${f.seen && f.seen.done ? ' · watched' : ''}`));
    // Where it looks
    const fo = $('vp-folders');
    fo.textContent = '';
    fo.append(h('span', null, 'Looking in'));
    for (const d of (shows && shows.folders) || []) {
      const r = h('div', 'vp-folder');
      const x = h('button', null, '✕');
      x.type = 'button';
      x.title = 'Stop looking here (nothing is deleted)';
      x.setAttribute('aria-label', `Stop looking in ${d}`);
      x.onclick = async () => { await api.vpFolderRemove(d).catch(() => {}); refresh(true); };
      const n = h('span', null, d);
      n.title = d;
      r.append(n, x);
      fo.append(r);
    }
    const add = h('button', 'vp-folders-add', '+ Add a folder');
    add.type = 'button';
    add.onclick = async () => { const f = await api.vpFolderAdd().catch(() => null); if (f) { shows = null; paintList(); refresh(true); } };
    fo.append(add);
  }
  // Continue watching, under the player (each with an ✕: off the list, where you were forgotten; not
  // the one that's open).
  function paintGoing() {
    const going = $('vp-going');
    going.textContent = '';
    const g = list.going.filter((f) => !(cur && cur.file === f.file));
    $('vp-going-row').classList.toggle('hidden', !g.length);
    for (const f of g) {
      const wrap = h('div', 'vp-item-wrap');
      const x = h('button', 'vp-item-x', '✕');
      x.type = 'button';
      x.title = 'Remove from Continue watching';
      x.setAttribute('aria-label', `Remove ${f.name} from Continue watching`);
      x.onclick = async (e) => {
        e.stopPropagation();
        await api.vpForget(f.file).catch(() => {});
        list.going = list.going.filter((y) => y.file !== f.file);
        refresh();
      };
      wrap.append(item(f, f.name.replace(/\.[^.]+$/, ''), `${clock(Math.max(0, f.d - f.t))} left`), x);
      going.append(wrap);
    }
  }
  // One show: carry on, then its seasons and episodes (each marked watched with ✓, or not).
  function paintShow(x, q) {
    const el = $('vp-show');
    el.textContent = '';
    const back = h('button', 'vp-show-back', '‹ Shows');
    back.type = 'button';
    back.onclick = () => { showOpen = null; if (homeShow) { homeShow = null; homeSig = ''; } paintList(); };
    const eps = x.seasons.flatMap((s) => s.eps);
    el.append(back, h('div', 'vp-show-name', x.name), h('div', 'vp-show-sub', `${x.seasons.length > 1 ? `Seasons ${x.seasons[0].n}–${x.seasons[x.seasons.length - 1].n} · ` : `Season ${x.seasons[0].n} · `}${x.count} episodes · ${x.watched} watched`));
    const up = eps.find((e) => e.file === x.upNext) || eps[0];
    const go = h('button', 'primary vp-show-play', `${up.seen && up.seen.t > 10 && !up.seen.done ? 'Carry on' : x.watched ? 'Play next' : 'Play'}: ${epCode(up)}${up.title ? ` · ${up.title}` : ''}`);
    go.type = 'button';
    go.onclick = () => load(up.file);
    el.append(go);
    const mark = async (list, done) => {
      await Promise.all(list.map((e) => api.vpMark(e.file, done).catch(() => {})));
      refresh();
    };
    for (const sn of x.seasons) {
      const vis = sn.eps.filter((e) => !q || `${e.title} ${e.name}`.toLowerCase().includes(q));
      if (!vis.length) continue;
      const head = h('div', 'vp-season', sn.n === 0 ? 'Specials' : `Season ${sn.n}`);
      const all = sn.eps.every((e) => e.seen && e.seen.done);
      const m = h('button', null, all ? 'Mark unwatched' : 'Mark all watched');
      m.type = 'button';
      m.onclick = () => mark(sn.eps, !all);
      head.append(m);
      el.append(head);
      for (const e of vis) {
        const row = h('div', 'vp-ep');
        const left = e.seen && e.seen.d && !e.seen.done && e.seen.t > 10 ? ` · ${clock(e.seen.d - e.seen.t)} left` : e.seen && e.seen.done ? ' · watched' : '';
        const b = item(e, `${e.ep}${e.ep2 ? `–${e.ep2}` : ''}. ${e.title || `Episode ${e.ep}`}`, `${epCode(e)}${left}`);
        const done = !!(e.seen && e.seen.done);
        const t = h('button', `vp-ep-x${done ? ' on' : ''}`, '✓');
        t.type = 'button';
        t.title = done ? 'Watched: mark it not watched' : 'Mark watched';
        t.setAttribute('aria-label', `${done ? 'Mark not watched' : 'Mark watched'}: ${epCode(e)}`);
        t.setAttribute('aria-pressed', String(done));
        t.onclick = () => mark([e], !done);
        row.append(b, t);
        el.append(row);
      }
    }
  }
  $('vp-q').addEventListener('input', paintList);
  $('vp-refresh').onclick = () => refresh(true);
  // Into the Video section: the list fresh; out of it: the video paused.
  document.addEventListener('nabbit-mode', (e) => {
    if (e.detail === 'video') { refresh(); if (cur && cur.follow) { document.title = `${cur.follow.title} · Nabbit`; followTick(true); } }
    else { if (cur && !video.paused && !mini()) video.pause(); if (isFull()) full(false); closeSettings(); }
  });
  if (document.body.classList.contains('mode-video')) refresh();

  // ---------- A song's music video, following the song (the music player keeps its sound) ----------
  // The picture follows where the song is (YouTube's video lined up part by part with your file, as under
  // the cover): play / pause, seek and volume here work the song. Next song: its video if it has one.
  let followT = 0;
  function follow(link, opts = {}) {
    if (!link) { osd('No music video for this song'); return; }
    seq++;
    saveProgress();
    if (cur && cur.id) api.vpStop(cur.id);
    // (the old stream's address let go only after the new source is set: let go before, it can fail
    // the new load)
    const oldUrl = video.src && video.src.startsWith('blob:') ? video.src : null;
    teardown(true);
    stopFollow();
    closeSettings();
    stage.classList.add('has');
    $('vp-empty').classList.add('hidden');
    goHome(false);
    busy(null);
    document.body.classList.add('vp-mv');
    document.body.classList.remove('vp-playing');
    cur = { id: null, file: link.file, follow: link, info: { title: link.title, duration: link.duration, video: { width: 0, height: 0, fps: 30 }, audio: [], subs: [], chapters: [], external: [] }, mode: 'follow', a: 0, sub: null, cues: [], thumbs: null, ab: [null, null], tried: [], ms: null };
    $('vp-subs').textContent = ''; subShown = '';
    video.muted = true;
    video.src = link.url;
    if (oldUrl) setTimeout(() => URL.revokeObjectURL(oldUrl), 1000);
    video.preservesPitch = true;
    vol = link.volume; muted = vol === 0; paintVol();
    $('vp-meta').textContent = '';
    $('vp-meta').append(h('b', null, link.title), h('span', null, `Music video · ${link.from} · the sound: the music player (your file)`));
    paintMarks(); paintAB(); paintList(); paintPlay();
    video.addEventListener('loadedmetadata', () => followTick(true), { once: true });
    followT = setInterval(() => followTick(false), 120);
    // In the background (the music player has it showing): ready here, paused till you come over.
    if (opts.background) return;
    document.title = `${link.title} · Nabbit`;
    if (window.NabbitMode && window.NabbitMode.get() !== 'video') window.NabbitMode.set('video');
    if (opts.full && !isFull()) full(true);
    stage.focus({ preventScroll: true });
  }
  // The music player's music video, taken in the background: unless a video of your own is open here,
  // or it's this one already.
  function adopt(link) {
    if (!link) return;
    if (cur && !cur.follow) return;
    if (cur && cur.follow && cur.follow.key === link.key && followT) return;
    follow(link, { background: true });
  }
  function stopFollow() { clearInterval(followT); followT = 0; }
  function followTick(force) {
    const c = cur;
    if (!c || !c.follow) { stopFollow(); return; }
    const L = c.follow;
    // The song changed: its music video, if it has one; else this ends.
    if (!L.alive()) {
      const n = window.Player && window.Player.musicVideoLink ? window.Player.musicVideoLink() : null;
      if (n && n.key !== L.key) { follow(n, {}); return; }
      if (!n) { stopFollow(); video.pause(); if (document.body.classList.contains('mode-video')) osd('This song has no music video'); return; }
      return;
    }
    if (!document.body.classList.contains('mode-video')) { if (!video.paused) video.pause(); return; }
    const m = L.videoTime(L.heard()), hold = typeof m === 'object', want = Math.max(0, hold ? m.hold : m);
    if (video.readyState >= 1 && (force || Math.abs(video.currentTime - want) > (hold ? 0.5 : 0.12))) { try { video.currentTime = want; } catch { /* not ready */ } }
    if (video.playbackRate !== L.rate) video.playbackRate = L.rate;
    if ((L.paused || hold) && !video.paused) video.pause();
    if (!L.paused && !hold && video.paused) video.play().catch(() => {});
    paintTime(); paintPlay();
  }

  // A video opened anywhere in Nabbit (Recent downloads, the conversion window's Open: main.js) plays here.
  if (api.onVideoOpen) api.onVideoOpen((p) => { if (window.NabbitMode) window.NabbitMode.set('video'); load(p); });
  window.VideoPlayer = { follow, adopt, open: (file) => { if (window.NabbitMode) window.NabbitMode.set('video'); load(file); }, get current() { return cur ? { file: cur.file, t: abs(), d: dur(), mode: cur.mode } : null; } };
})();
