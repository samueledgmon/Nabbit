// Every IPC channel is handled once (Electron throws at start-up on a second handler), and the preload
// bridge has each name once (a second one quietly replaces the first).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// main.js and the parts split out of it (they register on the same ipcMain)
const MAIN = ['main.js', 'video-main.js', 'youtube-home.js', 'video-api.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
test('main.js: one handler per channel', () => {
  const s = MAIN;
  const seen = new Map();
  for (const m of s.matchAll(/ipcMain\.(handle|on)\('([^']+)'/g)) { const k = `${m[1]} ${m[2]}`; seen.set(k, (seen.get(k) || 0) + 1); }
  const twice = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
  assert.deepStrictEqual(twice, []);
});
test('preload.js: each name once', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const names = [...s.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepStrictEqual(twice, []);
});
test('every channel the window asks for has a handler', () => {
  const pre = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const handled = new Set([...MAIN.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]));
  const asked = [...new Set([...pre.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]))];
  assert.deepStrictEqual(asked.filter((c) => !handled.has(c)), []);
});
