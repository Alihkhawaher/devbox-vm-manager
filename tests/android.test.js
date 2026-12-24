'use strict';
/*
 * lib/android.js against a stand-in for android-runner (a small script run by
 * node): what the page gets, which commands run, and which input never
 * reaches the program. Nothing here starts a phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const config = require('../lib/config');
const { CFG } = config;
const st = require('../lib/state');
const tasks = require('../lib/tasks');
const android = require('../lib/android');
const { createServer } = require('../lib/http');
const { useTempRoot, resetConfig, rm, request } = require('./helpers');

const windows = { skip: process.platform === 'win32' ? false : 'android-runner is a Windows program' };

// Answers like the real program; keeps its state and the commands it got in its folder.
const STAND_IN = `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), f = (n) => path.join(__dirname, n);
const on = () => fs.existsSync(f('on'));
if (args[0] !== 'status' && args[1] !== '--known') fs.appendFileSync(f('commands.txt'), args.join(' ') + '\\n');
const apps = [{ package: 'com.example.clock', label: 'Clock', version: '1.2', system: false, shortcut: fs.existsSync(f('link')), icon: 'data:image/png;base64,AAAA' },
  { package: 'com.android.settings', label: 'Settings', version: '14', system: true, shortcut: false, icon: 'data:image/png;base64,BBBB' }];
if (args[0] === 'status') console.log(JSON.stringify({ running: on(), booted: on(), port: 1 }));
else if (args[0] === 'apps') console.log(JSON.stringify(apps));
else if (args[0] === 'shortcut') { if (args[2]) fs.rmSync(f('link')); else fs.writeFileSync(f('link'), ''); }
else if (args[0] === 'stop') fs.rmSync(f('on'), { force: true });
else if (args[0] === 'launch' && args[1] === 'com.example.broken') { console.log('one'); console.error('the app has no window'); process.exit(1); }
else { fs.writeFileSync(f('on'), ''); console.error('phone: prepared'); console.log('ok'); }
`;

async function withPhone(fn) {
  const root = useTempRoot('android');
  tasks._reset();
  st.loadState();
  const script = path.join(root, 'stand-in.js');
  fs.writeFileSync(script, STAND_IN.replace(/\\\\n/g, '\\n'));
  CFG.androidRunner = process.execPath;
  android._before([script]);
  const token = config.ensureToken();
  const server = createServer({ token: token });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const headers = { 'X-DevBox-Token': token, 'Content-Type': 'application/json' };
  const s = {
    root: root,
    get: async (p) => (await request(port, { path: p, headers: headers })),
    post: async (p, body) => (await request(port, { method: 'POST', path: p, headers: headers, body: JSON.stringify(body) })),
    commands: () => { try { return fs.readFileSync(path.join(root, 'commands.txt'), 'utf8').trim().split('\n'); } catch (e) { return []; } },
    async done(r) {
      assert.equal(r.status, 202, r.body);
      for (;;) {
        const t = tasks.get(r.json.task.id);
        if (t.status !== 'running') return t;
        await new Promise((x) => setTimeout(x, 20));
      }
    },
  };
  try { await fn(s); } finally {
    await new Promise((r) => server.close(r));
    android._before([]);
    tasks._reset();
    resetConfig();
    rm(root);
  }
}

test('the page gets the state and the apps, and the icons only once', windows, () => withPhone(async (s) => {
  const a = (await s.get('/api/android')).json;
  assert.deepEqual([a.available, a.running, a.booted], [true, false, false]);
  assert.deepEqual(a.apps.map((x) => x.label), ['Clock', 'Settings']);
  const b = (await s.get('/api/android?apps=' + a.appsKey)).json;
  assert.equal(b.apps, null, 'the same list is not sent again');
  assert.equal((await s.post('/api/android/shortcut', { package: 'com.example.clock' })).json.shortcut, true);
  const c = (await s.get('/api/android?apps=' + a.appsKey)).json;
  assert.equal(c.apps[0].shortcut, true, 'a changed list is');
  assert.equal((await s.post('/api/android/shortcut', { package: 'com.example.clock', remove: true })).json.shortcut, false);
  assert.deepEqual(s.commands(), ['shortcut com.example.clock', 'shortcut com.example.clock --remove']);
}));

test('open, install, uninstall and switch off run as tasks', windows, () => withPhone(async (s) => {
  const t = await s.done(await s.post('/api/android/open', { package: 'com.example.clock' }));
  assert.deepEqual([t.status, t.kind], ['done', 'android-open']);
  assert.match(JSON.stringify(t), /prepared/, 'what the program says is in the log');
  const apk = path.join(s.root, 'My app.APK');
  fs.writeFileSync(apk, 'x');
  assert.equal((await s.done(await s.post('/api/android/install', { file: '"' + apk + '"' }))).title, 'Install My app.APK');
  assert.equal((await s.done(await s.post('/api/android/uninstall', { package: 'com.example.clock' }))).status, 'done');
  assert.equal((await s.get('/api/android')).json.booted, true);
  assert.equal((await s.done(await s.post('/api/android/stop', {}))).status, 'done');
  assert.equal((await s.get('/api/android')).json.running, false);
  assert.deepEqual(s.commands(), ['launch com.example.clock', 'open ' + apk, 'uninstall com.example.clock', 'stop']);
  const bad = await s.done(await s.post('/api/android/open', { package: 'com.example.broken' }));
  assert.deepEqual([bad.status, bad.error], ['error', 'the app has no window']);
}));

test('showing the phone keeps the app list with its icons out of the log', windows, () => withPhone(async (s) => {
  const t = await s.done(await s.post('/api/android/start', {}));
  assert.equal(t.status, 'done');
  assert.doesNotMatch(JSON.stringify(t), /base64/);
  assert.deepEqual(s.commands(), ['ready', 'apps']);
}));

test('the program is found by its own path, in its folder, in data and among the builds', windows, () => withPhone(async (s) => {
  const put = (...p) => {
    const f = path.join(s.root, 'runner', ...p, 'sarvadrishti.exe');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    return f;
  };
  CFG.androidRunner = path.join(s.root, 'runner');
  assert.equal(android.find(), null);
  const quick = put('target', 'quick');
  assert.equal(android.find(), quick);
  const release = put('target', 'release');
  fs.utimesSync(quick, 1000, 1000);
  assert.equal(android.find(), release, 'the newest build');
  assert.equal(android.find(), release);
  const daily = put('data');
  assert.equal(android.find(), daily, 'the installed one comes first');
  CFG.androidRunner = path.dirname(daily);
  assert.equal(android.find(), daily);
  CFG.androidRunner = quick;
  assert.equal(android.find(), quick);
}));

test('bad input is refused before anything runs', windows, () => withPhone(async (s) => {
  for (const p of [undefined, '', 'clock', '--remove', 'com.example.a b', 'com.example;x', '../com.x', 5]) {
    for (const r of ['open', 'uninstall', 'shortcut']) assert.equal((await s.post('/api/android/' + r, { package: p })).status, 400, r + ' ' + p);
  }
  const text = path.join(s.root, 'a.txt');
  fs.writeFileSync(text, 'x');
  for (const f of [undefined, '', text, 'a.apk', path.join(s.root, 'none.apk'), '\\\\server\\share\\a.apk', '//server/share/a.apk']) {
    assert.equal((await s.post('/api/android/install', { file: f })).status, 400, String(f));
  }
  assert.deepEqual(s.commands(), []);
}));

test('without android-runner the page is told so', windows, () => withPhone(async (s) => {
  CFG.androidRunner = path.join(s.root, 'nowhere');
  const a = (await s.get('/api/android')).json;
  assert.equal(a.available, false);
  assert.match(a.reason, /nowhere/);
  assert.equal((await s.post('/api/android/open', { package: 'com.example.clock' })).status, 404);
}));
