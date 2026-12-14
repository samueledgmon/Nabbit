// Universal Metadata DB Template & Multi-DB Aggregator (video-db.js).
//
// CODE STANDARD FOR NEW DB SOURCES:
// Every DB adapter registered with `createDbTerminal()` MUST implement:
//   {
//     id: string,                  // unique lowercase key, e.g. 'tvmaze'
//     name: string,                // display name, e.g. 'TVmaze'
//     mediaTypes: ('movie'|'tv'|'anime')[],
//     isConfigured: () => boolean, // true if ready to query (no key needed or key set)
//     getHomeShelves: ({ limit }) => Promise<Array<{ key, title, items: StandardCard[] }>>,
//     discover: ({ type, genre, sortBy, page, limit, q }) => Promise<StandardPage>,
//     search: ({ q, page, limit }) => Promise<StandardPage>,
//     getDetail: (rawId, type) => Promise<StandardDetail>,
//     getSeasonEpisodes: (rawId, season) => Promise<{ seasonNumber: number, episodes: StandardEpisode[] }>,
//   }
//
// StandardCard shape:
//   { _id: `${dbId}:${type}:${rawId}`, sourceDb, title, type, genre[], year?, voteAverage?,
//     releaseDate?, popularity?, posterUrl, backdropUrl?, description?, tmdbId?, imdbId?,
//     anilistId?, malId?, isAnime?, new }

const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMG = 'https://image.tmdb.org/t/p';
const ANILIST_URL = 'https://graphql.anilist.co';
const TVMAZE_URL = 'https://api.tvmaze.com';
const JIKAN_URL = 'https://api.jikan.moe/v4';
const KITSU_URL = 'https://kitsu.io/api/edge';

const TMDB_GENRE_IDS = {
  action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80,
  documentary: 99, drama: 18, family: 10751, fantasy: 14, history: 36,
  horror: 27, music: 10402, mystery: 9648, romance: 10749, 'sci-fi': 878,
  thriller: 53, war: 10752, western: 37,
};
const TMDB_GENRE_NAMES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 14: 'Fantasy', 36: 'History', 27: 'Horror',
  10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi', 53: 'Thriller',
  10751: 'Family', 10752: 'War', 37: 'Western', 10759: 'Action & Adventure',
  10762: 'Kids', 10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy',
  10766: 'Soap', 10767: 'Talk', 10768: 'War & Politics',
};

const REQUIRED_METHODS = ['isConfigured', 'getHomeShelves', 'discover', 'search', 'getDetail', 'getSeasonEpisodes'];

function validateDbAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new Error('DB adapter must be an object.');
  const id = String(adapter.id || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,32}$/.test(id)) throw new Error('DB adapter id must be 2-32 chars (a-z, 0-9, _, -).');
  if (!adapter.name || typeof adapter.name !== 'string') throw new Error(`DB adapter "${id}" missing name.`);
  if (!Array.isArray(adapter.mediaTypes) || !adapter.mediaTypes.length) throw new Error(`DB adapter "${id}" missing mediaTypes.`);
  for (const fn of REQUIRED_METHODS) {
    if (typeof adapter[fn] !== 'function') throw new Error(`DB adapter "${id}" must implement ${fn}().`);
  }
  return { ...adapter, id };
}

function isRecentRelease(dateStr) {
  if (!dateStr) return false;
  const ms = Date.parse(dateStr);
  return Number.isFinite(ms) && Date.now() - ms < 45 * 864e5;
}

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function deduplicateCards(items) {
  const seen = new Map();
  for (const item of items || []) {
    if (!item || !item.title) continue;
    const normTitle = String(item.title).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const key = `${item.type || 'movie'}:${normTitle}:${item.year || ''}`;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, item);
    } else {
      // Merge cross-DB identifiers (e.g. IMDb/TMDB/AniList/MAL) and fill missing artwork
      seen.set(key, {
        ...prev,
        imdbId: prev.imdbId || item.imdbId,
        tmdbId: prev.tmdbId || item.tmdbId,
        anilistId: prev.anilistId || item.anilistId,
        malId: prev.malId || item.malId,
        posterUrl: prev.posterUrl || item.posterUrl,
        backdropUrl: prev.backdropUrl || item.backdropUrl,
        description: prev.description || item.description,
      });
    }
  }
  return [...seen.values()];
}

function parseContentId(rawId, fallbackType = 'movie') {
  const s = String(rawId || '');
  const parts = s.split(':');
  if (parts.length >= 3) return { dbId: parts[0], type: parts[1], rawId: parts.slice(2).join(':') };
  return { dbId: '', type: fallbackType, rawId: s };
}

// ---------- Normalizers ----------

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
    sourceDb: 'tmdb',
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
    sourceDb: 'anilist',
    title: String(title),
    type,
    genre: Array.isArray(media.genres) ? media.genres.slice(0, 5) : [],
    year: y,
    voteAverage: typeof media.averageScore === 'number' ? Math.round((media.averageScore / 10) * 10) / 10 : undefined,
    releaseDate,
    popularity: typeof media.popularity === 'number' ? media.popularity : undefined,
    posterUrl: (media.coverImage && (media.coverImage.extraLarge || media.coverImage.large)) || '',
    backdropUrl: media.bannerImage || (media.coverImage && media.coverImage.extraLarge) || '',
    description: stripHtml(media.description),
    anilistId: String(media.id),
    malId: media.idMal ? String(media.idMal) : undefined,
    totalEpisodes: typeof media.episodes === 'number' ? media.episodes : undefined,
    status: media.status || undefined,
    isAnime: true,
    new: media.status === 'RELEASING' || isRecentRelease(releaseDate),
  };
}

function normalizeTvmazeCard(show) {
  if (!show || !show.id) return null;
  const img = show.image || {};
  const ext = show.externals || {};
  const premiered = show.premiered || '';
  return {
    _id: `tvmaze:tv:${show.id}`,
    sourceDb: 'tvmaze',
    title: String(show.name || 'Untitled'),
    type: 'tv',
    genre: Array.isArray(show.genres) ? show.genres.slice(0, 4) : [],
    year: premiered ? Number(premiered.slice(0, 4)) || undefined : undefined,
    voteAverage: show.rating && typeof show.rating.average === 'number' ? show.rating.average : undefined,
    releaseDate: premiered || undefined,
    popularity: typeof show.weight === 'number' ? show.weight : undefined,
    posterUrl: img.medium || img.original || '',
    backdropUrl: img.original || img.medium || '',
    description: stripHtml(show.summary),
    imdbId: ext.imdb || undefined,
    status: show.status || undefined,
    new: show.status === 'Running' || isRecentRelease(premiered),
  };
}

function normalizeJikanCard(a) {
  if (!a || !a.mal_id) return null;
  const isMovie = a.type === 'Movie';
  const type = isMovie ? 'movie' : 'tv';
  const img = (a.images && (a.images.webp || a.images.jpg)) || {};
  const aired = (a.aired && a.aired.from) ? String(a.aired.from).slice(0, 10) : '';
  return {
    _id: `jikan:${type}:${a.mal_id}`,
    sourceDb: 'jikan',
    title: String(a.title_english || a.title || 'Untitled'),
    type,
    genre: Array.isArray(a.genres) ? a.genres.map((g) => g && g.name).filter(Boolean).slice(0, 4) : [],
    year: a.year || (aired ? Number(aired.slice(0, 4)) || undefined : undefined),
    voteAverage: typeof a.score === 'number' ? a.score : undefined,
    releaseDate: aired || undefined,
    popularity: typeof a.members === 'number' ? a.members : undefined,
    posterUrl: img.large_image_url || img.image_url || '',
    backdropUrl: img.large_image_url || img.image_url || '',
    description: stripHtml(a.synopsis),
    malId: String(a.mal_id),
    totalEpisodes: typeof a.episodes === 'number' ? a.episodes : undefined,
    status: a.status || undefined,
    isAnime: true,
    new: !!a.airing || isRecentRelease(aired),
  };
}

function normalizeKitsuCard(item) {
  if (!item || !item.id || !item.attributes) return null;
  const attr = item.attributes;
  const isMovie = attr.subtype === 'movie';
  const type = isMovie ? 'movie' : 'tv';
  const title = (attr.titles && (attr.titles.en || attr.titles.en_jp || attr.titles.ja_jp)) || attr.canonicalTitle || 'Untitled';
  const poster = (attr.posterImage && (attr.posterImage.large || attr.posterImage.medium || attr.posterImage.original)) || '';
  const cover = (attr.coverImage && (attr.coverImage.large || attr.coverImage.original)) || poster;
  const start = attr.startDate || '';
  return {
    _id: `kitsu:${type}:${item.id}`,
    sourceDb: 'kitsu',
    title: String(title),
    type,
    genre: [],
    year: start ? Number(start.slice(0, 4)) || undefined : undefined,
    voteAverage: attr.averageRating ? Math.round((Number(attr.averageRating) / 10) * 10) / 10 : undefined,
    releaseDate: start || undefined,
    popularity: typeof attr.userCount === 'number' ? attr.userCount : undefined,
    posterUrl: poster,
    backdropUrl: cover,
    description: stripHtml(attr.synopsis),
    totalEpisodes: typeof attr.episodeCount === 'number' ? attr.episodeCount : undefined,
    status: attr.status || undefined,
    isAnime: true,
    new: attr.status === 'current' || isRecentRelease(start),
  };
}

// ---------- Multi-DB Terminal / Aggregator ----------

function createDbTerminal({ doFetch, cached, getTmdbKey }) {
  const adapters = new Map();

  function registerDb(adapter) {
    const valid = validateDbAdapter(adapter);
    adapters.set(valid.id, valid);
    return valid;
  }

  function listDbs() {
    return [...adapters.values()].map((a) => ({
      id: a.id,
      name: a.name,
      mediaTypes: a.mediaTypes,
      configured: !!a.isConfigured(),
    }));
  }

  // 1. TMDB Adapter (Movies + TV when API key is configured)
  const tmdbFetch = async (apiPath, params = {}) => {
    const key = getTmdbKey();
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
  };

  registerDb({
    id: 'tmdb',
    name: 'TMDB',
    mediaTypes: ['movie', 'tv'],
    isConfigured: () => !!getTmdbKey(),
    async getHomeShelves({ force = false } = {}) {
      const ttl = force ? 0 : 10 * 60 * 1000;
      const [popMov, popTv, nowMov] = await Promise.allSettled([
        cached('tmdb:popular:movie', ttl, () => tmdbFetch('/movie/popular', { page: 1 })),
        cached('tmdb:popular:tv', ttl, () => tmdbFetch('/tv/popular', { page: 1 })),
        cached('tmdb:now:movie', ttl, () => tmdbFetch('/movie/now_playing', { page: 1 })),
      ]);
      const shelves = [];
      if (popMov.status === 'fulfilled') shelves.push({ key: 'popular_movies', title: 'Popular Movies', items: (popMov.value.results || []).map((x) => normalizeTmdbCard(x, 'movie')).filter(Boolean) });
      if (popTv.status === 'fulfilled') shelves.push({ key: 'popular_tv', title: 'Popular TV Shows', items: (popTv.value.results || []).map((x) => normalizeTmdbCard(x, 'tv')).filter(Boolean) });
      if (nowMov.status === 'fulfilled') shelves.push({ key: 'new_releases', title: 'New Releases', items: (nowMov.value.results || []).map((x) => normalizeTmdbCard(x, 'movie')).filter(Boolean) });
      return shelves;
    },
    async discover({ type = 'movie', genre = '', sortBy = 'popular', page = 1, q = '' } = {}) {
      const mt = type === 'tv' ? 'tv' : 'movie';
      if (q) {
        const r = await tmdbFetch(`/search/${mt}`, { query: q, page });
        const items = (r.results || []).map((x) => normalizeTmdbCard(x, mt)).filter(Boolean);
        return { items, page: r.page || page, totalPages: r.total_pages || 1, totalResults: r.total_results || items.length, hasMore: (r.page || 1) < (r.total_pages || 1) };
      }
      const sortMap = { popular: 'popularity.desc', trending: 'popularity.desc', rating: 'vote_average.desc', new: mt === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc', year: mt === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc' };
      const params = { page, sort_by: sortMap[sortBy] || 'popularity.desc' };
      if (sortBy === 'rating') params['vote_count.gte'] = 100;
      const gid = TMDB_GENRE_IDS[String(genre || '').toLowerCase()];
      if (gid) params.with_genres = gid;
      const r = await tmdbFetch(`/discover/${mt}`, params);
      const items = (r.results || []).map((x) => normalizeTmdbCard(x, mt)).filter(Boolean);
      return { items, page: r.page || page, totalPages: r.total_pages || 1, totalResults: r.total_results || items.length, hasMore: (r.page || 1) < (r.total_pages || 1) };
    },
    async search({ q, page = 1 } = {}) {
      const r = await tmdbFetch('/search/multi', { query: q, page });
      const items = (r.results || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').map((x) => normalizeTmdbCard(x, x.media_type)).filter(Boolean);
      return { items, page: r.page || page, totalPages: r.total_pages || 1, totalResults: r.total_results || items.length, hasMore: (r.page || 1) < (r.total_pages || 1) };
    },
    async getDetail(rawId, type = 'movie') {
      const mt = type === 'tv' ? 'tv' : 'movie';
      const [det, ext, recs] = await Promise.all([
        tmdbFetch(`/${mt}/${rawId}`),
        tmdbFetch(`/${mt}/${rawId}/external_ids`).catch(() => ({})),
        tmdbFetch(`/${mt}/${rawId}/recommendations`, { page: 1 }).catch(() => ({ results: [] })),
      ]);
      const card = normalizeTmdbCard(det, mt);
      return {
        ...card,
        imdbId: ext.imdb_id || det.imdb_id || undefined,
        tagline: det.tagline || undefined,
        originalLanguage: det.original_language || undefined,
        status: det.status || undefined,
        duration: det.runtime ? `${det.runtime}m` : undefined,
        seasons: typeof det.number_of_seasons === 'number' ? det.number_of_seasons : undefined,
        totalEpisodes: typeof det.number_of_episodes === 'number' ? det.number_of_episodes : undefined,
        hasSpecials: Array.isArray(det.seasons) ? det.seasons.some((s) => s.season_number === 0) : false,
        rating: card.voteAverage ? String(card.voteAverage) : '',
        trending: false,
        related: (recs.results || []).slice(0, 12).map((x) => normalizeTmdbCard(x, mt)).filter(Boolean),
      };
    },
    async getSeasonEpisodes(rawId, season = 1) {
      const r = await tmdbFetch(`/tv/${rawId}/season/${Number(season) || 1}`);
      return {
        seasonNumber: r.season_number ?? Number(season),
        episodes: (r.episodes || []).map((e) => ({
          episodeNumber: e.episode_number,
          seasonNumber: e.season_number,
          name: e.name || `Episode ${e.episode_number}`,
          overview: e.overview || '',
          stillUrl: e.still_path ? `${TMDB_IMG}/w500${e.still_path}` : '',
          airDate: e.air_date || '',
          runtime: e.runtime || undefined,
        })),
      };
    },
  });

  // 2. AniList Adapter (Keyless Anime DB)
  const ANILIST_SORT = { trending: 'TRENDING_DESC', popular: 'POPULARITY_DESC', rating: 'SCORE_DESC', new: 'START_DATE_DESC', year: 'START_DATE_DESC' };
  const anilistQuery = async ({ sort = 'trending', genre = '', q = '', page = 1, limit = 20, type = '' } = {}) => {
    const key = `anilist:${sort}:${genre}:${q}:${page}:${limit}:${type}`;
    return cached(key, 10 * 60 * 1000, async () => {
      const gql = `query ($page: Int, $perPage: Int, $sort: [MediaSort], $search: String, $genre: String, $formatIn: [MediaFormat]) {
        Page(page: $page, perPage: $perPage) {
          pageInfo { currentPage hasNextPage total lastPage }
          media(type: ANIME, sort: $sort, search: $search, genre: $genre, format_in: $formatIn, isAdult: false) {
            id idMal format status episodes seasonYear popularity averageScore description bannerImage
            genres title { romaji english native } startDate { year month day } coverImage { large extraLarge }
          }
        }
      }`;
      const variables = { page: Math.max(1, Number(page) || 1), perPage: Math.min(50, Math.max(1, Number(limit) || 20)), sort: [q ? 'SEARCH_MATCH' : (ANILIST_SORT[sort] || 'TRENDING_DESC')] };
      if (q) variables.search = q;
      if (genre) variables.genre = genre;
      if (type === 'movie') variables.formatIn = ['MOVIE'];
      else if (type === 'tv') variables.formatIn = ['TV', 'TV_SHORT', 'ONA', 'OVA'];
      const r = await doFetch(ANILIST_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: gql, variables }) });
      if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
      const json = await r.json();
      const pageData = (json && json.data && json.data.Page) || {};
      const items = (pageData.media || []).map(normalizeAniListCard).filter(Boolean);
      const pi = pageData.pageInfo || {};
      return { items, page: pi.currentPage || variables.page, totalPages: pi.lastPage || 1, totalResults: pi.total || items.length, hasMore: !!pi.hasNextPage };
    });
  };

  registerDb({
    id: 'anilist',
    name: 'AniList',
    mediaTypes: ['anime'],
    isConfigured: () => true,
    async getHomeShelves({ limit = 20 } = {}) {
      const [tr, top, mov] = await Promise.allSettled([
        anilistQuery({ sort: 'trending', page: 1, limit }),
        anilistQuery({ sort: 'rating', page: 1, limit }),
        anilistQuery({ sort: 'popular', type: 'movie', page: 1, limit }),
      ]);
      const shelves = [];
      if (tr.status === 'fulfilled' && tr.value.items.length) shelves.push({ key: 'trending_anime', title: 'Trending Anime', items: tr.value.items });
      if (top.status === 'fulfilled' && top.value.items.length) shelves.push({ key: 'top_anime', title: 'Top Rated Anime', items: top.value.items });
      if (mov.status === 'fulfilled' && mov.value.items.length) shelves.push({ key: 'anime_films', title: 'Popular Anime Films', items: mov.value.items });
      return shelves;
    },
    discover: (opts) => anilistQuery(opts),
    search: ({ q, page = 1, limit = 20 }) => anilistQuery({ q, page, limit }),
    async getDetail(rawId) {
      return cached(`anilist:detail:${rawId}`, 15 * 60 * 1000, async () => {
        const gql = `query ($id: Int) {
          Media(id: $id, type: ANIME) {
            id idMal format status episodes duration seasonYear popularity averageScore description bannerImage
            genres title { romaji english native } startDate { year month day } coverImage { large extraLarge }
            streamingEpisodes { title thumbnail }
            recommendations(perPage: 12, sort: RATING_DESC) {
              nodes { mediaRecommendation { id idMal format status episodes seasonYear popularity averageScore description bannerImage genres title { romaji english native } startDate { year month day } coverImage { large extraLarge } } }
            }
          }
        }`;
        const r = await doFetch(ANILIST_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ query: gql, variables: { id: Number(rawId) } }) });
        if (!r.ok) throw new Error(`AniList HTTP ${r.status}`);
        const json = await r.json();
        const m = json && json.data && json.data.Media;
        if (!m) throw new Error('Anime not found.');
        const card = normalizeAniListCard(m);
        const related = ((m.recommendations && m.recommendations.nodes) || []).map((n) => normalizeAniListCard(n && n.mediaRecommendation)).filter(Boolean);
        const eps = Number(m.episodes) || 0;
        const fallbackImg = m.bannerImage || card.backdropUrl || card.posterUrl || '';
        const streamMap = new Map();
        for (const se of m.streamingEpisodes || []) {
          const em = /(?:episode|ep\.?)\s*(\d+)/i.exec(String((se && se.title) || ''));
          const num = em ? Number(em[1]) : 0;
          if (num > 0 && !streamMap.has(num)) streamMap.set(num, { title: String(se.title || '').replace(/^Episode\s*\d+\s*[-–:]\s*/i, '').trim(), thumbnail: se.thumbnail || '' });
        }
        if (m.idMal && eps > 0 && streamMap.size < Math.min(eps, 24)) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 2500);
            const jr = await doFetch(`${JIKAN_URL}/anime/${m.idMal}/videos/episodes`, { signal: ctrl.signal }).finally(() => clearTimeout(t));
            if (jr.ok) {
              const jjson = await jr.json().catch(() => null);
              for (const je of (jjson && jjson.data) || []) {
                const num = Number(je && je.mal_id) || 0;
                if (num > 0) {
                  const prev = streamMap.get(num) || {};
                  streamMap.set(num, { title: prev.title || String(je.title || '').trim(), thumbnail: prev.thumbnail || (je.images && je.images.jpg && je.images.jpg.image_url) || '' });
                }
              }
            }
          } catch { /* optional */ }
        }
        const episodesList = eps > 0 ? Array.from({ length: Math.min(eps, 200) }, (_, i) => {
          const n = i + 1;
          const info = streamMap.get(n);
          return { episodeNumber: n, name: (info && info.title) || `Episode ${n}`, stillUrl: (info && info.thumbnail) || fallbackImg, seasonNumber: 1 };
        }) : [];
        return { ...card, duration: m.duration ? `${m.duration}m` : undefined, seasons: eps > 0 ? 1 : undefined, totalEpisodes: eps || undefined, trending: true, rating: card.voteAverage ? String(card.voteAverage) : '', related, episodesList };
      });
    },
    async getSeasonEpisodes(rawId) {
      const det = await this.getDetail(rawId, 'tv');
      return { seasonNumber: 1, episodes: det.episodesList || [] };
    },
  });

  // 3. TVmaze Adapter (Keyless TV Shows DB with full episode stills & IMDb IDs)
  registerDb({
    id: 'tvmaze',
    name: 'TVmaze',
    mediaTypes: ['tv'],
    isConfigured: () => true,
    async getHomeShelves({ limit = 20 } = {}) {
      return cached('tvmaze:home', 15 * 60 * 1000, async () => {
        const r = await doFetch(`${TVMAZE_URL}/shows?page=0`);
        if (!r.ok) return [];
        const list = await r.json();
        const items = (Array.isArray(list) ? list : [])
          .sort((a, b) => ((b.weight || 0) - (a.weight || 0)))
          .slice(0, limit)
          .map(normalizeTvmazeCard)
          .filter(Boolean);
        return items.length ? [{ key: 'popular_tv_shows', title: 'Popular TV Series (TVmaze)', items }] : [];
      });
    },
    async discover({ page = 1, limit = 20, q = '' } = {}) {
      if (q) return this.search({ q, page, limit });
      const r = await doFetch(`${TVMAZE_URL}/shows?page=${Math.max(0, Number(page) - 1)}`);
      if (!r.ok) return { items: [], page, totalPages: 1, totalResults: 0, hasMore: false };
      const list = await r.json();
      const items = (Array.isArray(list) ? list : []).slice(0, limit).map(normalizeTvmazeCard).filter(Boolean);
      return { items, page, totalPages: 100, totalResults: items.length, hasMore: items.length >= limit };
    },
    async search({ q, limit = 20 } = {}) {
      const r = await doFetch(`${TVMAZE_URL}/search/shows?q=${encodeURIComponent(q)}`);
      if (!r.ok) return { items: [], page: 1, totalPages: 1, totalResults: 0, hasMore: false };
      const list = await r.json();
      const items = (Array.isArray(list) ? list : []).slice(0, limit).map((x) => normalizeTvmazeCard(x && x.show)).filter(Boolean);
      return { items, page: 1, totalPages: 1, totalResults: items.length, hasMore: false };
    },
    async getDetail(rawId) {
      return cached(`tvmaze:detail:${rawId}`, 15 * 60 * 1000, async () => {
        const r = await doFetch(`${TVMAZE_URL}/shows/${encodeURIComponent(rawId)}?embed=episodes`);
        if (!r.ok) throw new Error(`TVmaze HTTP ${r.status}`);
        const show = await r.json();
        const card = normalizeTvmazeCard(show);
        const eps = (show._embedded && show._embedded.episodes) || [];
        const seasons = eps.reduce((max, e) => Math.max(max, Number(e.season) || 1), 1);
        const fallbackImg = card.backdropUrl || card.posterUrl || '';
        return {
          ...card,
          seasons,
          totalEpisodes: eps.length,
          rating: card.voteAverage ? String(card.voteAverage) : '',
          episodesList: eps.filter((e) => Number(e.season) === 1).map((e) => ({
            episodeNumber: e.number || 1,
            seasonNumber: e.season || 1,
            name: e.name || `Episode ${e.number}`,
            overview: stripHtml(e.summary),
            stillUrl: (e.image && (e.image.medium || e.image.original)) || fallbackImg,
            airDate: e.airdate || '',
            runtime: e.runtime || undefined,
          })),
        };
      });
    },
    async getSeasonEpisodes(rawId, season = 1) {
      const r = await doFetch(`${TVMAZE_URL}/shows/${encodeURIComponent(rawId)}/episodes`);
      if (!r.ok) return { seasonNumber: season, episodes: [] };
      const eps = await r.json();
      const sn = Number(season) || 1;
      return {
        seasonNumber: sn,
        episodes: (Array.isArray(eps) ? eps : []).filter((e) => Number(e.season) === sn).map((e) => ({
          episodeNumber: e.number || 1,
          seasonNumber: sn,
          name: e.name || `Episode ${e.number}`,
          overview: stripHtml(e.summary),
          stillUrl: (e.image && (e.image.medium || e.image.original)) || '',
          airDate: e.airdate || '',
          runtime: e.runtime || undefined,
        })),
      };
    },
  });

  // 4. Jikan / MyAnimeList Adapter (Keyless Anime & Airing Seasons DB)
  registerDb({
    id: 'jikan',
    name: 'Jikan (MAL)',
    mediaTypes: ['anime'],
    isConfigured: () => true,
    async getHomeShelves({ limit = 20 } = {}) {
      return cached('jikan:home', 15 * 60 * 1000, async () => {
        const r = await doFetch(`${JIKAN_URL}/seasons/now?limit=${Math.min(25, limit)}`);
        if (!r.ok) return [];
        const json = await r.json();
        const items = ((json && json.data) || []).map(normalizeJikanCard).filter(Boolean);
        return items.length ? [{ key: 'airing_now', title: 'Airing This Season (MAL)', items }] : [];
      });
    },
    async discover({ page = 1, limit = 20, q = '' } = {}) {
      const url = q ? `${JIKAN_URL}/anime?q=${encodeURIComponent(q)}&page=${page}&limit=${Math.min(25, limit)}` : `${JIKAN_URL}/top/anime?page=${page}&limit=${Math.min(25, limit)}`;
      const r = await doFetch(url);
      if (!r.ok) return { items: [], page, totalPages: 1, totalResults: 0, hasMore: false };
      const json = await r.json();
      const items = ((json && json.data) || []).map(normalizeJikanCard).filter(Boolean);
      const pg = (json && json.pagination) || {};
      return { items, page, totalPages: pg.last_visible_page || 1, totalResults: items.length, hasMore: !!pg.has_next_page };
    },
    search: ({ q, page = 1, limit = 20 }) => adapters.get('jikan').discover({ q, page, limit }),
    async getDetail(rawId) {
      const r = await doFetch(`${JIKAN_URL}/anime/${encodeURIComponent(rawId)}/full`);
      if (!r.ok) throw new Error(`Jikan HTTP ${r.status}`);
      const json = await r.json();
      const card = normalizeJikanCard(json && json.data);
      const epRes = await adapters.get('jikan').getSeasonEpisodes(rawId, 1);
      return { ...card, seasons: 1, episodesList: epRes.episodes };
    },
    async getSeasonEpisodes(rawId) {
      const r = await doFetch(`${JIKAN_URL}/anime/${encodeURIComponent(rawId)}/videos/episodes`);
      if (!r.ok) return { seasonNumber: 1, episodes: [] };
      const json = await r.json();
      return {
        seasonNumber: 1,
        episodes: ((json && json.data) || []).map((e, i) => ({
          episodeNumber: Number(e.mal_id) || i + 1,
          seasonNumber: 1,
          name: e.title || `Episode ${i + 1}`,
          stillUrl: (e.images && e.images.jpg && e.images.jpg.image_url) || '',
        })),
      };
    },
  });

  // 5. Kitsu Adapter (Keyless Anime DB with episode thumbnails)
  registerDb({
    id: 'kitsu',
    name: 'Kitsu',
    mediaTypes: ['anime'],
    isConfigured: () => true,
    async getHomeShelves({ limit = 20 } = {}) {
      return cached('kitsu:home', 15 * 60 * 1000, async () => {
        const r = await doFetch(`${KITSU_URL}/trending/anime?limit=${Math.min(20, limit)}`);
        if (!r.ok) return [];
        const json = await r.json();
        const items = ((json && json.data) || []).map(normalizeKitsuCard).filter(Boolean);
        return items.length ? [{ key: 'kitsu_trending', title: 'Trending on Kitsu', items }] : [];
      });
    },
    async discover({ page = 1, limit = 20, q = '' } = {}) {
      const off = (Math.max(1, Number(page) || 1) - 1) * limit;
      const url = q ? `${KITSU_URL}/anime?filter[text]=${encodeURIComponent(q)}&page[limit]=${limit}&page[offset]=${off}` : `${KITSU_URL}/anime?sort=-userCount&page[limit]=${limit}&page[offset]=${off}`;
      const r = await doFetch(url);
      if (!r.ok) return { items: [], page, totalPages: 1, totalResults: 0, hasMore: false };
      const json = await r.json();
      const items = ((json && json.data) || []).map(normalizeKitsuCard).filter(Boolean);
      return { items, page, totalPages: 10, totalResults: items.length, hasMore: items.length >= limit };
    },
    search: ({ q, page = 1, limit = 20 }) => adapters.get('kitsu').discover({ q, page, limit }),
    async getDetail(rawId) {
      const r = await doFetch(`${KITSU_URL}/anime/${encodeURIComponent(rawId)}`);
      if (!r.ok) throw new Error(`Kitsu HTTP ${r.status}`);
      const json = await r.json();
      const card = normalizeKitsuCard(json && json.data);
      const epRes = await adapters.get('kitsu').getSeasonEpisodes(rawId, 1);
      return { ...card, seasons: 1, episodesList: epRes.episodes };
    },
    async getSeasonEpisodes(rawId) {
      const r = await doFetch(`${KITSU_URL}/anime/${encodeURIComponent(rawId)}/episodes?page[limit]=20`);
      if (!r.ok) return { seasonNumber: 1, episodes: [] };
      const json = await r.json();
      return {
        seasonNumber: 1,
        episodes: ((json && json.data) || []).map((e, i) => {
          const a = e.attributes || {};
          return {
            episodeNumber: a.number || i + 1,
            seasonNumber: 1,
            name: a.canonicalTitle || `Episode ${a.number || i + 1}`,
            overview: stripHtml(a.synopsis),
            stillUrl: (a.thumbnail && (a.thumbnail.original || a.thumbnail.large)) || '',
          };
        }),
      };
    },
  });

  // ---------- Aggregated Multi-DB Operations ----------

  async function aggregateHomeShelves({ limit = 20, force = false } = {}) {
    const active = [...adapters.values()].filter((a) => a.isConfigured());
    const settled = await Promise.allSettled(active.map((a) => a.getHomeShelves({ limit, force })));
    const shelves = [];
    for (const r of settled) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        for (const sh of r.value) {
          if (sh && Array.isArray(sh.items) && sh.items.length) shelves.push(sh);
        }
      }
    }
    return shelves;
  }

  async function aggregateSearch({ q = '', source = 'auto', page = 1, limit = 20 } = {}) {
    const query = String(q || '').trim();
    if (!query) return { items: [], page: 1, totalPages: 1, totalResults: 0, hasMore: false };
    if (source !== 'auto' && adapters.has(source) && adapters.get(source).isConfigured()) {
      return adapters.get(source).search({ q: query, page, limit });
    }
    const active = [...adapters.values()].filter((a) => a.isConfigured());
    const settled = await Promise.allSettled(active.map((a) => a.search({ q: query, page, limit: 12 })));
    const combined = [];
    for (const r of settled) if (r.status === 'fulfilled' && r.value && Array.isArray(r.value.items)) combined.push(...r.value.items);
    const items = deduplicateCards(combined);
    return { items, page, totalPages: 1, totalResults: items.length, hasMore: false };
  }

  async function aggregateDiscover({ source = 'auto', type = 'movie', genre = '', sortBy = 'popular', page = 1, limit = 20, q = '' } = {}) {
    if (q) return aggregateSearch({ q, source, page, limit });
    if (source === 'anime') return adapters.get('anilist').discover({ type: 'all', genre, sortBy, page, limit });
    if (source !== 'auto' && adapters.has(source) && adapters.get(source).isConfigured()) {
      return adapters.get(source).discover({ type, genre, sortBy, page, limit });
    }
    const active = [...adapters.values()].filter((a) => a.isConfigured() && (a.mediaTypes.includes(type) || (type === 'tv' && a.mediaTypes.includes('anime'))));
    const settled = await Promise.allSettled(active.map((a) => a.discover({ type, genre, sortBy, page, limit: 12 })));
    const combined = [];
    let hasMore = false;
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value && Array.isArray(r.value.items)) {
        combined.push(...r.value.items);
        if (r.value.hasMore) hasMore = true;
      }
    }
    const items = deduplicateCards(combined);
    return { items, page, totalPages: hasMore ? page + 1 : page, totalResults: items.length, hasMore };
  }

  async function getDetail(type, id) {
    const parsed = parseContentId(id, type);
    const db = adapters.get(parsed.dbId) || (type === 'anime' ? adapters.get('anilist') : adapters.get('tmdb'));
    if (!db) throw new Error('No metadata DB adapter found for this item.');
    return db.getDetail(parsed.rawId, parsed.type || type);
  }

  async function getSeasonEpisodes(type, id, season = 1) {
    const parsed = parseContentId(id, type);
    const db = adapters.get(parsed.dbId) || (type === 'anime' ? adapters.get('anilist') : adapters.get('tmdb'));
    if (!db) return { seasonNumber: season, episodes: [] };
    return db.getSeasonEpisodes(parsed.rawId, season);
  }

  return {
    registerDb,
    listDbs,
    aggregateHomeShelves,
    aggregateSearch,
    aggregateDiscover,
    getDetail,
    getSeasonEpisodes,
  };
}

module.exports = {
  createDbTerminal,
  validateDbAdapter,
  deduplicateCards,
  parseContentId,
  normalizeTmdbCard,
  normalizeAniListCard,
  normalizeTvmazeCard,
  normalizeJikanCard,
  normalizeKitsuCard,
  TMDB_GENRE_IDS,
  TMDB_GENRE_NAMES,
};
