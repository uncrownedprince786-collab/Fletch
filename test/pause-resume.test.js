'use strict';
// The pause button, in the places it used to do nothing.
//
// Every case here was a real report: the download was paused, the row said
// Paused, Resume was pressed, and nothing happened. Three separate causes,
// all of them invisible from the UI:
//
//   1. "Pause all" is a setting rather than a state on each download, and it
//      sat in front of the queue gate. Resuming one item put it back in the
//      queue, where the gate refused it forever.
//   2. A task is not always holding a downloader — it may be waiting on a
//      probe, or between the two tracks of a merge. Pause looked for one,
//      found none, and returned.
//   3. The run that had just stopped deleted the live entry by task id in its
//      cleanup, which on a quick resume deleted the *new* run's downloader.
//      The task then ran with nothing listening to its pause button.
//
// Plus the plain case that has to keep working: pause mid-flight, resume, and
// get the same bytes the server has.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');

const { DownloadManager } = require('../src/main/engine/manager.js');
const { JsonStore } = require('../src/main/store.js');
const { Binaries } = require('../src/main/engine/binaries.js');

let pass = 0;
let fail = 0;
function ok(name, extra) { pass++; process.stdout.write(`PASS  ${name}${extra ? ` (${extra})` : ''}\n`); }
function bad(name, why) { fail++; process.stdout.write(`FAIL  ${name}: ${why}\n`); }
function check(cond, name, why, extra) { cond ? ok(name, extra) : bad(name, why); }

const BODY = crypto.randomBytes(6 * 1024 * 1024);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Deliberately unhurried, and honest about byte ranges: a download has to
// still be running when the test presses pause, and has to be resumable.
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url !== '/big.bin') { res.writeHead(404).end(); return; }

  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const total = BODY.length;
  const start = m ? Number(m[1]) : 0;
  const end = m && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
  };
  if (m) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  res.writeHead(m ? 206 : 200, headers);

  let pos = start;
  const tick = () => {
    if (res.destroyed) return;
    if (pos > end) return res.end();
    const n = Math.min(32 * 1024, end - pos + 1);
    res.write(BODY.subarray(pos, pos + n));
    pos += n;
    setTimeout(tick, 25);
  };
  tick();
});

function makeManager(root, overrides = {}) {
  const settings = new JsonStore(path.join(root, 'settings.json'), {
    downloadDir: path.join(root, 'out'),
    connections: 4,
    maxConcurrent: 4,
    sortIntoCategories: false,
    autoHelpers: false,
    ...overrides,
  });
  const store = new JsonStore(path.join(root, 'downloads.json'), { tasks: [] });
  return new DownloadManager({
    store,
    settings,
    binaries: new Binaries(path.join(root, 'bin')),
    tmpDir: path.join(root, 'work'),
  });
}

/** Wait for `fn()` to hold, or give up and return false. */
async function until(fn, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}

(async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fletch-pause-'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const manager = makeManager(root);

  try {
    // ---- 1. pause mid-flight, resume, finish intact -----------------------
    const task = await manager.add(`${base}/big.bin`);
    await until(() => task.state === 'running' && task.downloaded > 256 * 1024);
    check(task.state === 'running', 'the download got going', `state was ${task.state}`);

    manager.pause(task.id);
    const paused = await until(() => task.state === 'paused', 10000);
    const banked = task.downloaded;
    check(paused, 'pausing a running download stops it', `state was ${task.state}`,
      `${Math.round(banked / 1024)} KB in`);

    await sleep(400);
    check(task.state === 'paused' && task.speed === 0,
      'and it stays stopped', `state ${task.state}, speed ${task.speed}`);

    manager.resume(task.id);
    const back = await until(() => task.state === 'running' || task.state === 'done', 10000);
    check(back, 'resume starts it again', `state was ${task.state}`);
    check(task.downloaded >= banked * 0.9,
      'and carries on rather than starting over',
      `was ${banked}, now ${task.downloaded}`);

    const finished = await until(() => task.state === 'done', 60000);
    check(finished, 'the resumed download finishes', `state was ${task.state}, ${task.error || ''}`);
    check(finished && sha(fs.readFileSync(task.filePath)) === sha(BODY),
      'the resumed file is byte-perfect');

    // ---- 2. pause all, then resume ONE ------------------------------------
    // This is the report that started all of this. The global flag used to
    // swallow the individual resume, and the row sat at Queued forever.
    const a = await manager.add(`${base}/big.bin`, { allowDuplicate: true });
    const b = await manager.add(`${base}/big.bin`, { allowDuplicate: true });
    await until(() => a.state === 'running' && b.state === 'running');

    manager.pauseAll();
    await until(() => a.state === 'paused' && b.state === 'paused', 10000);
    check(a.state === 'paused' && b.state === 'paused',
      'pause all stops everything', `${a.state} / ${b.state}`);

    manager.resume(a.id);
    const oneBack = await until(() => a.state === 'running' || a.state === 'done', 10000);
    check(oneBack, 'one download can be resumed while pause-all is on',
      `state was ${a.state}`);
    check(b.state === 'paused', 'and the others stay paused', `state was ${b.state}`);

    manager.pause(a.id);
    await until(() => a.state === 'paused', 10000);

    // ---- 3. pause arriving before anything is running ---------------------
    // Pressing pause on a link that is still being looked at used to do
    // nothing at all: there was no downloader to pass the request to, so it
    // was dropped, and the download ran on regardless.
    const c = await manager.add(`${base}/big.bin`, { allowDuplicate: true });
    manager.pause(c.id);
    const settled = await until(() => c.state === 'paused', 15000);
    check(settled, 'pausing a link that is still being inspected takes effect',
      `state was ${c.state}`);
    await sleep(600);
    check(c.state === 'paused' && !c.downloaded,
      'and it does not quietly start anyway',
      `state ${c.state}, ${c.downloaded} bytes`);

    // ---- 4. pause and resume in quick succession --------------------------
    // The race: the stopping run's cleanup used to delete the live entry by
    // id, which took the newly started run's downloader with it.
    manager.resumeAll();
    const d = await manager.add(`${base}/big.bin`, { allowDuplicate: true });
    await until(() => d.state === 'running' && d.downloaded > 64 * 1024);
    for (let i = 0; i < 5; i++) {
      manager.pause(d.id);
      await sleep(30);
      manager.resume(d.id);
      await sleep(80);
    }
    await until(() => d.state === 'running', 10000);
    manager.pause(d.id);
    const stillAnswers = await until(() => d.state === 'paused', 10000);
    check(stillAnswers, 'pause still works after a run of quick pause/resumes',
      `state was ${d.state}`);

    // ---- 5. bulk removal, whatever state things are in ---------------------
    const ids = [a.id, b.id, c.id, d.id];
    const before = manager.list().length;
    const res = await manager.removeMany(ids, false);
    check(res.removed === ids.length && !res.failed.length,
      'a mixed selection of paused and queued downloads removes in one go',
      `removed ${res.removed}, failed ${res.failed.length}`);
    check(manager.list().length === before - ids.length,
      'and the list is that much shorter',
      `${manager.list().length} vs ${before - ids.length}`);
    check(!ids.some((id) => manager.get(id)), 'none of them are left behind');

    // Nothing of theirs is still on disk waiting to confuse the next attempt.
    const strays = ids.flatMap((id) => {
      const dir = path.join(root, 'work', id);
      return fs.existsSync(dir) ? [dir] : [];
    });
    check(!strays.length, 'their working folders are gone', strays.join(', '));

    // ---- 6. the queue ceiling ---------------------------------------------
    const wide = makeManager(await fsp.mkdtemp(path.join(os.tmpdir(), 'fletch-cap-')),
      { maxConcurrent: 30 });
    check(wide.maxConcurrent === 30, 'thirty downloads at once is allowed',
      `got ${wide.maxConcurrent}`);
    wide.settings.set('maxConcurrent', 999);
    check(wide.maxConcurrent === 30, 'and nothing beyond it', `got ${wide.maxConcurrent}`);
    // A zero or a stray string in the settings file means "nothing was
    // chosen", which is the default rather than a queue that never runs.
    wide.settings.set('maxConcurrent', 0);
    check(wide.maxConcurrent === 30, 'a missing or nonsense setting falls back to the default',
      `got ${wide.maxConcurrent}`);
    wide.settings.set('maxConcurrent', -5);
    check(wide.maxConcurrent === 1, 'a negative one still runs one at a time',
      `got ${wide.maxConcurrent}`);
    wide.shutdown();
  } finally {
    manager.shutdown();
    server.close();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }

  process.stdout.write(`\n${fail ? `✗ ${fail} failed, ${pass} passed` : `✓ all ${pass} checks passed`}\n`);
  process.exitCode = fail ? 1 : 0;
})().catch((err) => {
  process.stdout.write(`FAIL  the suite threw: ${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
