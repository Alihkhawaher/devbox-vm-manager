'use strict';
/*
 * Android apps (optional): a page for android-runner, a separate program that
 * runs an Android phone on this PC and shows each app in a window of its own.
 * The manager only runs that program's commands; the phone, its data and its
 * windows belong to android-runner and stay when the manager closes. Without
 * it the GUI shows no Android card.
 *
 * Found through config.json "androidRunner" (its folder or program), else in
 * the folder "android-runner" beside this application: data\, then the newest
 * build. Windows only.
 *
 * Commands used: status | apps [--known] | launch <package> | open <file.apk>
 * | uninstall <package> | shortcut <package> [--remove] | ready | stop.
 * "status" and "apps" print JSON; every other one says in its last line of
 * output what went wrong.
 *
 *   GET  /api/android                    -> {available, reason?, running,
 *        booted, apps: [{package, label, version, system, shortcut, icon
 *        (data: URI)}], appsKey}         the list is what the phone said last
 *   GET  /api/android?apps=<appsKey>     the same, but apps: null when the
 *        list has not changed (it carries the icons, some 0.5 MB)
 *   POST /api/android/shortcut {package, remove?} -> {package, shortcut}
 *   POST /api/android/start | stop                  -> task
 *   POST /api/android/open {package}                -> task
 *   POST /api/android/install {file}                -> task
 *   POST /api/android/uninstall {package}           -> task
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { CFG } = require('./config');
const { run, badRequest, conflict, notFound } = require('./util');
const { taskRoute } = require('./route');

const EXE = 'sarvadrishti.exe';
// The same rule as android-runner's: letters, digits and _ in parts joined by dots.
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch (e) { return 0; } };

// The program, or null.
function find() {
  const home = CFG.androidRunner || path.join(CFG.appDir, '..', 'android-runner');
  if (home.toLowerCase().endsWith('.exe')) return isFile(home) ? home : null;
  const ready = [path.join(home, EXE), path.join(home, 'data', EXE)].find(isFile);
  if (ready) return ready;
  return ['release', 'quick'].map((b) => path.join(home, 'target', b, EXE)).filter(isFile)
    .sort((a, b) => mtime(b) - mtime(a))[0] || null;
}

// For tests: arguments before every command (the program is node, the first one a script).
let before = [];

function program() {
  const p = find();
  if (!p) throw notFound('android-runner is not on this PC' + (CFG.androidRunner ? ': ' + CFG.androidRunner + ' (config.json "androidRunner")' : ''));
  return p;
}

const lastLine = (s) => String(s || '').trim().split(/\r?\n/).pop() || '';

async function ask(args) {
  const r = await run(program(), before.concat(args), { timeout: 60000 });
  if (r.code !== 0) throw conflict(lastLine(r.stderr) || 'android-runner did not answer', 'ANDROID');
  return r.stdout;
}

// Several pages may poll: one question to the program at a time.
let asking = null;
let list = { key: null, apps: [] };

async function look() {
  const status = JSON.parse(await ask(['status']));
  try {
    const text = await ask(['apps', '--known']);
    const key = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
    if (key !== list.key) list = { key: key, apps: JSON.parse(text) };
  } catch (e) {
    list = { key: 'none', apps: [] }; // a phone that has never been on
  }
  return { available: true, running: !!status.running, booted: !!status.booted };
}

async function getAndroid(c) {
  const exe = process.platform === 'win32' ? find() : null;
  if (!exe) return { available: false, reason: CFG.androidRunner ? 'not found: ' + CFG.androidRunner : null };
  if (!asking) asking = look().finally(() => { asking = null; });
  const s = await asking;
  return Object.assign({}, s, { appsKey: list.key, apps: c.q('apps') === list.key ? null : list.apps });
}

// Runs a command as a task: each line it prints becomes a line of the task's log.
function follow(t, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program(), before.concat(args), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    const hear = (stream) => {
      let rest = '';
      stream.setEncoding('utf8');
      const line = (l) => { if (l.trim()) { said = l.trim(); t.log(said); } };
      stream.on('data', (d) => {
        const lines = (rest + d).split(/\r?\n/);
        rest = lines.pop();
        lines.forEach(line);
      });
      stream.on('end', () => line(rest));
    };
    hear(child.stdout);
    hear(child.stderr);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(said) : reject(new Error(said || 'android-runner ended with code ' + code))));
  });
}

function thePackage(body) {
  const p = body && body.package;
  if (typeof p !== 'string' || p.length > 200 || !PACKAGE.test(p)) throw badRequest('package must be the name of an Android package, such as com.example.app');
  program();
  return { package: p, label: (list.apps.find((a) => a.package === p) || {}).label || p };
}

function theFile(body) {
  const f = body && typeof body.file === 'string' ? body.file.trim().replace(/^"(.*)"$/, '$1') : '';
  if (!/\.apk$/i.test(f)) throw badRequest('file must be the full path of an .apk file on this PC');
  // the last test: \\server\share would send this PC's sign-in to that server
  if (!path.isAbsolute(f) || /^[\\/]{2}/.test(f)) throw badRequest('file must be a full path on a drive of this PC, such as D:\\Downloads\\app.apk');
  if (!isFile(f)) throw badRequest('no such file: ' + f);
  program();
  return { file: f };
}

const nothing = () => { program(); return {}; };

// Starting Android takes one to two minutes; everything that needs it waits for it.
const wake = async (t) => {
  const s = JSON.parse(await ask(['status']));
  t.step(s.booted ? 'Android is on' : 'Starting Android (one to two minutes)');
};

function task(name, title, validate, runIt) {
  return taskRoute({ path: '/api/android/' + name, kind: 'android-' + name, title: title, locks: () => ['android'], vm: () => null, validate: validate, run: runIt });
}

const ROUTES = [
  { method: 'GET', path: '/api/android', handler: getAndroid },
  { method: 'POST', path: '/api/android/shortcut', handler: async (c) => {
    const a = thePackage(c.body);
    const remove = c.body.remove === true;
    await ask(['shortcut', a.package].concat(remove ? ['--remove'] : []));
    return { package: a.package, shortcut: !remove };
  } },
  task('start', () => 'Show the Android phone', nothing, async (t) => { await wake(t); await follow(t, ['ready']); await ask(['apps']).catch(() => {}); }),
  task('stop', () => 'Switch the Android phone off', nothing, async (t) => {
    await follow(t, ['stop']);
    t.step('Android is shutting down');
    for (let i = 0; i < 90; i++) {
      if (!JSON.parse(await ask(['status'])).running) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Android is still on after 90 seconds');
  }),
  task('open', (a) => 'Open ' + a.label, thePackage, async (t, a) => { await wake(t); await follow(t, ['launch', a.package]); }),
  task('install', (a) => 'Install ' + path.basename(a.file), theFile, async (t, a) => { await wake(t); await follow(t, ['open', a.file]); }),
  task('uninstall', (a) => 'Uninstall ' + a.label, thePackage, async (t, a) => { await wake(t); await follow(t, ['uninstall', a.package]); }),
];

module.exports = { ROUTES, find, _before: (a) => { before = a; } };
