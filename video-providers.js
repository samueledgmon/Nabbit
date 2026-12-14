// Auto-loaded streaming provider definitions (FishyStream-compatible server IDs).
// Each provider builds embed/source URLs from TMDB / IMDb / AniList / MAL metadata.

const embedPaths = {
  movie: (id) => `/embed/movie/${id}`,
  tv: (id, s, e) => `/embed/tv/${id}/${s}/${e}`,
};
const plainPaths = {
  movie: (id) => `/movie/${id}`,
  tv: (id, s, e) => `/tv/${id}/${s}/${e}`,
};
const dubQuery = (prefix) => (id, _s, ep, dub) => `${prefix}/${id}/${ep}${dub ? '?dub=true' : ''}`;
const langSeg = (prefix) => (id, _s, ep, dub) => `${prefix}/${id}/${ep}/${dub ? 'dub' : 'sub'}`;

function donghuaPath(_id, season, ep, _dub, ctx) {
  const title = String((ctx && ctx.title) || '').trim();
  if (!title) return '/';
  const st = /season\s*\d+/i.test(title) || season <= 1 ? title : `${title} Season ${season}`;
  const slug = st.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `/${slug}-episode-${ep}-multiple-subtitles/`;
}

const PROVIDERS = [
  { key: '111movies', name: '111movies', category: 'other', idType: 'both', website: 'https://111movies.net', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: '2embed', name: '2Embed', category: 'other', idType: 'imdb', website: 'https://www.2embed.cc', referrerPolicy: 'no-referrer', animeIdType: 'anilist', dubSupport: true, movie: (id) => `/embed/${id}`, tv: (id, s, e) => `/embedtv/${id}&s=${s}&e=${e}`, anime: dubQuery('/embed/anime') },
  { key: 'aniembed', name: 'AniEmbed', category: 'other', idType: 'tmdb', website: 'https://aniembed.se', animeOnly: true, animeIdType: 'anilist', dubSupport: true, anime: (id, _s, ep, dub) => `/e/${id}/${ep}?lang=${dub ? 'dub' : 'sub'}` },
  { key: 'cinesrc', name: 'CineSrc', category: 'other', idType: 'tmdb', website: 'https://cinesrc.st', movie: (id) => `/embed/movie/${id}`, tv: (id, s, e) => `/embed/tv/${id}?s=${s}&e=${e}` },
  { key: 'cinezo', name: 'Cinezo', category: 'other', idType: 'tmdb', website: 'https://player.cinezo.live', animeIdType: 'anilist', dubSupport: true, ...embedPaths, anime: dubQuery('/embed/anime') },
  { key: 'donghuastream', name: 'DonghuaStream', category: 'other', idType: 'tmdb', website: 'https://donghuastream.org', animeOnly: true, animeIdType: 'anilist', anime: donghuaPath },
  { key: 'filmu', name: 'Filmu', category: 'primary_anime', idType: 'tmdb', website: 'https://embed.filmu.in', referrerPolicy: 'no-referrer', animeIdType: 'anilist', dubSupport: true, ...embedPaths, anime: dubQuery('/embed/anime') },
  { key: 'megavid', name: 'MegaVid', category: 'other', idType: 'tmdb', website: 'https://megavid.buzz', animeOnly: true, animeIdType: 'anilist', dubSupport: true, anime: (id, _s, ep, dub) => `/ani/${id}/${ep}/${dub ? 'dub' : 'sub'}/source?axsv=loli`, malAnime: (id, _s, ep, dub) => `/mal/${id}/${ep}/${dub ? 'dub' : 'sub'}/source?axsv=loli` },
  { key: 'megaplay', name: 'MegaPlay', category: 'primary_anime', idType: 'tmdb', website: 'https://megaplay.buzz', animeOnly: true, animeIdType: 'anilist', dubSupport: true, anime: langSeg('/stream/ani'), malAnime: langSeg('/stream/mal') },
  { key: 'zokoanime', name: 'ZokoAnime', category: 'other', idType: 'tmdb', website: 'https://zokoanime.video', animeOnly: true, animeIdType: 'same', dubSupport: true, malAnime: langSeg('/stream/mal') },
  { key: 'peachify', name: 'Peachify', category: 'primary', idType: 'tmdb', website: 'https://peachify.top', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'tryembed', name: 'TryEmbed', category: 'primary_anime', idType: 'tmdb', website: 'https://tryembed.us.cc', referrerPolicy: 'no-referrer', animeIdType: 'anilist', dubSupport: true, ...embedPaths, anime: langSeg('/embed/anime') },
  { key: 'vaplayer', name: 'Vaplayer', category: 'other', idType: 'both', website: 'https://vaplayer.ru', ...embedPaths },
  { key: 'vidcore', name: 'VidCore', category: 'primary', idType: 'both', website: 'https://vidcore.io', ...plainPaths },
  { key: 'vidbolt', name: 'VidBolt', category: 'other', idType: 'tmdb', website: 'https://vidbolt.xyz', animeIdType: 'anilist', dubSupport: true, ...plainPaths, anime: dubQuery('/anime') },
  { key: 'videasy', name: 'VidEasy', category: 'other', idType: 'tmdb', website: 'https://player.videasy.net', referrerPolicy: 'no-referrer', animeIdType: 'anilist', ...plainPaths, anime: (id, _s, ep) => `/anime/${id}/${ep}` },
  { key: 'vidfast', name: 'VidFast', category: 'other', idType: 'both', website: 'https://vidfast.pro', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: 'vidhawk', name: 'VidHawk', category: 'other', idType: 'tmdb', website: 'https://vidhawk.buzz', animeOnly: true, animeIdType: 'anilist', dubSupport: true, anime: langSeg('/embed/ani'), malAnime: langSeg('/embed/mal') },
  { key: 'vidlove', name: 'VidLove', category: 'other', idType: 'tmdb', website: 'https://player.vidlove.cc', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidy', name: 'Vidy', category: 'other', idType: 'tmdb', website: 'https://www.vidy.st', animeIdType: 'anilist', dubSupport: true, ...plainPaths, anime: dubQuery('/anime') },
  { key: 'vidlux', name: 'VidLux', category: 'other', idType: 'tmdb', website: 'https://vidlux.xyz', ...embedPaths },
  { key: 'vidnest', name: 'VidNest', category: 'other', idType: 'tmdb', website: 'https://vidnest.fun', referrerPolicy: 'no-referrer', animeIdType: 'anilist', dubSupport: true, ...plainPaths, anime: langSeg('/anime') },
  { key: 'vidrock', name: 'VidRock', category: 'other', idType: 'both', website: 'https://vidrock.to', referrerPolicy: 'strict-origin-when-cross-origin', animeIdType: 'anilist', dubSupport: true, ...embedPaths, anime: dubQuery('/embed/anime') },
  { key: 'vidsrc', name: 'VidSrc', category: 'other', idType: 'both', website: 'https://vidsrc.to', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidsrcpro', name: 'VidSrc Pro', category: 'other', idType: 'both', website: 'https://vidsrc.mov', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidup', name: 'VidUp', category: 'other', idType: 'tmdb', website: 'https://vidup.to', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: 'vidzee', name: 'VidZee', category: 'other', idType: 'tmdb', website: 'https://player.vidzee.wtf', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidzen', name: 'VidZen', category: 'primary', idType: 'tmdb', website: 'https://vidzen.fun', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: 'vixsrc', name: 'VixSrc', category: 'other', idType: 'both', website: 'https://vixsrc.to', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: 'zxcstream', name: 'ZXCStream', category: 'other', idType: 'tmdb', website: 'https://zxcstream.xyz', referrerPolicy: 'no-referrer', movie: (id) => `/player/movie/${id}`, tv: (id, s, e) => `/player/tv/${id}/${s}/${e}` },
  // Extended open/public embed repositories
  { key: 'vidlink', name: 'VidLink', category: 'primary', idType: 'tmdb', website: 'https://vidlink.pro', referrerPolicy: 'no-referrer', ...plainPaths },
  { key: 'embedsu', name: 'Embed.su', category: 'other', idType: 'tmdb', website: 'https://embed.su', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'autoembed', name: 'AutoEmbed', category: 'other', idType: 'tmdb', website: 'https://player.autoembed.cc', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidsrcxyz', name: 'VidSrc.xyz', category: 'other', idType: 'both', website: 'https://vidsrc.xyz', referrerPolicy: 'no-referrer', ...embedPaths },
  { key: 'vidsrcme', name: 'VidSrc.me', category: 'other', idType: 'tmdb', website: 'https://vidsrc.me', referrerPolicy: 'no-referrer', movie: (id) => `/embed/movie?tmdb=${id}`, tv: (id, s, e) => `/embed/tv?tmdb=${id}&season=${s}&episode=${e}` },
  { key: 'moviesapi', name: 'MoviesAPI', category: 'other', idType: 'tmdb', website: 'https://moviesapi.club', referrerPolicy: 'no-referrer', movie: (id) => `/movie/${id}`, tv: (id, s, e) => `/tv/${id}-${s}-${e}` },
  { key: 'smashystream', name: 'SmashyStream', category: 'other', idType: 'tmdb', website: 'https://player.smashy.stream', referrerPolicy: 'no-referrer', movie: (id) => `/movie/${id}`, tv: (id, s, e) => `/tv/${id}?s=${s}&e=${e}` },
  { key: 'nontongo', name: 'NontonGo', category: 'other', idType: 'tmdb', website: 'https://www.nontongo.win', referrerPolicy: 'no-referrer', ...embedPaths },
];

const BY_KEY = new Map(PROVIDERS.map((p) => [p.key, p]));

function mediaTypesOf(p) {
  if (p.animeOnly) return ['anime'];
  return p.anime || p.malAnime ? ['movie', 'tv', 'anime'] : ['movie', 'tv'];
}

function asPluginManifests() {
  return PROVIDERS.map((p) => ({
    id: p.key,
    name: p.name,
    version: '1.0.0',
    category: p.category,
    capabilities: ['sources'],
    mediaTypes: mediaTypesOf(p),
    endpoint: p.website,
    builtin: true,
    registeredAt: 0,
    lastSeenAt: 0,
  }));
}

function buildSource(key, params = {}) {
  const p = BY_KEY.get(String(key || '').toLowerCase());
  if (!p) return null;
  const type = String(params.type || 'movie').toLowerCase();
  const season = Math.max(1, Number(params.season) || 1);
  const episode = Math.max(1, Number(params.episode) || 1);
  const dub = params.dub === true || params.dub === 'true' || params.dub === '1';

  let rel = '';
  if (type === 'anime' || params.anilistId || params.malId) {
    if (params.malId && p.malAnime) rel = p.malAnime(params.malId, season, episode, dub, params);
    else if (params.anilistId && p.anime) rel = p.anime(params.anilistId, season, episode, dub, params);
    else if (p.animeOnly && p.anime && params.tmdbId) rel = p.anime(params.tmdbId, season, episode, dub, params);
  }
  if (!rel && !p.animeOnly) {
    const id = p.idType === 'imdb' ? params.imdbId : p.idType === 'both' ? (params.tmdbId || params.imdbId) : params.tmdbId;
    if (id) {
      if (type === 'tv' && p.tv) rel = p.tv(id, season, episode);
      else if (type !== 'tv' && p.movie) rel = p.movie(id);
    }
  }
  if (!rel) return null;

  return {
    pluginId: p.key,
    pluginName: p.name,
    key: p.key,
    name: p.name,
    url: `${p.website}${rel}`,
    referrerPolicy: p.referrerPolicy || 'no-referrer-when-downgrade',
    server: p.category,
    quality: 'Auto',
    language: dub ? 'dub' : 'sub',
  };
}

module.exports = { PROVIDERS, asPluginManifests, buildSource };
