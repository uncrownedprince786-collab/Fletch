'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

// yt-dlp is used as an *extractor*, not as a downloader. It knows how to turn a
// page URL into real media URLs for well over a thousand sites; Fletch then
// pulls those URLs down with its own multi-connection engine, which is the part
// that makes it fast. We only hand the whole job back to yt-dlp for protocols
// our engine does not speak (DASH segments, RTMP and friends).

const NO_CODEC = (v) => !v || v === 'none';

// The most JSON we will hold in memory from one yt-dlp run. A channel with
// tens of thousands of entries can serialise to hundreds of megabytes, and
// parsing that costs several times as much again — in the main process, where
// running out of memory takes the whole app down rather than one download.
const MAX_JSON_BYTES = 64 * 1024 * 1024;

/**
 * Stop yt-dlp, and everything yt-dlp started.
 *
 * On Windows a plain kill reaches only the process we spawned. yt-dlp's own
 * children — ffmpeg during a merge, most obviously — survive it, keep writing,
 * and keep the output file open, so the next attempt cannot even truncate it.
 * `taskkill /T` walks the tree and is the only reliable way out of that.
 */
function killTree(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true, detached: true, stdio: 'ignore',
      });
      // taskkill is absent on a stripped-down image, and the failure arrives
      // as an event rather than a throw; fall back rather than leak a process.
      killer.on('error', () => { try { child.kill(); } catch { /* already gone */ } });
      killer.unref();
      return;
    } catch { /* could not even spawn it; the plain kill is better than nothing */ }
  }
  try { child.kill(); } catch { /* already gone */ }
}

// Attribute names in the cookie string yt-dlp attaches to a format; anything
// else is a cookie's own name.
const COOKIE_ATTRS = /^(domain|path|secure|expires|max-age|version|httponly|samesite|comment|port|discard)$/i;

/**
 * yt-dlp keeps the cookies a format needs out of its headers, as
 * `name=value; Domain=…; Path=/; Secure; name2=value2; …`. A site that set a
 * session cookie while yt-dlp read the page will refuse the media without it,
 * so it is turned back into a plain Cookie header here.
 */
function cookieHeaderFrom(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const pairs = [];
  for (const part of raw.split(';')) {
    const piece = part.trim();
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    if (COOKIE_ATTRS.test(name)) continue;
    pairs.push(`${name}=${piece.slice(eq + 1).trim()}`);
  }
  return pairs.join('; ');
}

/** Combine Cookie headers, a later value winning over an earlier one of the same name. */
function mergeCookieHeaders(...headers) {
  const map = new Map();
  for (const header of headers) {
    for (const part of String(header || '').split(';')) {
      const piece = part.trim();
      const eq = piece.indexOf('=');
      if (eq > 0) map.set(piece.slice(0, eq).trim(), piece.slice(eq + 1).trim());
    }
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join('; ');
}

function normaliseFormat(f) {
  const chunk = Number(f.downloader_options && f.downloader_options.http_chunk_size);
  // Never let a format's own Cookie header through: yt-dlp strips them for
  // safety, and whatever is left over is not scoped to this URL.
  const headers = { ...(f.http_headers || {}) };
  for (const k of Object.keys(headers)) if (/^cookie$/i.test(k)) delete headers[k];
  return {
    id: f.format_id,
    url: f.url,
    ext: f.ext || '',
    protocol: f.protocol || '',
    height: f.height || 0,
    width: f.width || 0,
    fps: f.fps || 0,
    vcodec: f.vcodec || 'none',
    acodec: f.acodec || 'none',
    tbr: f.tbr || 0,
    abr: f.abr || 0,
    size: f.filesize || f.filesize_approx || null,
    note: f.format_note || '',
    language: f.language || '',
    headers,
    cookies: cookieHeaderFrom(f.cookies),
    // The request size yt-dlp itself would use for this format. YouTube's
    // CDN throttles long requests to playback speed, and this is how yt-dlp
    // avoids that; the segmented engine honours it the same way.
    chunkSize: Number.isFinite(chunk) && chunk > 0 ? chunk : 0,
    hasVideo: !NO_CODEC(f.vcodec),
    hasAudio: !NO_CODEC(f.acodec),
  };
}

function labelFor(f) {
  if (f.hasVideo) {
    const res = f.height ? `${f.height}p` : (f.width ? `${f.width}w` : f.ext.toUpperCase());
    const fps = f.fps && f.fps > 30 ? String(Math.round(f.fps)) : '';
    return `${res}${fps}${f.hasAudio ? '' : ' (video only)'} · ${f.ext}`;
  }
  if (f.hasAudio) return `${f.abr ? Math.round(f.abr) + ' kbps' : 'audio'} · ${f.ext}`;
  return f.ext || f.id;
}

// What yt-dlp says when a site's bot screen turned it away. Worth one more go
// as Chrome: the Windows and macOS builds carry curl_cffi, which can present
// Chrome's TLS and HTTP/2 fingerprint instead of Python's.
const SCREENED = /HTTP Error 403|Forbidden|cloudflare|anti-bot|impersonat|captcha|Just a moment/i;

/** Ask yt-dlp what a page contains, without downloading anything. */
async function extract(ytdlpPath, url, opts = {}) {
  const args = [
    '-J',
    '--no-warnings',
    '--no-playlist-reverse',
    '--no-call-home',
    '--ignore-config',
    '--socket-timeout', '20',
  ];
  if (opts.flatPlaylist) args.push('--flat-playlist');
  else args.push('--no-playlist');
  if (opts.cookiesFromBrowser) args.push('--cookies-from-browser', opts.cookiesFromBrowser);
  if (opts.cookieFile) args.push('--cookies', opts.cookieFile);
  if (opts.proxy) args.push('--proxy', opts.proxy);
  if (opts.userAgent) args.push('--user-agent', opts.userAgent);
  if (opts.referer) args.push('--referer', opts.referer);

  try {
    return normaliseInfo(await runJson(ytdlpPath, [...args, '--', url], opts.signal));
  } catch (err) {
    if (opts.impersonate === false || !SCREENED.test(err.message)) throw err;
    let info;
    try {
      info = normaliseInfo(await runJson(ytdlpPath, [
        ...args, '--impersonate', 'chrome', '--extractor-args', 'generic:impersonate', '--', url,
      ], opts.signal));
    } catch {
      // No impersonation in this build, or the screen held. The first
      // answer is the more useful one to report.
      throw err;
    }
    info.impersonated = true;
    return info;
  }
}

/** Same, but keeps every entry of a playlist or channel. */
async function extractPlaylist(ytdlpPath, url, opts = {}) {
  const args = [
    '-J', '--no-warnings', '--no-call-home', '--ignore-config',
    '--flat-playlist', '--socket-timeout', '20',
  ];
  if (opts.cookiesFromBrowser) args.push('--cookies-from-browser', opts.cookiesFromBrowser);
  if (opts.proxy) args.push('--proxy', opts.proxy);
  args.push('--', url);
  const raw = await runJson(ytdlpPath, args, opts.signal);
  const entries = (raw.entries || []).filter(Boolean).map((e) => ({
    url: e.url || e.webpage_url || e.id,
    title: e.title || e.id || 'Untitled',
    duration: e.duration || 0,
    thumbnail: e.thumbnail || (e.thumbnails && e.thumbnails[0] && e.thumbnails[0].url) || '',
  }));
  return {
    isPlaylist: raw._type === 'playlist' || entries.length > 0,
    title: raw.title || 'Playlist',
    uploader: raw.uploader || raw.channel || '',
    entries,
  };
}

function normaliseInfo(raw) {
  if (raw && raw._type === 'playlist' && Array.isArray(raw.entries)) {
    const first = raw.entries.find(Boolean);
    if (first && first.formats) raw = first;
  }
  const formats = (raw.formats || []).filter((f) => f && f.url).map(normaliseFormat);
  for (const f of formats) f.label = labelFor(f);

  const thumb = raw.thumbnail
    || (Array.isArray(raw.thumbnails) && raw.thumbnails.length
      ? raw.thumbnails[raw.thumbnails.length - 1].url
      : '');

  return {
    id: raw.id || '',
    title: raw.title || raw.id || 'Untitled',
    extractor: raw.extractor_key || raw.extractor || '',
    webpageUrl: raw.webpage_url || '',
    uploader: raw.uploader || raw.channel || raw.uploader_id || '',
    duration: raw.duration || 0,
    thumbnail: thumb,
    description: raw.description || '',
    isLive: Boolean(raw.is_live),
    formats,
    subtitles: Object.keys(raw.subtitles || {}),
  };
}

/**
 * Choose what to actually download.
 * Returns { video, audio, needsMerge, reason } — `audio` is null when `video`
 * already carries sound.
 */
function chooseFormats(info, prefs = {}) {
  const maxHeight = prefs.maxHeight || 0; // 0 = best available
  const audioOnly = Boolean(prefs.audioOnly);
  const canMerge = prefs.canMerge !== false;

  const fits = (f) => !maxHeight || !f.height || f.height <= maxHeight;
  const audios = info.formats.filter((f) => f.hasAudio && !f.hasVideo);
  const videos = info.formats.filter((f) => f.hasVideo && !f.hasAudio && fits(f));
  const both = info.formats.filter((f) => f.hasVideo && f.hasAudio && fits(f));

  const bestAudio = audios.slice().sort((a, b) => (a.abr - b.abr) || (a.tbr - b.tbr)).pop() || null;
  const rank = (a, b) => (a.height - b.height) || (a.fps - b.fps) || (a.tbr - b.tbr);
  const bestVideo = videos.slice().sort(rank).pop() || null;
  const bestBoth = both.slice().sort(rank).pop() || null;

  // A quality the user picked by hand. It still goes through Fletch's own
  // engines, so it keeps its parallel connections; a picture-only choice is
  // paired with the best sound rather than arriving silent.
  if (prefs.formatId) {
    const pick = info.formats.find((f) => f.id === prefs.formatId);
    if (pick && pick.hasVideo && !pick.hasAudio && bestAudio && canMerge) {
      return {
        video: pick, audio: bestAudio, needsMerge: true,
        reason: `${pick.label} + ${Math.round(bestAudio.abr) || '?'} kbps audio, merged`,
      };
    }
    if (pick && pick.hasAudio && !pick.hasVideo) {
      return { video: null, audio: pick, needsMerge: false, reason: pick.label };
    }
    if (pick) return { video: pick, audio: null, needsMerge: false, reason: pick.label };
  }

  if (audioOnly) {
    const pick = bestAudio || bestBoth;
    if (!pick) throw new Error('No audio stream was offered for this item.');
    return { video: null, audio: pick, needsMerge: false, reason: 'audio only' };
  }

  // Split streams usually carry the higher resolutions, but they are only worth
  // taking if we have ffmpeg to put the two halves back together.
  if (bestVideo && bestAudio && canMerge && (!bestBoth || bestVideo.height > bestBoth.height)) {
    return {
      video: bestVideo,
      audio: bestAudio,
      needsMerge: true,
      reason: `${bestVideo.height}p video + ${Math.round(bestAudio.abr) || '?'} kbps audio, merged`,
    };
  }
  if (bestBoth) return { video: bestBoth, audio: null, needsMerge: false, reason: `${bestBoth.height || '?'}p combined stream` };
  if (bestVideo) {
    return {
      video: bestVideo, audio: null, needsMerge: false,
      reason: canMerge ? `${bestVideo.height}p (no audio stream offered)` : `${bestVideo.height}p video only — install ffmpeg to get sound`,
    };
  }
  if (bestAudio) return { video: null, audio: bestAudio, needsMerge: false, reason: 'audio only (no video offered)' };
  throw new Error('No downloadable stream was found on that page.');
}

function runJson(ytdlpPath, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath, args, { windowsHide: true });
    let out = '';
    let err = '';
    let oversize = false;
    child.stdout.on('data', (d) => {
      if (oversize) return;
      if (out.length + d.length > MAX_JSON_BYTES) {
        // Drop what we have rather than carry it to the end of the run: the
        // answer is unusable either way, and holding it is the actual risk.
        oversize = true;
        out = '';
        killTree(child);
        return reject(new Error(
          'yt-dlp described that page with more data than Fletch can hold (over 64 MB). '
          + 'If it is a very large channel, download a smaller part of it.'
        ));
      }
      out += d;
    });
    child.stderr.on('data', (d) => { if (err.length < 512 * 1024) err += d; });
    child.on('error', (e) => reject(new Error(`Could not run yt-dlp: ${e.message}`)));
    child.on('close', (code) => {
      if (oversize) return; // already rejected, and `out` is gone
      if (code !== 0) {
        const msg = err.split('\n').map((l) => l.replace(/^ERROR:\s*/i, '').trim())
          .filter((l) => l && !/^\[/.test(l)).pop();
        return reject(new Error(msg || `yt-dlp exited with code ${code}`));
      }
      try { resolve(JSON.parse(out)); }
      catch { reject(new Error('yt-dlp returned something that was not JSON.')); }
    });
    if (signal) signal.addEventListener('abort', () => killTree(child), { once: true });
  });
}

/**
 * Last resort: let yt-dlp download the thing itself, for protocols our engine
 * does not implement. Progress is scraped from its --newline output.
 */
class YtDlpDownload extends EventEmitter {
  constructor(spec) {
    super();
    this.bin = spec.ytdlpPath;
    this.url = spec.url;
    this.outPath = spec.filePath;
    this.formatId = spec.formatId || null;
    this.opts = spec;
    this.child = null;
    this.state = 'idle';
    this.downloaded = 0;
    this.size = null;
    this.speed = 0;
    this.progressRatio = 0;
    this._eta = null;
  }

  get progress() { return this.progressRatio; }
  get eta() { return this._eta; }

  cancel() {
    this.state = 'cancelled';
    if (this.child) killTree(this.child);
  }

  /**
   * yt-dlp has no pause, so pausing is a kill plus a promise to come back:
   * the child goes away and `--continue` picks the half-written file up on the
   * next run.
   *
   * The state is set BEFORE the kill, and not by way of cancel(). Going
   * through cancel() left the state at 'cancelled' for as long as it took the
   * child to die, and if the `close` handler ran inside that window the queue
   * was told the user had cancelled — so a pause dropped the download.
   */
  pause() {
    this.state = 'paused';
    if (this.child) killTree(this.child);
  }

  start() {
    // The queue hands this object out before it starts it, so a stop can
    // already have been asked for. Spawning anyway would leave yt-dlp writing
    // to a file nobody is waiting for.
    if (this.state === 'cancelled') return Promise.resolve({ cancelled: true });
    if (this.state === 'paused') return Promise.resolve({ paused: true });

    this.state = 'running';
    const args = ['--no-warnings', '--no-call-home', '--ignore-config', '--newline', '--no-part',
      '--no-playlist',
      // Carry on from whatever is already on disk. With --no-part the output
      // file is the real one, so a pause (which is a kill, see above) leaves a
      // partial file that yt-dlp can extend instead of fetching it all again.
      '--continue',
      // The protocols that end up here are the flaky ones — segmented DASH,
      // RTMP — where a dropped connection mid-fragment is routine. Giving up
      // on the first one fails downloads that had only stalled for a moment.
      '--retries', '10', '--fragment-retries', '10',
      '-o', this.outPath];
    if (this.formatId) args.push('-f', this.formatId);
    if (this.opts.ffmpegPath) args.push('--ffmpeg-location', this.opts.ffmpegPath);
    if (this.opts.cookieFile) args.push('--cookies', this.opts.cookieFile);
    else if (this.opts.cookiesFromBrowser) args.push('--cookies-from-browser', this.opts.cookiesFromBrowser);
    if (this.opts.proxy) args.push('--proxy', this.opts.proxy);
    if (this.opts.impersonate) args.push('--impersonate', 'chrome');
    if (this.opts.connections) args.push('--concurrent-fragments', String(this.opts.connections));
    args.push('--', this.url);

    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { windowsHide: true });
      this.child = child;
      // pause() and cancel() are synchronous and could have fired while the
      // command line was being assembled, when `this.child` was still null and
      // there was nothing for them to kill. Catch up here.
      if (this.state === 'cancelled' || this.state === 'paused') killTree(child);
      let tail = '';

      child.stdout.on('data', (d) => {
        for (const line of String(d).split(/\r?\n/)) this._parse(line);
      });
      child.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });
      child.on('error', (err) => {
        this.child = null;
        // A stop that is already in flight outranks a spawn failure: the user
        // asked for this to go away, and reporting it as a broken download
        // would put a red error on a task they simply paused.
        if (this.state === 'cancelled') return resolve({ cancelled: true });
        if (this.state === 'paused') return resolve({ paused: true });
        reject(err);
      });
      child.on('close', (code) => {
        this.child = null;
        if (this.state === 'cancelled') return resolve({ cancelled: true });
        if (this.state === 'paused') return resolve({ paused: true });
        if (code !== 0) {
          const msg = tail.split('\n').map((l) => l.replace(/^ERROR:\s*/i, '').trim())
            .filter(Boolean).pop();
          return reject(new Error(msg || `yt-dlp exited with code ${code}`));
        }
        this.state = 'done';
        this.progressRatio = 1;
        this.emit('done', { filePath: this.outPath, size: this.size });
        resolve({ filePath: this.outPath, size: this.size });
      });
    });
  }

  _parse(line) {
    //  [download]  43.2% of  118.47MiB at   4.12MiB/s ETA 00:16
    const m = /\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.]+)(\w+)(?:\s+at\s+([\d.]+)(\w+)\/s)?(?:\s+ETA\s+([\d:]+))?/.exec(line);
    if (m) {
      const pct = parseFloat(m[1]) / 100;
      const total = toBytes(parseFloat(m[2]), m[3]);
      this.progressRatio = pct;
      this.size = total;
      this.downloaded = Math.round(total * pct);
      this.speed = m[4] ? toBytes(parseFloat(m[4]), m[5]) : 0;
      this._eta = m[6] ? m[6].split(':').reduce((a, v) => a * 60 + Number(v), 0) : null;
      this.emit('progress', {
        downloaded: this.downloaded, size: this.size, speed: this.speed,
        progress: pct, eta: this._eta, connections: 1,
        segments: [{ start: 0, end: 1, pos: pct, done: pct, state: 'active' }],
        note: 'handled by yt-dlp',
      });
      return;
    }
    if (/\[Merger\]|\[ffmpeg\]/.test(line)) this.emit('stage', 'Merging tracks…');
    else if (/\[ExtractAudio\]/.test(line)) this.emit('stage', 'Extracting audio…');
  }
}

function toBytes(n, unit) {
  const u = String(unit || '').toUpperCase();
  const mult = u.startsWith('K') ? 1024 : u.startsWith('M') ? 1024 ** 2 : u.startsWith('G') ? 1024 ** 3 : 1;
  return Math.round(n * mult);
}

/** Which engine should handle a given format's URL. */
function engineFor(format) {
  const p = (format.protocol || '').toLowerCase();
  if (/m3u8/.test(p) || /\.m3u8([\/?#]|$)/i.test(format.url || '')) return 'hls';
  if (p === 'http' || p === 'https' || p === '') return 'http';
  return 'ytdlp'; // dash segments, rtmp, rtsp, ism, ...
}

module.exports = {
  extract, extractPlaylist, chooseFormats, YtDlpDownload, engineFor, labelFor,
  cookieHeaderFrom, mergeCookieHeaders, normaliseInfo,
};
