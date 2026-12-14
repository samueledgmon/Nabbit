const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const vapi = require('../video-api.js');
const videoDb = require('../video-db.js');

test('selectFreshRecommendations rotates fresh picks and resets cycle when exhausted', () => {
  const items = [{ _id: 'a' }, { _id: 'b' }, { _id: 'c' }, { _id: 'd' }];
  const r1 = vapi.selectFreshRecommendations(items, 2, [], (x) => x._id, 42);
  assert.strictEqual(r1.items.length, 2);
  assert.strictEqual(r1.recentKeys.length, 2);

  const r2 = vapi.selectFreshRecommendations(items, 2, r1.recentKeys, (x) => x._id, 43);
  assert.strictEqual(r2.items.length, 2);
  const overlap = r2.items.filter((x) => r1.items.some((y) => y._id === x._id));
  assert.strictEqual(overlap.length, 0);

  // When fewer than limit fresh items remain, starts a new cycle
  const r3 = vapi.selectFreshRecommendations(items, 2, r2.recentKeys, (x) => x._id, 44);
  assert.strictEqual(r3.items.length, 2);
  assert.strictEqual(r3.recentKeys.length, 2);
});

test('scoreRecommendationCandidates weights matching genres and excludes seen/dismissed ids', () => {
  const candidates = [
    { _id: 'tmdb:movie:1', type: 'movie', genre: ['Sci-Fi', 'Thriller'], voteAverage: 7.5 },
    { _id: 'tmdb:movie:2', type: 'movie', genre: ['Comedy'], voteAverage: 8.9 },
    { _id: 'tmdb:movie:3', type: 'movie', genre: ['Sci-Fi'], voteAverage: 6.0 },
  ];
  const scored = vapi.scoreRecommendationCandidates(candidates, {
    genreWeights: { 'sci-fi': 5 },
    typeWeights: { movie: 1 },
    excludeIds: new Set(['tmdb:movie:3']),
  });
  assert.strictEqual(scored.length, 2);
  assert.strictEqual(scored[0]._id, 'tmdb:movie:1');
  assert.strictEqual(scored[1]._id, 'tmdb:movie:2');
});

test('normalizeTmdbCard and normalizeAniListCard produce ContentCard shapes', () => {
  const tmdb = vapi.normalizeTmdbCard({
    id: 550,
    title: 'Fight Club',
    release_date: '1999-10-15',
    genre_ids: [18, 53],
    vote_average: 8.43,
    poster_path: '/p.jpg',
    backdrop_path: '/b.jpg',
    overview: 'Soap.',
  }, 'movie');
  assert.strictEqual(tmdb._id, 'tmdb:movie:550');
  assert.strictEqual(tmdb.year, 1999);
  assert.deepStrictEqual(tmdb.genre, ['Drama', 'Thriller']);
  assert.strictEqual(tmdb.posterUrl, 'https://image.tmdb.org/t/p/w500/p.jpg');

  const ani = vapi.normalizeAniListCard({
    id: 1,
    format: 'TV',
    status: 'FINISHED',
    episodes: 26,
    seasonYear: 1998,
    averageScore: 86,
    genres: ['Action', 'Sci-Fi'],
    title: { english: 'Cowboy Bebop', romaji: 'Cowboy Bebop' },
    coverImage: { extraLarge: 'https://img/cb.jpg' },
  });
  assert.strictEqual(ani._id, 'anilist:tv:1');
  assert.strictEqual(ani.isAnime, true);
  assert.strictEqual(ani.voteAverage, 8.6);
  assert.strictEqual(ani.totalEpisodes, 26);
});

test('validatePluginManifest enforces valid id, http(s) endpoint, and capabilities', () => {
  assert.throws(() => vapi.validatePluginManifest({ id: 'bad id!', endpoint: 'http://127.0.0.1:9000' }));
  assert.throws(() => vapi.validatePluginManifest({ id: 'ok-id', endpoint: 'ftp://127.0.0.1:9000' }));
  const m = vapi.validatePluginManifest({
    id: 'test-plugin',
    name: 'Test Plugin',
    endpoint: 'http://127.0.0.1:9000/',
    capabilities: ['sources', 'resolve'],
    mediaTypes: ['movie', 'tv'],
  });
  assert.strictEqual(m.id, 'test-plugin');
  assert.strictEqual(m.endpoint, 'http://127.0.0.1:9000');
  assert.deepStrictEqual(m.capabilities, ['sources', 'resolve']);
});

test('HTTP /api/* router, viewer state, and plugin connection endpoints work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nabbit-vapi-'));

  // Mock external streaming plugin server
  const pluginSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (u.pathname === '/sources') {
      res.end(JSON.stringify({
        sources: [{ key: 'p1', name: 'Test Server 1', url: 'https://plugin.local/embed/123', server: 'alpha', quality: '1080p' }],
      }));
      return;
    }
    if (u.pathname === '/scrape') {
      res.end(JSON.stringify({
        name: 'Test Server 1',
        sourceKey: 'p1',
        streamUrl: 'https://cdn.example.com/stream.m3u8',
        mediaType: 'hls',
        tracks: [],
      }));
      return;
    }
    if (u.pathname === '/scrape/auto') {
      res.end(JSON.stringify({ streamUrl: 'https://cdn.example.com/auto.m3u8', mediaType: 'hls' }));
      return;
    }
    if (u.pathname === '/subtitles') {
      res.end(JSON.stringify({ subtitles: [{ lang: 'en', url: 'https://cdn.example.com/en.vtt' }] }));
      return;
    }
    res.end('{}');
  });
  await new Promise((r) => pluginSrv.listen(0, '127.0.0.1', r));
  const pluginPort = pluginSrv.address().port;

  // Mock AniList GraphQL response via net.fetch
  const mockNet = {
    fetch: async (url, opts) => {
      if (String(url).includes('graphql.anilist.co')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              Page: {
                pageInfo: { currentPage: 1, hasNextPage: false, total: 1, lastPage: 1 },
                media: [{
                  id: 99,
                  format: 'TV',
                  status: 'RELEASING',
                  episodes: 12,
                  seasonYear: 2026,
                  averageScore: 88,
                  genres: ['Action', 'Sci-Fi'],
                  title: { english: 'Mock Anime' },
                  coverImage: { extraLarge: 'https://img/mock.jpg' },
                }],
              },
            },
          }),
        };
      }
      if (String(url).startsWith('https://111movies.net') || String(url).startsWith('https://plugin.local')) {
        return { ok: true, status: 200 };
      }
      if (String(url).includes('vidnest.fun')) {
        return { ok: false, status: 404 };
      }
      if (String(url).includes('127.0.0.1') || String(url).includes('localhost')) {
        return globalThis.fetch(url, opts);
      }
      return { ok: false, status: 404 };
    },
  };

  let apiPort = 0;
  const backend = vapi.setup({
    app: { getPath: () => tmpDir },
    net: mockNet,
    getServerInfo: () => ({ port: apiPort, baseUrl: `http://127.0.0.1:${apiPort}` }),
  });

  const apiSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await backend.handleHttp(req, res, u)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => apiSrv.listen(0, '127.0.0.1', r));
  apiPort = apiSrv.address().port;
  const base = `http://127.0.0.1:${apiPort}`;

  try {
    // 1. Health & Home
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.strictEqual(health.ok, true);

    const home = await (await fetch(`${base}/api/home`)).json();
    assert.ok(Array.isArray(home.featured));
    assert.ok(Array.isArray(home.shelves));
    assert.strictEqual(home.pluginsCount, 38);

    // 2. Bookmarks & Progress (Continue Watching + Recommendation Seeds)
    const bm = await (await fetch(`${base}/api/state/bookmarks/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ _id: 'tmdb:movie:550', title: 'Fight Club', type: 'movie', genre: ['Drama'] }),
    })).json();
    assert.strictEqual(bm.bookmarked, true);

    await fetch(`${base}/api/state/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentId: 'tmdb:movie:603', title: 'The Matrix', type: 'movie', positionSeconds: 120, durationSeconds: 7200 }),
    });
    const cw = await (await fetch(`${base}/api/state/continue-watching`)).json();
    assert.strictEqual(cw.items.length, 1);
    assert.strictEqual(cw.items[0].contentId, 'tmdb:movie:603');

    // 3. Auto-loaded providers are concurrently probed: only actively serving plugins (200) are returned; 404s are excluded
    const builtinSrc = await (await fetch(`${base}/api/sources?type=movie&tmdbId=550`)).json();
    assert.ok(builtinSrc.pluginsConnected >= 20);
    assert.ok(builtinSrc.checkedCount >= 2);
    assert.ok(builtinSrc.sources.some((s) => s.pluginId === '111movies' && s.url === 'https://111movies.net/movie/550' && s.available === true));
    assert.ok(!builtinSrc.sources.some((s) => s.pluginId === 'vidnest'));

    // 4. Register external streaming plugin -> query sources, scrape, auto-scrape, subtitles -> disconnect
    const reg = await (await fetch(`${base}/api/plugins/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'ext-stream',
        name: 'External Streamer',
        endpoint: `http://127.0.0.1:${pluginPort}`,
        capabilities: ['sources', 'resolve', 'subtitles'],
        mediaTypes: ['movie', 'tv'],
      }),
    })).json();
    assert.strictEqual(reg.plugin.id, 'ext-stream');

    const sources = await (await fetch(`${base}/api/sources?type=movie&tmdbId=550&title=Fight%20Club`)).json();
    assert.ok(sources.pluginsConnected >= 21);
    assert.strictEqual(sources.sources[0].pluginId, 'ext-stream');

    const scraped = await (await fetch(`${base}/api/scrape?url=${encodeURIComponent(sources.sources[0].url)}&pluginId=ext-stream`)).json();
    assert.strictEqual(scraped.streamUrl, 'https://cdn.example.com/stream.m3u8');

    const autoScraped = await (await fetch(`${base}/api/scrape/auto`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: [sources.sources[0].url] }),
    })).json();
    assert.strictEqual(autoScraped.streamUrl, 'https://cdn.example.com/auto.m3u8');

    const subs = await (await fetch(`${base}/api/subtitles?imdbId=tt0137523`)).json();
    assert.strictEqual(subs.subtitles.length, 1);

    const del = await (await fetch(`${base}/api/plugins/ext-stream`, { method: 'DELETE' })).json();
    assert.strictEqual(del.removed, true);

    // 5. Internal Nabbit provider rating system & preferences
    assert.ok(vapi.computeProviderScore({ ok: 10, fail: 0, avgMs: 200 }, true) > vapi.computeProviderScore({ ok: 1, fail: 5, avgMs: 3000 }, false));
    const rated = await (await fetch(`${base}/api/providers/rate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'vidlink', ok: true, latencyMs: 180 }),
    })).json();
    assert.strictEqual(rated.ok, 1);

    const prefs = await (await fetch(`${base}/api/providers/prefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferId: 'vidlink', blockId: '111movies' }),
    })).json();
    assert.ok(prefs.preferred.includes('vidlink'));
    assert.ok(prefs.blocked.includes('111movies'));

    const afterBlock = await (await fetch(`${base}/api/sources?type=movie&tmdbId=550`)).json();
    assert.ok(!afterBlock.sources.some((s) => s.pluginId === '111movies'));

    // 6. Universal Multi-DB Terminal (/api/dbs, validation, deduplication)
    const dbs = await (await fetch(`${base}/api/dbs`)).json();
    assert.ok(Array.isArray(dbs.dbs));
    for (const id of ['tmdb', 'anilist', 'tvmaze', 'jikan', 'kitsu']) {
      assert.ok(dbs.dbs.some((d) => d.id === id));
    }
    assert.throws(() => videoDb.validateDbAdapter({ id: 'bad', name: 'Bad', mediaTypes: ['tv'] }));
    const deduped = videoDb.deduplicateCards([
      { _id: 'tvmaze:tv:1', title: 'Cowboy Bebop', type: 'tv', year: 1998, imdbId: 'tt0213338', posterUrl: '' },
      { _id: 'anilist:tv:1', title: 'Cowboy Bebop', type: 'tv', year: 1998, anilistId: '1', posterUrl: 'https://img/cb.jpg' },
    ]);
    assert.strictEqual(deduped.length, 1);
    assert.strictEqual(deduped[0].imdbId, 'tt0213338');
    assert.strictEqual(deduped[0].anilistId, '1');
    assert.strictEqual(deduped[0].posterUrl, 'https://img/cb.jpg');
  } finally {
    apiSrv.close();
    pluginSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
