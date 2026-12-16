'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { EventEmitter } = require('events');
const { fetchText, fetchBuffer } = require('./net');
const { SpeedMeter, sleep } = require('./util');

// How far the downloaders may run ahead of the writer.
const LOOKAHEAD = 24;

function abs(uri, base) {
  try { return new URL(uri, base).toString(); } catch { return uri; }
}

/**
 * Parse an MPD manifest into a flat list of segments for the best video
 * representation. Returns { segments, initUri, duration, total }.
 *
 * Handles the common SegmentTemplate with $Number$ / $Time$ / $RepresentationID$
 * substitution, plus SegmentList and SegmentBase (byte ranges).
 */
function parseMpd(text, baseUrl) {
  const result = { segments: [], initUri: null, duration: 0, isLive: false };

  // Media presentation duration (ISO 8601, e.g. PT123.456S or PT1H2M3S).
  const mpdDur = /mediaPresentationDuration\s*=\s*"([^"]+)"/i.exec(text);
  if (mpdDur) result.duration = parseIsoDuration(mpdDur[1]);

  // type="dynamic" means a live stream.
  if (/type\s*=\s*"dynamic"/i.test(text)) result.isLive = true;

  // Find all Periods (usually one).
  const periods = text.match(/<Period\b[^>]*>[\s\S]*?<\/Period>/gi) || [text];

  // Collect all video AdaptationSets across periods.
  const videoSets = [];
  for (const period of periods) {
    const sets = period.match(/<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/gi) || [];
    for (const set of sets) {
      const mime = /mimeType\s*=\s*"([^"]+)"/i.exec(set);
      const contentType = /contentType\s*=\s*"([^"]+)"/i.exec(set);
      const isVideo = (mime && /video/i.test(mime[1])) || (contentType && /video/i.test(contentType[1]));
      if (isVideo) videoSets.push(set);
    }
  }

  if (!videoSets.length) {
    // Fall back: any AdaptationSet with video in its representations.
    const allSets = text.match(/<AdaptationSet\b[^>]*>[\s\S]*?<\/AdaptationSet>/gi) || [];
    for (const set of allSets) {
      if (/video/i.test(set)) videoSets.push(set);
    }
  }

  if (!videoSets.length) return result;

  // Pick the best video AdaptationSet (highest bandwidth representation).
  let bestSet = videoSets[0];
  let bestBw = 0;
  for (const set of videoSets) {
    const reps = set.match(/<Representation\b[^>]*>/gi) || [];
    for (const rep of reps) {
      const bw = /bandwidth\s*=\s*"(\d+)"/i.exec(rep);
      const b = bw ? Number(bw[1]) : 0;
      if (b > bestBw) { bestBw = b; bestSet = set; }
    }
  }

  // Pick the best Representation within the set.
  const reps = bestSet.match(/<Representation\b[^>]*>[\s\S]*?<\/Representation>/gi) ||
               bestSet.match(/<Representation\b[^>]*\/>/gi) || [];
  let bestRep = null;
  let bestRepBw = 0;
  for (const rep of reps) {
    const bw = /bandwidth\s*=\s*"(\d+)"/i.exec(rep);
    const b = bw ? Number(bw[1]) : 0;
    if (b >= bestRepBw) { bestRepBw = b; bestRep = rep; }
  }
  if (!bestRep && reps.length) bestRep = reps[reps.length - 1];
  if (!bestRep) return result;

  const repId = /id\s*=\s*"([^"]+)"/i.exec(bestRep);
  const representationId = repId ? repId[1] : '1';
  const bandwidth = /bandwidth\s*=\s*"(\d+)"/i.exec(bestRep);
  const bw = bandwidth ? Number(bandwidth[1]) : 0;

  // BaseURL for this representation.
  const baseUrlMatch = bestRep.match(/<BaseURL>([^<]+)<\/BaseURL>/i);
  const repBaseUrl = baseUrlMatch ? abs(baseUrlMatch[1].trim(), baseUrl) : baseUrl;

  // SegmentTemplate
  const segTemplate = bestRep.match(/<SegmentTemplate\b[^>]*>/i) || bestSet.match(/<SegmentTemplate\b[^>]*>/i);
  if (segTemplate) {
    const tmpl = segTemplate[0];
    const initTmpl = /initialization\s*=\s*"([^"]+)"/i.exec(tmpl);
    const mediaTmpl = /media\s*=\s*"([^"]+)"/i.exec(tmpl);
    const timescale = /timescale\s*=\s*"(\d+)"/i.exec(tmpl);
    const ts = timescale ? Number(timescale[1]) : 1;
    const startNumber = /startNumber\s*=\s*"(\d+)"/i.exec(tmpl);
    const sn = startNumber ? Number(startNumber[1]) : 1;
    const duration = /duration\s*=\s*"(\d+)"/i.exec(tmpl);
    const segDuration = duration ? Number(duration[1]) : 0;

    // SegmentTimeline
    const timeline = bestRep.match(/<SegmentTimeline>[\s\S]*?<\/SegmentTimeline>/i) ||
                     bestSet.match(/<SegmentTimeline>[\s\S]*?<\/SegmentTimeline>/i);
    const times = [];
    if (timeline) {
      const sEls = timeline[0].match(/<S\b[^>]*\/>/gi) || [];
      let t = 0;
      for (const s of sEls) {
        const d = /d\s*=\s*"(\d+)"/i.exec(s);
        const r = /r\s*=\s*"(\d+)"/i.exec(s);
        const timeAttr = /t\s*=\s*"(\d+)"/i.exec(s);
        if (timeAttr) t = Number(timeAttr[1]);
        const segDur = d ? Number(d[1]) : 0;
        const repeat = r ? Number(r[1]) : 0;
        for (let i = 0; i <= repeat; i++) {
          times.push(t);
          t += segDur;
        }
      }
    }

    // Init segment
    if (initTmpl) {
      const initUrl = substitute(initTmpl[1], { number: sn, time: 0, repId: representationId, bandwidth: bw });
      result.initUri = abs(initUrl, repBaseUrl);
    }

    // Media segments
    if (mediaTmpl && times.length) {
      for (let i = 0; i < times.length; i++) {
        const segUrl = substitute(mediaTmpl[1], { number: sn + i, time: times[i], repId: representationId, bandwidth: bw });
        result.segments.push({ url: abs(segUrl, repBaseUrl), index: i });
      }
    } else if (mediaTmpl && segDuration > 0 && result.duration > 0) {
      // Duration-based: compute number of segments.
      const totalSegments = Math.ceil((result.duration * ts) / segDuration);
      for (let i = 0; i < totalSegments; i++) {
        const time = i * segDuration;
        const segUrl = substitute(mediaTmpl[1], { number: sn + i, time, repId: representationId, bandwidth: bw });
        result.segments.push({ url: abs(segUrl, repBaseUrl), index: i });
      }
    }
  }

  // SegmentList
  const segList = bestRep.match(/<SegmentList\b[^>]*>[\s\S]*?<\/SegmentList>/i) ||
                  bestSet.match(/<SegmentList\b[^>]*>[\s\S]*?<\/SegmentList>/i);
  if (segList && !result.segments.length) {
    const initMatch = segList[0].match(/<Initialization\b[^>]*sourceURL\s*=\s*"([^"]+)"/i);
    if (initMatch) result.initUri = abs(initMatch[1], repBaseUrl);

    const segUrls = segList[0].match(/<SegmentURL\b[^>]*media\s*=\s*"([^"]+)"/gi) || [];
    for (const su of segUrls) {
      const m = /media\s*=\s*"([^"]+)"/i.exec(su);
      if (m) result.segments.push({ url: abs(m[1], repBaseUrl), index: result.segments.length });
    }
  }

  // SegmentBase (single file with byte ranges) - treat as single segment
  const segBase = bestRep.match(/<SegmentBase\b[^>]*>/i);
  if (segBase && !result.segments.length) {
    const indexRange = /indexRange\s*=\s*"([^"]+)"/i.exec(segBase[0]);
    // For SegmentBase, the whole file is the media; just download it as HTTP.
    result.segments.push({ url: repBaseUrl, index: 0, isWhole: true });
  }

  return result;
}

function substitute(tmpl, vars) {
  return tmpl
    .replace(/\$RepresentationID\$/g, vars.repId)
    .replace(/\$Bandwidth\$/g, String(vars.bandwidth))
    .replace(/\$Number(\%0(\d+)d)?\$/g, (_, fmt, width) => {
      const w = width ? Number(width) : 1;
      return String(vars.number).padStart(w, '0');
    })
    .replace(/\$Time\$/g, String(vars.time))
    .replace(/\$\$/g, '$');
}

function parseIsoDuration(s) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(s || '');
  if (!m) return 0;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

/**
 * A short, stable identity for the segment list we are about to fetch.
 *
 * Manifests are regenerated: a CDN token in the query string expires, a
 * packager re-slices the video, a live window moves on. Appending fresh
 * segments onto a part file that was built from a different list would splice
 * two unrelated streams together, and the result would not play — so the list
 * is hashed, and the hash has to match before a single byte is appended.
 */
function fingerprintOf(parsed) {
  const h = crypto.createHash('sha1');
  if (parsed.initUri) h.update(`init:${parsed.initUri}\n`);
  for (const seg of parsed.segments) h.update(`${seg.url}\n`);
  return h.digest('hex');
}

/**
 * Pull a DASH stream down as one contiguous file.
 *
 * Shaped deliberately like the HLS engine: segments are fetched many at a time
 * but committed strictly in order, the read-ahead is bounded so a long video
 * cannot eat the heap, and a pause leaves enough on disk for the next run to
 * carry on rather than starting over.
 */
class DashDownload extends EventEmitter {
  constructor(spec) {
    super();
    this.url = spec.url;
    this.filePath = spec.filePath;
    this.partPath = spec.filePath + '.fletchpart';
    // Where we got to last time. The queue throws this object away on a pause
    // and builds a fresh one on resume, so disk is the only memory there is.
    this.metaPath = spec.filePath + '.fletchpart.meta';
    this.headers = spec.headers || {};
    this.connections = Math.max(1, Math.min(24, spec.connections || 8));
    // Room to run ahead of the writer, grown with the pool so that a wide pool
    // is not left idle behind one slow segment at the front.
    this.lookahead = Math.max(LOOKAHEAD, this.connections + 8);
    this.meter = new SpeedMeter();

    this.state = 'idle';
    this.downloaded = 0;
    this.size = null;
    this.speed = 0;
    this.total = 0;
    this.completed = 0;
    this.duration = 0;
    this._stop = null;
    this._tick = null;
    // Resume bookkeeping: how much of the part file we inherited, how many
    // segments were already in it, and when the sidecar was last written.
    this._resumeBytes = 0;
    this._completedBase = 0;
    this._fingerprint = '';
    this._metaSavedAt = 0;
  }

  get progress() {
    // A stream whose manifest holds nothing but an init section still counts
    // as finished once it is written, and the bar should say so.
    if (this.state === 'done') return 1;
    return this.total ? this.completed / this.total : 0;
  }

  get eta() {
    if (!this.total || !this.completed || this.speed <= 0) return null;
    const perSeg = this.downloaded / this.completed;
    return ((this.total - this.completed) * perSeg) / this.speed;
  }

  pause() { this._stop = 'paused'; this.state = 'paused'; }
  cancel() { this._stop = 'cancelled'; this.state = 'cancelled'; }

  /**
   * What `start()` resolves with when a stop landed before there was anything
   * to stop. The queue hands this object out before it starts it, so a quick
   * finger on Pause gets here with no manifest, no part file and no sink.
   */
  async _stopResult() {
    if (this._stop === 'cancelled') {
      await fsp.rm(this.partPath, { force: true }).catch(() => {});
      await fsp.rm(this.metaPath, { force: true }).catch(() => {});
      this.emit('cancelled');
      return { cancelled: true };
    }
    this.emit('paused');
    return { paused: true };
  }

  /**
   * Read back where a previous run stopped, if that record can still be
   * trusted. Returns null to mean "start again from the top", which is always
   * safe and sometimes the only honest answer.
   */
  async _resumePoint(fingerprint) {
    let meta;
    try { meta = JSON.parse(await fsp.readFile(this.metaPath, 'utf8')); }
    catch { return null; } // no note, or an unreadable one: begin again
    if (!meta || meta.url !== this.url || meta.fingerprint !== fingerprint) return null;
    if (meta.total !== this.total) return null;

    const completed = Number(meta.completed);
    const bytes = Number(meta.bytes);
    if (!Number.isInteger(completed) || completed <= 0 || completed >= this.total) return null;
    if (!Number.isInteger(bytes) || bytes <= 0) return null;

    // The part file is the other half of the record. If its size has drifted
    // from what was noted, appending would produce a file that looks complete
    // and does not play, which is worse than fetching the thing again.
    const stat = await fsp.stat(this.partPath).catch(() => null);
    if (!stat || stat.size !== bytes) return null;

    return { completed, bytes };
  }

  /**
   * Note where we are, so the next run can carry on. Throttled, because on a
   * fast line a segment lands every few milliseconds and this is a disk write.
   *
   * A note is only left when the bytes it claims have genuinely reached the
   * disk: fs.WriteStream.bytesWritten excludes anything still queued, so a
   * note that outlives a crash describes the file that outlived it too.
   */
  async _saveMeta(sink, force = false) {
    if (!this._fingerprint || this.completed <= 0) return;
    const now = Date.now();
    if (!force && now - this._metaSavedAt < 1000) return;

    const onDisk = this._resumeBytes + (sink ? sink.bytesWritten : 0);
    if (onDisk !== this.downloaded) {
      // A segment is still in flight to the disk. Mid-run that is fine, the
      // next tick will catch it; on the way out it means the note we are
      // holding no longer matches, so it goes rather than misleading us.
      if (force) await fsp.rm(this.metaPath, { force: true }).catch(() => {});
      return;
    }

    this._metaSavedAt = now;
    await fsp.writeFile(this.metaPath, JSON.stringify({
      url: this.url,
      bytes: this.downloaded,
      completed: this.completed,
      total: this.total,
      fingerprint: this._fingerprint,
    })).catch(() => { /* a missing note only costs a restart */ });
  }

  async _fetchSegment(url, maxBytes = 256 * 1024 * 1024) {
    let lastErr;
    for (let attempt = 0; attempt < 5; attempt++) {
      // A stop between attempts should not spend another five seconds backing
      // off. `_stream` knows to treat this as a clean break, not a failure.
      if (this._stop) throw new Error('stopped');
      try {
        const buf = await fetchBuffer(url, { headers: this.headers, maxBytes });
        this.meter.add(buf.length);
        return buf;
      } catch (err) {
        lastErr = err;
        if (this._stop) throw new Error('stopped');
        await sleep(400 * 2 ** attempt);
      }
    }
    throw lastErr || new Error('Segment failed');
  }

  async start() {
    // `_stop` is deliberately not cleared here: a pause or cancel that arrived
    // between construction and this call is a real instruction, and clearing
    // it would quietly start a download the user has already stopped.
    if (this._stop) return this._stopResult();
    this.state = 'running';

    const mpd = await fetchText(this.url, { headers: this.headers });
    const mediaUrl = mpd.finalUrl || this.url;
    const parsed = parseMpd(mpd.body, mediaUrl);

    if (!parsed.segments.length && !parsed.initUri) {
      throw new Error('The DASH manifest contained no media segments.');
    }
    if (parsed.isLive) {
      this.emit('warning', 'This looks like a live stream; Fletch will capture the segments currently listed.');
    }

    this.total = parsed.segments.length;
    this.duration = parsed.duration;

    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });

    this._fingerprint = fingerprintOf(parsed);
    // A live manifest is a moving window, not a fixed list: the segments that
    // were there last time may already have aged out of it. Resuming onto one
    // would stitch a gap into the middle, so a live capture starts afresh.
    const resume = parsed.isLive ? null : await this._resumePoint(this._fingerprint);

    let segments = parsed.segments;
    let sink;
    if (resume) {
      this._resumeBytes = resume.bytes;
      this._completedBase = resume.completed;
      this.downloaded = resume.bytes;
      this.completed = resume.completed;
      segments = parsed.segments.slice(resume.completed);
      // Append rather than truncate, and leave the init section alone: it is
      // already at the front of the file from the run that wrote it.
      sink = fs.createWriteStream(this.partPath, { flags: 'a' });
      this.emit('stage', `Resuming at segment ${resume.completed} of ${this.total}…`);
    } else {
      await fsp.rm(this.metaPath, { force: true }).catch(() => {});
      sink = fs.createWriteStream(this.partPath);
    }

    this._tick = setInterval(() => this._emit(), 500);

    try {
      if (parsed.initUri && !resume) {
        const init = await this._fetchSegment(parsed.initUri, 64 * 1024 * 1024);
        sink.write(init);
        this.downloaded += init.length;
      }
      await this._stream(segments, sink);
    } finally {
      clearInterval(this._tick);
      this._tick = null;
      await new Promise((r) => sink.end(r));
    }

    if (this._stop === 'cancelled') {
      await fsp.rm(this.partPath, { force: true }).catch(() => {});
      await fsp.rm(this.metaPath, { force: true }).catch(() => {});
      this.emit('cancelled');
      return { cancelled: true };
    }
    if (this._stop === 'paused') {
      // Everything buffered has reached the disk now that the sink is closed,
      // so this is the moment the note can be trusted.
      await this._saveMeta(sink, true);
      this.emit('paused');
      return { paused: true };
    }

    await fsp.rm(this.metaPath, { force: true }).catch(() => {});
    await fsp.rm(this.filePath, { force: true }).catch(() => {});
    // Rename is atomic and free; a copy is the fallback for the case where the
    // part file and its destination turned out to be on different volumes.
    await fsp.rename(this.partPath, this.filePath).catch(async () => {
      await fsp.copyFile(this.partPath, this.filePath);
      await fsp.rm(this.partPath, { force: true });
    });

    this.size = this.downloaded;
    this.state = 'done';
    this.speed = 0;
    this._emit();
    this.emit('done', { filePath: this.filePath, size: this.size, duration: this.duration });
    return { filePath: this.filePath, size: this.size, duration: this.duration };
  }

  /**
   * Fetch many, write in order, and never hold more than `lookahead` segments.
   *
   * The old shape kept every segment of the video in an array until the end,
   * which a two-hour stream has no business doing to a 32-bit renderer's
   * sibling process. This holds a window instead.
   */
  async _stream(segments, sink) {
    const ready = new Map();
    let writeAt = 0;
    let fetchAt = 0;
    const inFlight = new Set();
    let failure = null;

    const writeReady = async () => {
      while (ready.has(writeAt)) {
        const buf = ready.get(writeAt);
        ready.delete(writeAt);
        if (!sink.write(buf)) await new Promise((r) => sink.once('drain', r));
        this.downloaded += buf.length;
        this.completed = this._completedBase + ++writeAt;
        await this._saveMeta(sink);
      }
    };

    while (writeAt < segments.length && !failure) {
      // A stop is a clean break out of the loop, not an exception: throwing
      // here is what used to turn a pause into a failed download.
      if (this._stop) break;

      while (
        fetchAt < segments.length &&
        inFlight.size < this.connections &&
        fetchAt - writeAt < this.lookahead
      ) {
        const index = fetchAt++;
        // A SegmentBase representation is one "segment" holding the whole
        // film, so the per-segment ceiling would reject an ordinary file. It
        // still has a ceiling, because this engine holds a segment in memory
        // before it writes it: past that the manifest wants the HTTP engine,
        // and a clear refusal beats an out-of-memory crash.
        const cap = segments[index].isWhole ? 2 * 1024 * 1024 * 1024 : undefined;
        const job = this._fetchSegment(segments[index].url, cap)
          .then((buf) => { ready.set(index, buf); })
          .catch((err) => { if (!/stopped/.test(err.message)) failure = failure || err; })
          .finally(() => { inFlight.delete(job); });
        inFlight.add(job);
      }

      if (!inFlight.size) break;
      await Promise.race([...inFlight]);
      await writeReady();
    }

    await Promise.allSettled([...inFlight]);
    if (!failure && !this._stop) await writeReady();
    if (failure) throw failure;
  }

  _emit() {
    // SpeedMeter exposes `rate` as a plain number and `sample()` as the method
    // that advances it; calling the number threw on every tick, inside an
    // interval, which in the main process means an uncaught exception.
    this.speed = this.state === 'running' ? this.meter.sample() : 0;
    // Segment counts are exact; byte totals are an extrapolation until the end.
    const estimate = this.completed ? Math.round((this.downloaded / this.completed) * this.total) : null;
    this.emit('progress', {
      downloaded: this.downloaded,
      size: this.size || estimate || this.downloaded,
      estimated: !this.size,
      speed: this.speed,
      progress: this.progress,
      eta: this.eta,
      connections: this.connections,
      segments: [{ start: 0, end: this.total, pos: this.completed, done: this.progress, state: 'active' }],
      note: `${this.completed}/${this.total} segments`,
    });
  }
}

module.exports = { DashDownload, parseMpd };