// FishyStream-style backend API router, recommendation/home engine, viewer state store, and
// streaming-plugin connection endpoints for the Video section (src/video-player.js).
// NOTE: No direct media streaming / scraper plugins are bundled here. External or user-installed
// plugins connect via /api/plugins/register (or IPC) and are queried via /api/sources, /api/scrape,
// and /api/subtitles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const videoProviders = require('./video-providers.js');
const videoDb = require('./video-db.js');

const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMG = 'https://image.tmdb.org/t/p';
const ANILIST_URL = 'https://graphql.anilist.co';
const IMDB_GQL_URL = 'https://api.graphql.imdb.com/';

const TMDB_GENRE_IDS = {
  action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80,
  documentary: 99, drama: 18, family: 10751, fantasy: 14, history: 36,
  horror: 27, music: 10402, mystery: 9648, romance: 10749, 'sci-fi': 878,
  thriller: 53, war: 10752, western: 37,
};
const TMDB_GENRE_NAMES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
  27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi',
  53: 'Thriller', 10752: 'War', 37: 'Western', 10759: 'Action & Adventure',
  10762: 'Kids', 10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy',
  10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics',
};

const VALID_CAPABILITIES = new Set(['sources', 'resolve', 'subtitles']);
const VALID_MEDIA_TYPES = new Set(['movie', 'tv', 'anime']);
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

// ---------- Pure Helpers (tested in test/video-api.test.js) ----------

function shuffleWithSeed(items, seed = 0) {
  const list = [...items];
  let state = (seed >>> 0) || 0x9e3779b9;
  const nextRandom = () => {
    state = (state + 0x6d2b79f5) | 0;
    let v = Math.imul(state ^ (state >>> 15), 1 | state);
    v ^= v + Math.imul(v ^ (v >>> 7), 61 | v);
    return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
  };
  return list
    .map((item) => ({ item, order: nextRandom() }))
    .sort((a, b) => a.order - b.order)
    .map((x) => x.item);
}

function selectFreshRecommendations(candidates, limit, recentKeys, getKey, seed = 0) {
  const unique = new Map();
  for (const c of candidates || []) unique.set(getKey(c), c);
  const entries = [...unique.entries()];
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0 || entries.length === 0) return { items: [], recentKeys: [] };

  const available = new Set(unique.keys());
  const seen = new Set((recentKeys || []).filter((k) => available.has(k)));
  const fresh = entries.filter(([k]) => !seen.has(k));
  const startsNewCycle = fresh.length < safeLimit;
  const pool = startsNewCycle ? [...fresh, ...entries.filter(([k]) => seen.has(k))] : fresh;
  const selected = shuffleWithSeed(pool, seed).slice(0, safeLimit);
  const selectedKeys = selected.map(([k]) => k);
  return {
    items: selected.map(([, item]) => item),
    recentKeys: startsNewCycle
      ? selectedKeys
      : [...new Set([...selectedKeys, ...(recentKeys || [])])].slice(0, 512),
  };
}

function scoreRecommendationCandidates(candidates, { genreWeights = {}, typeWeights = {}, excludeIds = new Set() } = {}) {
  const byId = new Map();
  for (const item of candidates || []) {
    if (!item || !item._id || excludeIds.has(item._id)) continue;
    let score = (Number(item.voteAverage) || 0) / 100;
    for (const g of item.genre || []) {
      const w = genreWeights[String(g).toLowerCase()] || 0;
      score += w * 10;
    }
    score += typeWeights[item.type] || 0;
    const prev = byId.get(item._id);
    if (!prev || score > prev._score) byId.set(item._id, { ...item, _score: score });
  }
  return [...byId.values()].sort((a, b) => b._score - a._score);
}

function isRecentRelease(dateStr) {
  if (!dateStr) return false;
  const ms = Date.parse(dateStr);
  if (!Number.isFinite(ms)) return false;
  return Date.now() - ms < 45 * 864e5;
}

function normalizeTmdbCard(raw, type = 'movie') {
  if (!raw || !raw.id) return null;
  const mediaType = raw.media_type === 'tv' || type === 'tv' ? 'tv' : 'movie';
  const releaseDate = raw.release_date || raw.first_air_date || '';
  const year = releaseDate ? Number(releaseDate.slice(0, 4)) || undefined : undefined;
  const genre = Array.isArray(raw.genre_ids)
    ? raw.genre_ids.map((id) => TMDB_GENRE_NAMES[id]).filter(Boolean)
    : Array.isArray(raw.genres)
      ? raw.genres.map((g) => g && g.name).filter(Boolean)
      : [];
  return {
    _id: `tmdb:${mediaType}:${raw.id}`,
    title: String(raw.title || raw.name || 'Untitled'),
    type: mediaType,
    genre,
    year,
    voteAverage: typeof raw.vote_average === 'number' ? Math.round(raw.vote_average * 10) / 10 : undefined,
    releaseDate: releaseDate || undefined,
    popularity: typeof raw.popularity === 'number' ? raw.popularity : undefined,
    posterUrl: raw.poster_path ? `${TMDB_IMG}/w500${raw.poster_path}` : '',
    backdropUrl: raw.backdrop_path ? `${TMDB_IMG}/w1280${raw.backdrop_path}` : '',
    description: raw.overview || '',
    tmdbId: String(raw.id),
    new: isRecentRelease(releaseDate),
  };
}

function normalizeAniListCard(media) {
  if (!media || !media.id) return null;
  const isMovie = media.format === 'MOVIE';
  const type = isMovie ? 'movie' : 'tv';
  const titleObj = media.title || {};
  const title = titleObj.english || titleObj.romaji || titleObj.native || 'Untitled';
  const y = media.seasonYear || (media.startDate && media.startDate.year) || undefined;
  const month = media.startDate && media.startDate.month ? String(media.startDate.month).padStart(2, '0') : '01';
  const day = media.startDate && media.startDate.day ? String(media.startDate.day).padStart(2, '0') : '01';
  const releaseDate = y ? `${y}-${month}-${day}` : undefined;
  return {
    _id: `anilist:${type}:${media.id}`,
    title: String(title),
    type,
    genre: Array.isArray(media.genres) ? media.genres.slice(0, 5) : [],
    year: y,
    voteAverage: typeof media.averageScore === 'number' ? Math.round((media.averageScore / 10) * 10) / 10 : undefined,
    releaseDate,
    popularity: typeof media.popularity === 'number' ? media.popularity : undefined,
    posterUrl: (media.coverImage && (media.coverImage.extraLarge || media.coverImage.large)) || '',
    backdropUrl: media.bannerImage || (media.coverImage && media.coverImage.extraLarge) || '',
    description: String(media.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    anilistId: String(media.id),
    malId: media.idMal ? String(media.idMal) : undefined,
    totalEpisodes: typeof media.episodes === 'number' ? media.episodes : undefined,
    status: media.status || undefined,
    isAnime: true,
    new: media.status === 'RELEASING' || isRecentRelease(releaseDate),
  };
}

function validatePluginManifest(input) {
  if (!input || typeof input !== 'object') throw new Error('Plugin manifest must be a JSON object.');
  const id = String(input.id || '').trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(id)) throw new Error('Plugin id must be 2–64 chars (a-z, 0-9, ., _, -).');
  const name = String(input.name || id).trim().slice(0, 80);
  const version = String(input.version || '1.0.0').trim().slice(0, 32);
  const endpoint = String(input.endpoint || '').trim();
  let parsed;
  try { parsed = new URL(endpoint); } catch { throw new Error('Plugin endpoint must be a valid http(s) URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Plugin endpoint must use http or https.');
  const capabilities = (Array.isArray(input.capabilities) ? input.capabilities : ['sources', 'resolve'])
    .map((c) => String(c).trim().toLowerCase())
    .filter((c) => VALID_CAPABILITIES.has(c));
  if (!capabilities.length) throw new Error('Plugin must declare at least one capability: sources, resolve, subtitles.');
  const mediaTypes = (Array.isArray(input.mediaTypes) ? input.mediaTypes : ['movie', 'tv', 'anime'])
    .map((m) => String(m).trim().toLowerCase())
    .filter((m) => VALID_MEDIA_TYPES.has(m));
  return {
    id,
    name,
    version,
    category: String(input.category || 'external').trim().slice(0, 32),
    capabilities: [...new Set(capabilities)],
    mediaTypes: mediaTypes.length ? [...new Set(mediaTypes)] : ['movie', 'tv', 'anime'],
    endpoint: endpoint.replace(/\/+$/, ''),
    authToken: typeof input.authToken === 'string' ? input.authToken.slice(0, 256) : '',
    registeredAt: Date.now(),
    lastSeenAt: Date.now(),
  };
}

function computeProviderScore(rating, isPreferred = false) {
  const ok = Number(rating && rating.ok) || 0;
  const fail = Number(rating && rating.fail) || 0;
  const reliability = (ok + 1) / (ok + fail + 2);
  const avgMs = Number(rating && rating.avgMs) || 1500;
  const speedBonus = Math.max(0, 1 - avgMs / 5000) * 0.15;
  return Math.round((reliability + speedBonus + (isPreferred ? 1 : 0)) * 1000) / 1000;
}

function matchRoute(pathname, pattern) {
  const a = String(pathname || '').split('/').filter(Boolean);
  const b = String(pattern || '').split('/').filter(Boolean);
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < b.length; i++) {
    if (b[i].startsWith(':')) params[b[i].slice(1)] = decodeURIComponent(a[i]);
    else if (b[i] !== a[i]) return null;
  }
  return params;
}

// ---------- Backend Setup ----------

function setup(ctx = {}) {
  const { app, ipcMain, net, getServerInfo, vpKey = '' } = ctx;
  const doFetch = (url, opts) => (net && net.fetch ? net.fetch(url, opts) : globalThis.fetch(url, opts));
  const stateFile = () => (app ? path.join(app.getPath('userData'), 'video-catalog-state.json') : null);

  let state = null;
  let saveTimer = null;

  function loadState() {
    if (state) return state;
    const builtinPlugins = Object.fromEntries(videoProviders.asPluginManifests().map((m) => [m.id, m]));
    const blank = {
      config: { tmdbApiKey: '', preferAnime: false },
      bookmarks: {}, // contentId -> BookmarkGridItem
      history: {},   // contentId -> WatchProgressEntryMeta + card fields
      dismissed: [], // string[] of contentIds
      recentRecKeys: [],
      plugins: { ...builtinPlugins },   // pluginId -> PluginManifest
      disabledPlugins: [], // string[] of builtin plugin ids disabled by user
      providerPrefs: { preferred: [], blocked: [], autoPlay: true },
      providerRatings: {}, // pluginId -> { ok, fail, avgMs, lastAt }
    };
    const f = stateFile();
    if (f) {
      try {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        const disabled = Array.isArray(parsed.disabledPlugins) ? parsed.disabledPlugins : [];
        const mergedPlugins = { ...builtinPlugins, ...(parsed.plugins && typeof parsed.plugins === 'object' ? parsed.plugins : {}) };
        for (const id of disabled) delete mergedPlugins[id];
        const pp = parsed.providerPrefs && typeof parsed.providerPrefs === 'object' ? parsed.providerPrefs : {};
        state = {
          config: { ...blank.config, ...(parsed.config || {}) },
          bookmarks: parsed.bookmarks && typeof parsed.bookmarks === 'object' ? parsed.bookmarks : {},
          history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
          dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed.slice(-500) : [],
          recentRecKeys: Array.isArray(parsed.recentRecKeys) ? parsed.recentRecKeys.slice(0, 512) : [],
          plugins: mergedPlugins,
          disabledPlugins: disabled,
          providerPrefs: {
            preferred: Array.isArray(pp.preferred) ? pp.preferred.slice(0, 50) : [],
            blocked: Array.isArray(pp.blocked) ? pp.blocked.slice(0, 100) : [],
            autoPlay: pp.autoPlay !== false,
          },
          providerRatings: parsed.providerRatings && typeof parsed.providerRatings === 'object' ? parsed.providerRatings : {},
        };
        return state;
      } catch { /* fresh */ }
    }
    state = blank;
    return state;
  }

  function saveState() {
    const f = stateFile();
    if (!f) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { fs.writeFileSync(f, JSON.stringify(loadState(), null, 2)); } catch { /* ignore */ }
    }, 300);
  }

  // In-memory TTL cache
  const cache = new Map();
  function cached(key, ttlMs, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.val);
    return Promise.resolve().then(fn).then((val) => {
      cache.set(key, { at: Date.now(), val });
      if (cache.size > 400) {
        const first = cache.keys().next().value;
        cache.delete(first);
      }
      return val;
    });
  }

  const tmdbKey = () => String(loadState().config.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  const dbTerminal = videoDb.createDbTerminal({ doFetch, cached, getTmdbKey: tmdbKey });

  async function tmdbFetch(apiPath, params = {}) {
    const key = tmdbKey();
    if (!key) throw new Error('TMDB API key not configured.');
    const u = new URL(`${TMDB_BASE}${apiPath}`);
    const isBearer = key.length > 40 && key.includes('.');
    if (!isBearer) u.searchParams.set('api_key', key);
    for (const [k, v] of Object.entries(params)) {
      if (v != null && v !== '') u.searchParams.set(k, String(v));
    }
    const headers = isBearer ? { Authorization: `Bearer ${key}`, Accept: 'application/json' } : { Accept: 'application/json' };
    const r = await doFetch(u.toString(), { headers });
    if (!r.ok) throw new Error(`TMDB HTTP ${r.status}`);
    return r.json();
  }

  async function imdbGraphql(query, variables = {}) {
    const r = await doFetch(IMDB_GQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!r.ok) throw new Error(`IMDb GraphQL HTTP ${r.status}`);
    return r.json();
  }

  const ANILIST_SORT_MAP = {
    trending: 'TRENDING_DESC',
    popular: 'POPULARITY_DESC',
    rating: 'SCORE_DESC',
    new: 'START_DATE_DESC',
    year: 'START_DATE_DESC',
  };

  async function anilistDiscover({ sort = 'trending', genre = '', q = '', page = 1, limit = 20, type = '' } = {}) {
    const cacheKey = `anilist:${sort}:${genre}:${q}:${page}:${limit}:${type}`;
    return cached(cacheKey, 10 * 60 * 1000, async () => {
      const gql = `
        query ($page: Int, $perPage: Int, $sort: [MediaSort], $search: String, $genre: String, $formatIn: [MediaFormat]) {
          Page(page: $page, perPage: $perPage) {
            pageInfo { currentPage hasNextPage total lastPage }
            media(type: ANIME, sort: $sort, search: $search, genre: $genre, format_in: $formatIn, isAdult: false) {
              id idMal format status episodes seasonYear popularity averageScore description bannerImage
              genres
              title { romaji english native }
              startDate { year month day }
              coverImage { large extraLarge }
            }
          }
        }`;
      const variables = {
        page: Math.max(1, Number(page) || 1),
        perPage: Math.min(50, Math.max(1, Number(limit) || 20)),
        sort: [q ? 'SEARCH_MATCH' : (ANILIST_SORT_MAP[sort] || 'TRENDING_DESC')],
      };
      if (q) variables.search = q;
      if (genre) variables.genre = genre;
      if (type === 'movie') variables.formatIn = ['MOVIE'];
      else if (type === 'tv') variables.formatIn = ['TV', 'TV_SHORT', 'ONA', 'OVA'];

      const r = await doFetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: gql, variables }),
      });
      if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
      const json = await r.json();
      const pageData = (json && json.data && json.data.Page) || {};
      const items = (pageData.media || []).map(normalizeAniListCard).filter(Boolean);
      const pi = pageData.pageInfo || {};
      return {
        items,
        page: pi.currentPage || variables.page,
        totalPages: pi.lastPage || 1,
        totalResults: pi.total || items.length,
        hasMore: !!pi.hasNextPage,
      };
    });
  }

  async function anilistDetail(id) {
    return cached(`anilist:detail:${id}`, 15 * 60 * 1000, async () => {
      const gql = `
        query ($id: Int) {
          Media(id: $id, type: ANIME) {
            id idMal format status episodes duration seasonYear popularity averageScore description bannerImage
            genres
            title { romaji english native }
            startDate { year month day }
            coverImage { large extraLarge }
            streamingEpisodes { title thumbnail }
            recommendations(perPage: 12, sort: RATING_DESC) {
              nodes {
                mediaRecommendation {
                  id idMal format status episodes seasonYear popularity averageScore description bannerImage
                  genres title { romaji english native } startDate { year month day } coverImage { large extraLarge }
                }
              }
            }
          }
        }`;
      const r = await doFetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: gql, variables: { id: Number(id) } }),
      });
      if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
      const json = await r.json();
      const m = json && json.data && json.data.Media;
      if (!m) throw new Error('Anime not found.');
      const card = normalizeAniListCard(m);
      const related = ((m.recommendations && m.recommendations.nodes) || [])
        .map((n) => normalizeAniListCard(n && n.mediaRecommendation))
        .filter(Boolean);
      const eps = Number(m.episodes) || 0;
      const fallbackImg = m.bannerImage || card.backdropUrl || card.posterUrl || '';
      const streamMap = new Map();
      for (const se of m.streamingEpisodes || []) {
        const em = /(?:episode|ep\.?)\s*(\d+)/i.exec(String((se && se.title) || ''));
        const num = em ? Number(em[1]) : 0;
        if (num > 0 && !streamMap.has(num)) {
          streamMap.set(num, {
            title: String(se.title || '').replace(/^Episode\s*\d+\s*[-–:]\s*/i, '').trim(),
            thumbnail: se.thumbnail || '',
          });
        }
      }
      // Enrich missing episode stills/titles from Jikan (MAL) when available
      if (m.idMal && eps > 0 && streamMap.size < Math.min(eps, 24)) {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2500);
          const jr = await doFetch(`https://api.jikan.moe/v4/anime/${m.idMal}/videos/episodes`, { signal: ctrl.signal }).finally(() => clearTimeout(t));
          if (jr.ok) {
            const jjson = await jr.json().catch(() => null);
            for (const je of (jjson && jjson.data) || []) {
              const num = Number(je && je.mal_id) || 0;
              if (num > 0) {
                const prev = streamMap.get(num) || {};
                streamMap.set(num, {
                  title: prev.title || String(je.title || '').trim(),
                  thumbnail: prev.thumbnail || (je.images && je.images.jpg && je.images.jpg.image_url) || '',
                });
              }
            }
          }
        } catch { /* optional enrichment */ }
      }
      const episodesList = eps > 0 ? Array.from({ length: Math.min(eps, 200) }, (_, i) => {
        const n = i + 1;
        const info = streamMap.get(n);
        return {
          episodeNumber: n,
          name: (info && info.title) || `Episode ${n}`,
          stillUrl: (info && info.thumbnail) || fallbackImg,
          seasonNumber: 1,
        };
      }) : [];
      return {
        ...card,
        duration: m.duration ? `${m.duration}m` : undefined,
        seasons: eps > 0 ? 1 : undefined,
        totalEpisodes: eps || undefined,
        trending: true,
        rating: card.voteAverage ? String(card.voteAverage) : '',
        related,
        episodesList,
      };
    });
  }

  // ---------- Viewer State (FishyStream Convex equivalents) ----------

  function getContinueWatching(limit = 20) {
    const hist = Object.values(loadState().history);
    return hist
      .filter((x) => !x.completed && x.progress > 0 && x.progress < 0.95)
      .sort((a, b) => (b.watchedAt || 0) - (a.watchedAt || 0))
      .slice(0, limit);
  }

  function getHistory(limit = 50) {
    return Object.values(loadState().history)
      .sort((a, b) => (b.watchedAt || 0) - (a.watchedAt || 0))
      .slice(0, limit);
  }

  function saveProgress(entry) {
    if (!entry || !entry.contentId) throw new Error('contentId is required.');
    const s = loadState();
    const duration = Math.max(0, Number(entry.durationSeconds ?? entry.duration) || 0);
    const position = Math.max(0, Number(entry.positionSeconds ?? entry.position) || 0);
    const progress = duration > 0 ? Math.min(1, position / duration) : Math.min(1, Math.max(0, Number(entry.progress) || 0));
    const completed = entry.completed === true || progress >= 0.92;
    const prev = s.history[entry.contentId] || {};
    s.history[entry.contentId] = {
      ...prev,
      _id: entry.contentId,
      contentId: entry.contentId,
      title: entry.title || prev.title || 'Untitled',
      type: entry.type || prev.type || 'movie',
      posterUrl: entry.posterUrl || prev.posterUrl || '',
      genre: Array.isArray(entry.genre) ? entry.genre : (prev.genre || []),
      tmdbId: entry.tmdbId || prev.tmdbId,
      imdbId: entry.imdbId || prev.imdbId,
      anilistId: entry.anilistId || prev.anilistId,
      progress,
      positionSeconds: position,
      durationSeconds: duration,
      completed,
      seasonNumber: entry.seasonNumber ?? prev.seasonNumber,
      episodeNumber: entry.episodeNumber ?? prev.episodeNumber,
      watchedAt: Date.now(),
    };
    saveState();
    return s.history[entry.contentId];
  }

  function removeHistory(contentId) {
    const s = loadState();
    const had = contentId in s.history;
    delete s.history[contentId];
    if (had) saveState();
    return { removed: had };
  }

  function listBookmarks(folder) {
    const items = Object.values(loadState().bookmarks);
    const filtered = folder ? items.filter((b) => (b.bookmarkFolder || 'Default') === folder) : items;
    return filtered.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }

  function toggleBookmark(item) {
    if (!item || !item._id) throw new Error('Item _id is required.');
    const s = loadState();
    if (s.bookmarks[item._id]) {
      delete s.bookmarks[item._id];
      saveState();
      return { bookmarked: false, _id: item._id };
    }
    s.bookmarks[item._id] = {
      _id: item._id,
      title: item.title || 'Untitled',
      type: item.type || 'movie',
      posterUrl: item.posterUrl || '',
      backdropUrl: item.backdropUrl || '',
      tmdbId: item.tmdbId,
      imdbId: item.imdbId,
      anilistId: item.anilistId,
      genre: Array.isArray(item.genre) ? item.genre : [],
      year: item.year,
      voteAverage: item.voteAverage,
      isAnime: !!item.isAnime,
      bookmarkFolder: item.bookmarkFolder || 'Default',
      savedAt: Date.now(),
    };
    saveState();
    return { bookmarked: true, item: s.bookmarks[item._id] };
  }

  function setBookmarkFolder(contentId, folder) {
    const s = loadState();
    if (!s.bookmarks[contentId]) throw new Error('Bookmark not found.');
    s.bookmarks[contentId].bookmarkFolder = String(folder || 'Default').slice(0, 60);
    saveState();
    return s.bookmarks[contentId];
  }

  // ---------- Recommendation Engine (FishyStream seed-based algorithm) ----------

  async function getRecommendations({ limit = 20, force = false, seed = 0 } = {}) {
    const s = loadState();
    const cw = getContinueWatching(10);
    const bms = listBookmarks().slice(0, 20);
    const hist = getHistory(20);

    // Build weighted seeds (matching FishyStream weights)
    const seeds = [];
    const seenSeedIds = new Set();
    const pushSeed = (item, weight) => {
      if (!item || !item._id || seenSeedIds.has(item._id)) return;
      seenSeedIds.add(item._id);
      seeds.push({ item, weight });
    };
    cw.forEach((x, i) => pushSeed(x, Math.max(0.5, 1 - i * 0.05)));
    bms.forEach((x, i) => pushSeed(x, 7 * Math.max(0.3, 1 - i * 0.02)));
    hist.forEach((x, i) => pushSeed(x, Math.max(0.1, 1 - i * 0.01)));

    const genreWeights = {};
    const typeWeights = { movie: 0, tv: 0 };
    for (const { item, weight } of seeds) {
      for (const g of item.genre || []) {
        const k = String(g).toLowerCase();
        genreWeights[k] = (genreWeights[k] || 0) + weight;
      }
      if (item.type === 'movie' || item.type === 'tv') {
        typeWeights[item.type] = (typeWeights[item.type] || 0) + weight * 0.1;
      }
    }

    const excludeIds = new Set([...seenSeedIds, ...(s.dismissed || [])]);
    const candidates = [];

    if (tmdbKey()) {
      const tmdbSeeds = seeds.filter(({ item }) => item.tmdbId).slice(0, 8);
      await Promise.allSettled(tmdbSeeds.map(async ({ item }) => {
        const ttl = force ? 0 : 6 * 3600 * 1000;
        const list = await cached(`rec:tmdb:${item.type}:${item.tmdbId}`, ttl, async () => {
          const r = await tmdbFetch(`/${item.type}/${item.tmdbId}/recommendations`, { page: 1 }).catch(() => null);
          const res = (r && r.results) || [];
          if (res.length) return res.map((x) => normalizeTmdbCard(x, item.type)).filter(Boolean);
          const sim = await tmdbFetch(`/${item.type}/${item.tmdbId}/similar`, { page: 1 }).catch(() => null);
          return ((sim && sim.results) || []).map((x) => normalizeTmdbCard(x, item.type)).filter(Boolean);
        });
        candidates.push(...list);
      }));
    }

    // Fallback / enrichment from AniList trending/popular when no TMDB key or few candidates
    if (candidates.length < limit) {
      const topGenre = Object.entries(genreWeights).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
      const ani = await anilistDiscover({ sort: 'popular', genre: topGenre, page: 1, limit: 30 }).catch(() => ({ items: [] }));
      candidates.push(...ani.items);
      if (tmdbKey() && candidates.length < limit) {
        const pop = await tmdbFetch('/trending/all/week', { page: 1 }).catch(() => ({ results: [] }));
        candidates.push(...(pop.results || []).map((x) => normalizeTmdbCard(x, x.media_type === 'tv' ? 'tv' : 'movie')).filter(Boolean));
      }
    }

    const scored = scoreRecommendationCandidates(candidates, { genreWeights, typeWeights, excludeIds });
    const picked = selectFreshRecommendations(scored, limit, s.recentRecKeys, (c) => c._id, seed || Math.floor(Date.now() / 60000));
    s.recentRecKeys = picked.recentKeys;
    saveState();

    return {
      items: picked.items,
      seedCount: seeds.length,
      topGenres: Object.entries(genreWeights).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([g]) => g),
    };
  }

  function dismissRecommendation(contentId) {
    const s = loadState();
    if (!s.dismissed.includes(contentId)) {
      s.dismissed.push(contentId);
      if (s.dismissed.length > 500) s.dismissed = s.dismissed.slice(-500);
      saveState();
    }
    return { dismissed: true, contentId };
  }

  // ---------- Home & Discover & Detail Handlers ----------

  async function getHome({ force = false } = {}) {
    const hasTmdb = !!tmdbKey();
    const shelves = await dbTerminal.aggregateHomeShelves({ limit: 20, force });
    const firstPool = shelves.flatMap((s) => s.items || []);
    const featured = firstPool.slice(0, 4).map((x) => ({
      ...x,
      trending: true,
      rating: x.voteAverage ? String(x.voteAverage) : '',
    }));

    const [recs, cw] = await Promise.all([
      getRecommendations({ limit: 20, force }).catch(() => ({ items: [], seedCount: 0, topGenres: [] })),
      Promise.resolve(getContinueWatching(20)),
    ]);

    return {
      featured,
      continueWatching: cw,
      recommendations: recs,
      shelves,
      dbs: dbTerminal.listDbs(),
      hasTmdbKey: hasTmdb,
      pluginsCount: Object.keys(loadState().plugins).length,
    };
  }

  function discover(opts = {}) {
    return dbTerminal.aggregateDiscover(opts);
  }

  function searchCatalog(opts = {}) {
    return dbTerminal.aggregateSearch(opts);
  }

  function getDetail(type, id) {
    return dbTerminal.getDetail(type, id);
  }

  function getSeasonEpisodes(type, id, seasonNumber = 1) {
    return dbTerminal.getSeasonEpisodes(type, id, seasonNumber);
  }

  // ---------- Plugin Connection Endpoints (NO bundled streaming plugins) ----------

  function listPlugins() {
    return Object.values(loadState().plugins).map(({ authToken, ...pub }) => ({
      ...pub,
      hasAuthToken: !!authToken,
    }));
  }

  function getProviderPrefs() {
    return loadState().providerPrefs;
  }

  function setProviderPrefs(patch = {}) {
    const s = loadState();
    if (Array.isArray(patch.preferred)) s.providerPrefs.preferred = [...new Set(patch.preferred.map((x) => String(x).toLowerCase()))].slice(0, 50);
    if (Array.isArray(patch.blocked)) s.providerPrefs.blocked = [...new Set(patch.blocked.map((x) => String(x).toLowerCase()))].slice(0, 100);
    if ('autoPlay' in patch) s.providerPrefs.autoPlay = !!patch.autoPlay;
    if (patch.preferId) {
      const id = String(patch.preferId).toLowerCase();
      s.providerPrefs.blocked = s.providerPrefs.blocked.filter((x) => x !== id);
      if (s.providerPrefs.preferred.includes(id)) s.providerPrefs.preferred = s.providerPrefs.preferred.filter((x) => x !== id);
      else s.providerPrefs.preferred = [id, ...s.providerPrefs.preferred].slice(0, 50);
    }
    if (patch.blockId) {
      const id = String(patch.blockId).toLowerCase();
      s.providerPrefs.preferred = s.providerPrefs.preferred.filter((x) => x !== id);
      if (!s.providerPrefs.blocked.includes(id)) s.providerPrefs.blocked.push(id);
    }
    clearSourcesCache();
    saveState();
    return s.providerPrefs;
  }

  function recordProviderOutcome(pluginId, ok, latencyMs = 0) {
    const id = String(pluginId || '').trim().toLowerCase();
    if (!id) return null;
    const s = loadState();
    const cur = s.providerRatings[id] || { ok: 0, fail: 0, avgMs: 0, lastAt: 0 };
    if (ok) {
      cur.ok = Math.min(9999, (cur.ok || 0) + 1);
      if (latencyMs > 0) cur.avgMs = cur.avgMs ? Math.round(cur.avgMs * 0.7 + latencyMs * 0.3) : Math.round(latencyMs);
    } else {
      cur.fail = Math.min(9999, (cur.fail || 0) + 1);
    }
    cur.lastAt = Date.now();
    s.providerRatings[id] = cur;
    saveState();
    return { id, ...cur, score: computeProviderScore(cur, s.providerPrefs.preferred.includes(id)) };
  }

  function getProviderRatings() {
    const s = loadState();
    const out = {};
    for (const [id, r] of Object.entries(s.providerRatings)) {
      out[id] = { ...r, score: computeProviderScore(r, s.providerPrefs.preferred.includes(id)) };
    }
    return out;
  }

  function clearSourcesCache() {
    for (const k of cache.keys()) if (k.startsWith('sources:')) cache.delete(k);
  }

  function registerPlugin(manifest) {
    const clean = validatePluginManifest(manifest);
    const s = loadState();
    s.plugins[clean.id] = clean;
    if (Array.isArray(s.disabledPlugins)) s.disabledPlugins = s.disabledPlugins.filter((x) => x !== clean.id);
    saveState();
    clearSourcesCache();
    const { authToken, ...pub } = clean;
    return { ...pub, hasAuthToken: !!authToken };
  }

  function unregisterPlugin(id) {
    const s = loadState();
    const key = String(id || '').trim().toLowerCase();
    const existed = key in s.plugins;
    const wasBuiltin = existed && !!s.plugins[key].builtin;
    delete s.plugins[key];
    if (wasBuiltin && Array.isArray(s.disabledPlugins) && !s.disabledPlugins.includes(key)) s.disabledPlugins.push(key);
    if (existed) { saveState(); clearSourcesCache(); }
    return { removed: existed, id: key };
  }

  function heartbeatPlugin(id) {
    const s = loadState();
    const key = String(id || '').trim().toLowerCase();
    if (!s.plugins[key]) throw new Error('Plugin not registered.');
    s.plugins[key].lastSeenAt = Date.now();
    saveState();
    return { ok: true, id: key, lastSeenAt: s.plugins[key].lastSeenAt };
  }

  async function callPlugin(plugin, routePath, method = 'GET', body = null) {
    const url = `${plugin.endpoint}${routePath}`;
    const headers = { Accept: 'application/json' };
    if (plugin.authToken) headers.Authorization = `Bearer ${plugin.authToken}`;
    const opts = { method, headers };
    if (body != null && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await doFetch(url, opts);
    if (!r.ok) throw new Error(`Plugin ${plugin.id} HTTP ${r.status}`);
    return r.json();
  }

  async function probeSourceAvailability(src, timeoutMs = 3500) {
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await doFetch(src.url, {
        method: 'GET',
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        },
      });
      if (r.status < 200 || r.status >= 400) return { available: false, status: r.status };
      if (typeof r.text === 'function') {
        const body = (await r.text().catch(() => '')).slice(0, 8192);
        if (/<title>\s*(404|410|not found|error)/i.test(body) || /\b(410\s*gone|video\s*(?:not|was)\s*(?:found|removed|unavailable)|media\s*(?:not\s*found|unavailable)|no\s*streams?\s*found|file\s*was\s*deleted)\b/i.test(body)) {
          return { available: false, status: 410 };
        }
      }
      return { ...src, available: true, status: r.status, latencyMs: Date.now() - started };
    } catch {
      return { available: false, status: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveSources(params = {}) {
    const mediaType = String(params.type || 'movie').toLowerCase();
    const s = loadState();
    const blockedSet = new Set(s.providerPrefs.blocked || []);
    const prefSet = new Set(s.providerPrefs.preferred || []);
    const ratings = s.providerRatings || {};

    const plugins = Object.values(s.plugins).filter(
      (p) => !blockedSet.has(p.id) && p.capabilities.includes('sources') && p.mediaTypes.includes(mediaType)
    );
    if (!plugins.length) return { sources: [], pluginsConnected: 0, errors: [] };

    const shouldProbe = params.probe !== false && params.probe !== 'false' && params.probe !== '0';
    const cacheKey = `sources:${mediaType}:${params.tmdbId || ''}:${params.imdbId || ''}:${params.anilistId || ''}:${params.season || ''}:${params.episode || ''}:${params.dub || ''}:${shouldProbe ? 1 : 0}`;
    return cached(cacheKey, 2 * 60 * 1000, async () => {
      const candidates = [];
      const errors = [];
      const external = [];
      for (const p of plugins) {
        if (p.builtin) {
          const built = videoProviders.buildSource(p.id, params);
          if (built) candidates.push(built);
        } else {
          external.push(p);
        }
      }

      if (external.length) {
        const qs = new URLSearchParams();
        for (const k of ['type', 'tmdbId', 'imdbId', 'anilistId', 'malId', 'season', 'episode', 'title', 'dub']) {
          if (params[k] != null && params[k] !== '') qs.set(k, String(params[k]));
        }
        const settled = await Promise.allSettled(
          external.map(async (p) => {
            const res = await callPlugin(p, `/sources?${qs.toString()}`, 'GET');
            const list = Array.isArray(res && res.sources) ? res.sources : (Array.isArray(res) ? res : []);
            return list.map((src) => ({
              pluginId: p.id,
              pluginName: p.name,
              key: src.key || p.id,
              name: src.name || p.name,
              url: src.url,
              server: src.server || '',
              quality: src.quality || '',
              language: src.language || '',
              external: true,
            })).filter((x) => x.url);
          })
        );
        settled.forEach((r, idx) => {
          if (r.status === 'fulfilled') candidates.push(...r.value);
          else errors.push({ pluginId: external[idx].id, error: String((r.reason && r.reason.message) || r.reason) });
        });
      }

      // Rank candidates by Nabbit's local provider rating & user preferences before probing
      const scoreOf = (x) => computeProviderScore(ratings[x.pluginId], prefSet.has(x.pluginId)) + (x.external ? 0.5 : (x.server === 'primary' || x.server === 'primary_anime' ? 0.1 : 0));
      candidates.sort((a, b) => scoreOf(b) - scoreOf(a));

      let sources = candidates;
      if (shouldProbe && candidates.length) {
        // Bound concurrent probes to top 16 rated candidates to avoid network bloat
        const toProbe = candidates.slice(0, 16);
        const probed = await Promise.allSettled(toProbe.map((c) => probeSourceAvailability(c)));
        sources = [];
        probed.forEach((r, idx) => {
          const cand = toProbe[idx];
          if (r.status === 'fulfilled' && r.value && r.value.available) {
            recordProviderOutcome(cand.pluginId, true, r.value.latencyMs);
            const rt = s.providerRatings[cand.pluginId];
            sources.push({
              ...r.value,
              preferred: prefSet.has(cand.pluginId),
              rating: rt ? { ok: rt.ok, fail: rt.fail, score: computeProviderScore(rt, prefSet.has(cand.pluginId)) } : null,
            });
          } else {
            recordProviderOutcome(cand.pluginId, false, 0);
          }
        });
        sources.sort((a, b) => scoreOf(b) - scoreOf(a) || (a.latencyMs || 0) - (b.latencyMs || 0));
      }
      return { sources, pluginsConnected: plugins.length, checkedCount: Math.min(candidates.length, 16), errors };
    });
  }

  async function resolveStream({ url, pluginId, source } = {}) {
    if (!url) throw new Error('Source url is required.');
    const plugins = Object.values(loadState().plugins).filter((p) => p.capabilities.includes('resolve'));
    const target = pluginId ? plugins.find((p) => p.id === pluginId) : plugins[0];
    if (target) {
      const qs = new URLSearchParams({ url: String(url) });
      if (source) qs.set('source', String(source));
      return callPlugin(target, `/scrape?${qs.toString()}`, 'GET');
    }
    // Fallback for auto-loaded embed provider URLs when no external scraper plugin is connected
    return { name: pluginId || 'Embed', sourceKey: pluginId || 'embed', streamUrl: String(url), mediaType: 'embed', tracks: [] };
  }

  async function autoResolveStream({ urls = [] } = {}) {
    const candidates = (Array.isArray(urls) ? urls : []).filter(Boolean);
    if (!candidates.length) throw new Error('urls array is required.');
    const plugins = Object.values(loadState().plugins).filter((p) => p.capabilities.includes('resolve'));
    if (!plugins.length) throw new Error('No connected resolve plugins available.');
    for (const p of plugins) {
      try {
        const res = await callPlugin(p, '/scrape/auto', 'POST', { urls: candidates });
        if (res && res.streamUrl) return { ...res, pluginId: p.id };
      } catch { /* try next plugin */ }
    }
    throw new Error('No connected plugin could resolve a playable stream.');
  }

  async function resolveSubtitles(params = {}) {
    const plugins = Object.values(loadState().plugins).filter((p) => p.capabilities.includes('subtitles'));
    if (!plugins.length) return { subtitles: [], pluginsConnected: 0 };
    const qs = new URLSearchParams();
    for (const k of ['imdbId', 'tmdbId', 'season', 'episode', 'language']) {
      if (params[k] != null && params[k] !== '') qs.set(k, String(params[k]));
    }
    const settled = await Promise.allSettled(plugins.map((p) => callPlugin(p, `/subtitles?${qs.toString()}`, 'GET')));
    const subtitles = [];
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        const list = Array.isArray(r.value && r.value.subtitles) ? r.value.subtitles : (Array.isArray(r.value) ? r.value : []);
        subtitles.push(...list);
      }
    }
    return { subtitles, pluginsConnected: plugins.length };
  }

  // ---------- Config ----------

  function getConfig() {
    const s = loadState();
    const info = typeof getServerInfo === 'function' ? getServerInfo() : { port: 0, baseUrl: '' };
    return {
      hasTmdbKey: !!tmdbKey(),
      preferAnime: !!s.config.preferAnime,
      baseUrl: info.baseUrl || (info.port ? `http://127.0.0.1:${info.port}` : ''),
      apiUrl: info.baseUrl ? `${info.baseUrl}/api` : (info.port ? `http://127.0.0.1:${info.port}/api` : ''),
      pluginsCount: Object.keys(s.plugins).length,
    };
  }

  function updateConfig(patch = {}) {
    const s = loadState();
    if ('tmdbApiKey' in patch) s.config.tmdbApiKey = String(patch.tmdbApiKey || '').trim().slice(0, 300);
    if ('preferAnime' in patch) s.config.preferAnime = !!patch.preferAnime;
    saveState();
    cache.clear();
    return getConfig();
  }

  // ---------- HTTP /api/* Router ----------

  function readBody(req, maxBytes = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { reject(new Error('Body too large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks, size).toString('utf8'))); }
        catch { reject(new Error('Invalid JSON body')); }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Nabbit-Key',
    });
    res.end(JSON.stringify(data));
  }

  async function handleHttp(req, res, u) {
    if (!u.pathname.startsWith('/api/')) return false;
    if (req.method === 'OPTIONS') { sendJson(res, 204, {}); return true; }

    const p = u.pathname;
    const q = Object.fromEntries(u.searchParams.entries());
    try {
      if (req.method === 'GET' && p === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'nabbit-video-api', plugins: Object.keys(loadState().plugins).length, dbs: dbTerminal.listDbs().length });
        return true;
      }
      if (req.method === 'GET' && p === '/api/dbs') {
        sendJson(res, 200, { dbs: dbTerminal.listDbs() });
        return true;
      }
      if (req.method === 'GET' && p === '/api/config') { sendJson(res, 200, getConfig()); return true; }
      if (req.method === 'POST' && p === '/api/config') {
        const body = await readBody(req);
        sendJson(res, 200, updateConfig(body));
        return true;
      }
      if (req.method === 'GET' && p === '/api/home') {
        sendJson(res, 200, await getHome({ force: q.force === '1' || q.force === 'true' }));
        return true;
      }
      if (req.method === 'GET' && p === '/api/discover') {
        sendJson(res, 200, await discover({
          source: q.source || 'auto', type: q.type || 'movie', genre: q.genre || '',
          sortBy: q.sortBy || 'popular', page: Number(q.page) || 1, limit: Number(q.limit) || 20, q: q.q || '',
        }));
        return true;
      }
      if (req.method === 'GET' && p === '/api/anime') {
        sendJson(res, 200, await anilistDiscover({
          sort: q.sort || 'trending', genre: q.genre || '', q: q.q || '',
          page: Number(q.page) || 1, limit: Number(q.limit) || 20, type: q.media || '',
        }));
        return true;
      }
      if (req.method === 'POST' && p === '/api/imdb') {
        const body = await readBody(req);
        sendJson(res, 200, await imdbGraphql(body.query, body.variables));
        return true;
      }
      if (req.method === 'GET' && p === '/api/search') {
        sendJson(res, 200, await searchCatalog({ q: q.q || '', source: q.source || 'auto', page: Number(q.page) || 1 }));
        return true;
      }
      if (req.method === 'GET' && p === '/api/recommendations') {
        sendJson(res, 200, await getRecommendations({ limit: Number(q.limit) || 20, force: q.force === '1' }));
        return true;
      }
      if (req.method === 'POST' && p === '/api/recommendations/dismiss') {
        const body = await readBody(req);
        sendJson(res, 200, dismissRecommendation(body.contentId || body.id));
        return true;
      }

      let m;
      if (req.method === 'GET' && (m = matchRoute(p, '/api/content/:type/:id/seasons/:season'))) {
        sendJson(res, 200, await getSeasonEpisodes(m.type, m.id, Number(m.season)));
        return true;
      }
      if (req.method === 'GET' && (m = matchRoute(p, '/api/content/:type/:id'))) {
        sendJson(res, 200, await getDetail(m.type, m.id));
        return true;
      }

      // Viewer state routes
      if (req.method === 'GET' && p === '/api/state/continue-watching') {
        sendJson(res, 200, { items: getContinueWatching(Number(q.limit) || 20) });
        return true;
      }
      if (req.method === 'GET' && p === '/api/state/history') {
        sendJson(res, 200, { items: getHistory(Number(q.limit) || 50) });
        return true;
      }
      if (req.method === 'POST' && p === '/api/state/progress') {
        const body = await readBody(req);
        sendJson(res, 200, saveProgress(body));
        return true;
      }
      if (req.method === 'DELETE' && (m = matchRoute(p, '/api/state/history/:id'))) {
        sendJson(res, 200, removeHistory(m.id));
        return true;
      }
      if (req.method === 'GET' && p === '/api/state/bookmarks') {
        sendJson(res, 200, { items: listBookmarks(q.folder || '') });
        return true;
      }
      if (req.method === 'POST' && p === '/api/state/bookmarks/toggle') {
        const body = await readBody(req);
        sendJson(res, 200, toggleBookmark(body));
        return true;
      }
      if (req.method === 'POST' && p === '/api/state/bookmarks/folder') {
        const body = await readBody(req);
        sendJson(res, 200, setBookmarkFolder(body.contentId || body._id, body.folder));
        return true;
      }

      // Plugin connection routes
      if (req.method === 'GET' && p === '/api/plugins') {
        sendJson(res, 200, { plugins: listPlugins() });
        return true;
      }
      if (req.method === 'POST' && p === '/api/plugins/register') {
        const body = await readBody(req);
        sendJson(res, 200, { plugin: registerPlugin(body) });
        return true;
      }
      if (req.method === 'POST' && (m = matchRoute(p, '/api/plugins/:id/heartbeat'))) {
        sendJson(res, 200, heartbeatPlugin(m.id));
        return true;
      }
      if (req.method === 'DELETE' && (m = matchRoute(p, '/api/plugins/:id'))) {
        sendJson(res, 200, unregisterPlugin(m.id));
        return true;
      }

      // Plugin-delegated media resolution endpoints
      if (req.method === 'GET' && p === '/api/sources') {
        sendJson(res, 200, await resolveSources(q));
        return true;
      }
      if (req.method === 'GET' && p === '/api/scrape') {
        sendJson(res, 200, await resolveStream({ url: q.url, pluginId: q.pluginId, source: q.source }));
        return true;
      }
      if (req.method === 'POST' && p === '/api/scrape/auto') {
        const body = await readBody(req);
        sendJson(res, 200, await autoResolveStream(body));
        return true;
      }
      if (req.method === 'GET' && p === '/api/subtitles') {
        sendJson(res, 200, await resolveSubtitles(q));
        return true;
      }
      if (req.method === 'GET' && p === '/api/providers/prefs') {
        sendJson(res, 200, getProviderPrefs());
        return true;
      }
      if (req.method === 'POST' && p === '/api/providers/prefs') {
        const body = await readBody(req);
        sendJson(res, 200, setProviderPrefs(body));
        return true;
      }
      if (req.method === 'GET' && p === '/api/providers/ratings') {
        sendJson(res, 200, getProviderRatings());
        return true;
      }
      if (req.method === 'POST' && p === '/api/providers/rate') {
        const body = await readBody(req);
        sendJson(res, 200, recordProviderOutcome(body.pluginId || body.id, !!body.ok, Number(body.latencyMs) || 0));
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    } catch (err) {
      sendJson(res, 400, { error: String((err && err.message) || err) });
      return true;
    }
  }

  // ---------- IPC Bridge for Nabbit Renderer ----------
  if (ipcMain) {
    ipcMain.handle('vapi-config', () => getConfig());
    ipcMain.handle('vapi-config-set', (_e, patch) => updateConfig(patch));
    ipcMain.handle('vapi-home', (_e, opts) => getHome(opts || {}));
    ipcMain.handle('vapi-discover', (_e, opts) => discover(opts || {}));
    ipcMain.handle('vapi-search', (_e, opts) => searchCatalog(opts || {}));
    ipcMain.handle('vapi-detail', (_e, type, id) => getDetail(type, id));
    ipcMain.handle('vapi-season', (_e, type, id, season) => getSeasonEpisodes(type, id, season));
    ipcMain.handle('vapi-recs', (_e, opts) => getRecommendations(opts || {}));
    ipcMain.handle('vapi-recs-dismiss', (_e, id) => dismissRecommendation(id));
    ipcMain.handle('vapi-progress', (_e, entry) => saveProgress(entry));
    ipcMain.handle('vapi-history-remove', (_e, id) => removeHistory(id));
    ipcMain.handle('vapi-bookmarks', (_e, folder) => listBookmarks(folder));
    ipcMain.handle('vapi-bookmark-toggle', (_e, item) => toggleBookmark(item));
    ipcMain.handle('vapi-plugins', () => listPlugins());
    ipcMain.handle('vapi-plugin-register', (_e, manifest) => registerPlugin(manifest));
    ipcMain.handle('vapi-plugin-unregister', (_e, id) => unregisterPlugin(id));
    ipcMain.handle('vapi-sources', (_e, params) => resolveSources(params || {}));
    ipcMain.handle('vapi-scrape', (_e, params) => resolveStream(params || {}));
    ipcMain.handle('vapi-scrape-auto', (_e, params) => autoResolveStream(params || {}));
    ipcMain.handle('vapi-subtitles', (_e, params) => resolveSubtitles(params || {}));
    ipcMain.handle('vapi-provider-prefs', () => getProviderPrefs());
    ipcMain.handle('vapi-provider-prefs-set', (_e, patch) => setProviderPrefs(patch || {}));
    ipcMain.handle('vapi-provider-rate', (_e, id, ok, ms) => recordProviderOutcome(id, ok, ms));
    ipcMain.handle('vapi-provider-ratings', () => getProviderRatings());
    ipcMain.handle('vapi-dbs', () => dbTerminal.listDbs());
  }

  return {
    handleHttp,
    getConfig,
    updateConfig,
    getHome,
    discover,
    searchCatalog,
    getDetail,
    getSeasonEpisodes,
    getRecommendations,
    dismissRecommendation,
    saveProgress,
    removeHistory,
    listBookmarks,
    toggleBookmark,
    listPlugins,
    registerPlugin,
    unregisterPlugin,
    heartbeatPlugin,
    resolveSources,
    resolveStream,
    autoResolveStream,
    resolveSubtitles,
    getProviderPrefs,
    setProviderPrefs,
    recordProviderOutcome,
    getProviderRatings,
    dbTerminal,
  };
}

module.exports = {
  setup,
  TMDB_GENRE_IDS,
  TMDB_GENRE_NAMES,
  shuffleWithSeed,
  selectFreshRecommendations,
  scoreRecommendationCandidates,
  normalizeTmdbCard,
  normalizeAniListCard,
  validatePluginManifest,
  computeProviderScore,
  matchRoute,
};
