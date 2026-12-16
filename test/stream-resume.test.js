'use strict';
// Pausing and resuming a stream.
//
// Both of these engines used to throw away everything on a pause. HLS opened
// its part file with a plain createWriteStream, which truncates, so resuming a
// 90%-finished stream fetched all of it again. DASH was worse: a pause made
// its workers throw, which rejected start(), which the queue reported as a
// failed download — and it could not finish a healthy one either, because it
// assigned to a getter in strict mode and threw at the finish line.
//
// This fixes the behaviour in place: resume continues from the sidecar, the
// result is byte-identical to a download that was never interrupted, and the
// second run refetches only what was missing.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');

const { HlsDownload } = require('../src/main/engine/hls.js');
const { DashDownload } = require('../src/main/engine/dash.js');

let pass = 0;
let fail = 0;
function ok(name, extra) { pass++; process.stdout.write(`PASS  ${name}${extra ? ` (${extra})` : ''}\n`); }
function no(name, why) { fail++; process.stdout.write(`FAIL  ${name}: ${why}\n`); }
function check(cond, name, why, extra) { cond ? ok(name, extra) : no(name, why); }

const COUNT = 24;
const SEGS = Array.from({ length: COUNT }, () => crypto.randomBytes(96 * 1024));
const INIT = crypto.randomBytes(2048);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Counted so the test can prove a resume did not refetch the whole stream.
let hits = 0;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (url === '/stream.m3u8') {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0'];
    for (let i = 0; i < COUNT; i++) { lines.push('#EXTINF:4.0,'); lines.push(`seg${i}.ts`); }
    lines.push('#EXT-X-ENDLIST', '');
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    return res.end(lines.join('\n'));
  }

  if (url === '/stream.mpd') {
    const lines = [
      '<?xml version="1.0"?>',
      '<MPD mediaPresentationDuration="PT96.0S" type="static">',
      '<Period>',
      '<AdaptationSet contentType="video" mimeType="video/mp4">',
      '<Representation id="v0" bandwidth="4500000">',
      '<SegmentTemplate timescale="1" duration="4" initialization="init.m4s" media="dseg$Number$.m4s" startNumber="0"/>',
      '</Representation>',
      '</AdaptationSet>',
      '</Period>',
      '</MPD>',
    ];
    res.writeHead(200, { 'Content-Type': 'application/dash+xml' });
    return res.end(lines.join('\n'));
  }

  if (url === '/init.m4s') {
    hits++;
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(INIT.length) });
    return res.end(INIT);
  }

  const m = /\/(?:d)?seg(\d+)\.(?:ts|m4s)$/.exec(url);
  if (m) {
    const i = Number(m[1]);
    if (i >= COUNT) { res.writeHead(404).end(); return; }
    hits++;
    const body = SEGS[i];
    // Unhurried on purpose: the test has to be able to press pause while the
    // stream is genuinely mid-flight.
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(body.length) });
      res.end(body);
    }, 55);
    return;
  }

  res.writeHead(404).end();
});

/** Wait for `fn()` to hold, or give up and return false. */
async function until(fn, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(40);
  }
  return false;
}

/**
 * Run one engine through pause, resume and a clean finish, and prove the file
 * is the same as an uninterrupted download of the same stream.
 */
async function exercise(label, root, make, manifestUrl, expected) {
  const out = path.join(root, `${label}.bin`);

  // --- a straight run, for something to compare against ---------------------
  hits = 0;
  const straight = make({ url: manifestUrl, filePath: path.join(root, `${label}-ref.bin`) });
  const refRes = await straight.start();
  const refHits = hits;
  check(Boolean(refRes && refRes.filePath), `${label}: an uninterrupted download finishes`,
    `got ${JSON.stringify(refRes)}`);
  check(sha(fs.readFileSync(refRes.filePath)) === expected,
    `${label}: and is byte-perfect`);
  check(straight.speed >= 0 && Number.isFinite(straight.speed),
    `${label}: the speed meter reports a number`, `got ${straight.speed}`);

  // --- pause part-way -------------------------------------------------------
  hits = 0;
  const first = make({ url: manifestUrl, filePath: out });
  const run = first.start();
  const got = await until(() => first.completed >= Math.floor(COUNT / 3), 20000);
  check(got, `${label}: the download got going`, `completed ${first.completed}`);
  first.pause();

  const paused = await run;
  check(paused && paused.paused === true,
    `${label}: pausing resolves as paused rather than failing`,
    `got ${JSON.stringify(paused)}`);
  const banked = first.completed;
  const firstHits = hits;
  check(banked > 0 && banked < COUNT, `${label}: it stopped part-way`,
    `completed ${banked} of ${COUNT}`, `${banked}/${COUNT} segments`);

  const meta = `${out}.fletchpart.meta`;
  check(fs.existsSync(meta), `${label}: a resume note is left beside the part file`);
  check(fs.existsSync(`${out}.fletchpart`), `${label}: and the part file is kept`);
  const noted = JSON.parse(fs.readFileSync(meta, 'utf8'));
  check(fs.statSync(`${out}.fletchpart`).size === noted.bytes,
    `${label}: the note agrees with the file on disk`,
    `note ${noted.bytes}, file ${fs.statSync(`${out}.fletchpart`).size}`);

  // --- resume, as the queue does: a brand new object, same spec --------------
  hits = 0;
  const second = make({ url: manifestUrl, filePath: out });
  const done = await second.start();
  const secondHits = hits;

  check(Boolean(done && done.filePath), `${label}: the resumed download finishes`,
    `got ${JSON.stringify(done)}`);
  check(sha(fs.readFileSync(out)) === expected,
    `${label}: the resumed file is byte-identical to an uninterrupted one`);
  check(secondHits < refHits,
    `${label}: the resume refetched only what was missing`,
    `${secondHits} requests against ${refHits} for the whole stream`,
    `${secondHits} vs ${refHits}`);
  check(firstHits + secondHits <= refHits + second.connections + 2,
    `${label}: and the two runs together are about one download`,
    `${firstHits} + ${secondHits} vs ${refHits}`);
  check(!fs.existsSync(meta), `${label}: the resume note is cleared when it finishes`);
  check(!fs.existsSync(`${out}.fletchpart`), `${label}: and so is the part file`);

  // --- cancel leaves nothing behind ------------------------------------------
  const third = make({ url: manifestUrl, filePath: path.join(root, `${label}-cancel.bin`) });
  const cancelRun = third.start();
  await until(() => third.completed >= 2, 20000);
  third.cancel();
  const cancelled = await cancelRun;
  check(cancelled && cancelled.cancelled === true,
    `${label}: cancelling resolves as cancelled`, `got ${JSON.stringify(cancelled)}`);
  check(!fs.existsSync(path.join(root, `${label}-cancel.bin.fletchpart`)),
    `${label}: cancelling clears the part file`);
  check(!fs.existsSync(path.join(root, `${label}-cancel.bin.fletchpart.meta`)),
    `${label}: and its resume note`);

  // --- a stop that lands before start() ---------------------------------------
  const fourth = make({ url: manifestUrl, filePath: path.join(root, `${label}-early.bin`) });
  fourth.pause();
  const early = await fourth.start();
  check(early && early.paused === true,
    `${label}: pausing before it starts is honoured, not ignored`,
    `got ${JSON.stringify(early)}`);
  check(!fs.existsSync(path.join(root, `${label}-early.bin.fletchpart`)),
    `${label}: and nothing was fetched`);

  // --- a playlist that has changed under us ------------------------------------
  // The note must be refused rather than appended to, or two unrelated
  // streams get spliced into one unplayable file.
  const fifth = make({ url: manifestUrl, filePath: path.join(root, `${label}-stale.bin`) });
  const fifthRun = fifth.start();
  await until(() => fifth.completed >= 3, 20000);
  fifth.pause();
  await fifthRun;
  const staleMeta = path.join(root, `${label}-stale.bin.fletchpart.meta`);
  const rec = JSON.parse(fs.readFileSync(staleMeta, 'utf8'));
  rec.fingerprint = 'not the stream you were downloading';
  fs.writeFileSync(staleMeta, JSON.stringify(rec));
  const sixth = make({ url: manifestUrl, filePath: path.join(root, `${label}-stale.bin`) });
  const redone = await sixth.start();
  check(sha(fs.readFileSync(redone.filePath)) === expected,
    `${label}: a note that no longer matches the playlist starts over cleanly`);
}

(async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fletch-stream-'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await exercise('hls', root,
      (spec) => new HlsDownload({ ...spec, connections: 4 }),
      `${base}/stream.m3u8`,
      sha(Buffer.concat(SEGS)));

    await exercise('dash', root,
      (spec) => new DashDownload({ ...spec, connections: 4 }),
      `${base}/stream.mpd`,
      sha(Buffer.concat([INIT, ...SEGS])));
  } finally {
    server.close();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }

  process.stdout.write(`\n${fail ? `✗ ${fail} failed, ${pass} passed` : `✓ all ${pass} checks passed`}\n`);
  process.exitCode = fail ? 1 : 0;
})().catch((err) => {
  process.stdout.write(`FAIL  the suite threw: ${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
