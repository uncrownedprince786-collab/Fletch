'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');

const { HttpDownload } = require('./http-download');
const { HlsDownload, inspect: inspectHls } = require('./hls');
const { DashDownload } = require('./dash');
const { TorrentDownload, isTorrentSource, nameFromMagnet, hasTrackers, configureClient, destroyClient } = require('./torrent');
const { probe } = require('./probe');
const ytdlp = require('./ytdlp');
const merge = require('./merge');
const {
  RateLimiter, sanitizeFilename, uniquePath, categoryFor, newId, isHttpUrl,
  looksLikeFileUrl, UA_DESKTOP,
} = require('./util');
const { filenameFromUrl } = require('./probe');
const { scrapePage } = require('./scrape');
const cookieJar = require('./cookies');
const { markDownload } = require('./motw');

const TERMINAL = new Set(['done', 'error', 'cancelled']);

// The most downloads that may run at once, whatever the setting says. Thirty
// is the ceiling the UI offers; past it the sockets, the disk heads and the
// progress pulse all cost more than the extra parallelism wins back.
const MAX_CONCURRENT_CEILING = 30;
const DEFAULT_CONCURRENT = 30;

// How many links may be inspected at once. Analysis is cheap, but each one may
// start a yt-dlp process, so this is the brake that keeps thirty queued links
// from spawning thirty interpreters at the same moment.
const MAX_ANALYSING = 6;

/**
 * How two links are judged to be the same download.
 *
 * The fragment is the browser's business and never reaches the server, so
 * `file.zip#part2` and `file.zip` are one file. A magnet is identified by its
 * info hash alone: the display name and the tracker list it carries vary from
 * one site to the next while the content does not. Everything else is
 * compared as written — a query string usually is part of the address.
 */
function dedupeKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const magnet = /xt=urn:btih:([a-z0-9]+)/i.exec(raw);
  if (magnet) return `btih:${magnet[1].toLowerCase()}`;
  try {
    const u = new URL(raw);
    u.hash = '';
    return u.toString();
  } catch {
    return raw;
  }
}

/** Headers minus anything that carries a live session. */
function stripSession(headers) {
  if (!headers) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    // Everything here is a credential of some kind. A Cookie or a bearer token
    // belongs in memory for the life of one download and has no business
    // sitting in a plain JSON file that outlives it.
    if (/^(cookie|set-cookie|authorization|proxy-authorization|x-csrf-token|x-api-key|x-auth-token)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The queue.
 *
 * Owns every download's lifecycle: works out what a URL actually is, picks the
 * engine that can fetch it, respects the concurrency and speed limits, keeps
 * the on-disk record in step, and tells the UI what changed.
 */
class DownloadManager extends EventEmitter {
  constructor(opts) {
    super();
    this.store = opts.store;                 // JsonStore for tasks
    this.settings = opts.settings;           // JsonStore for settings
    this.binaries = opts.binaries;
    this.limiter = new RateLimiter(0);
    // Working files live well away from the user's download folder. Nobody
    // wants a .fletch-tmp sitting next to their video.
    this.tmpDir = opts.tmpDir || path.join(os.tmpdir(), 'fletch-work');

    this.tasks = new Map();
    this._live = new Map();   // task id -> { dl, run } for the run that owns it
    // Bumped for every attempt at a task. A run that finishes after its task
    // has already been started again must not tidy up the newer run's state —
    // that is how a resumed download ends up with nothing listening to its
    // pause button.
    this._runSeq = 0;
    // Live session cookies, kept in memory only. These are as sensitive as a
    // password and have no business sitting in a plain JSON file, so they are
    // never persisted; after a restart the browser supplies them again.
    this._cookies = new Map();
    this._analysing = 0;
    this._dirty = false;
    this._flushTimer = null;

    this._restore();
    this.applySettings();

    // The UI only needs a steady pulse, not an event per chunk.
    this._pulse = setInterval(() => this._flush(), 400);
    // Electron keeps the main process alive by itself, so this timer never
    // needs to. Left referenced it is the one handle that stops a plain node
    // process exiting, which makes the manager awkward to test.
    this._pulse.unref?.();

    this.sweep().catch(() => { /* tidying is never worth failing startup over */ });
  }

  // ---- settings ------------------------------------------------------------

  get maxConcurrent() {
    const want = Number(this.settings.get('maxConcurrent', DEFAULT_CONCURRENT)) || DEFAULT_CONCURRENT;
    return Math.max(1, Math.min(MAX_CONCURRENT_CEILING, want));
  }

  get connections() { return Math.max(1, Math.min(32, this.settings.get('connections', 16))); }
  get downloadDir() {
    return this.settings.get('downloadDir') || path.join(os.homedir(), 'Downloads', 'Fletch');
  }

  applySettings() {
    const kbps = Number(this.settings.get('speedLimitKbps', 0)) || 0;
    this.limiter.setLimit(kbps > 0 ? kbps * 1024 : 0);
    this.binaries.setOverrides({
      'yt-dlp': this.settings.get('ytdlpPath', ''),
      ffmpeg: this.settings.get('ffmpegPath', ''),
    });

    // Torrent privacy. Upload is capped in KB/s; 0 means "leave it uncapped",
    // because starving upload starves the download that depends on it.
    const privacy = this.torrentPrivacy;
    const uploadKbps = Number(this.settings.get('torrentUploadKbps', 0)) || 0;
    configureClient({
      dht: privacy.dht,
      lsd: privacy.lsd,
      utPex: privacy.utPex,
      natUpnp: privacy.natUpnp,
      natPmp: privacy.natPmp,
      uploadLimit: uploadKbps > 0 ? uploadKbps * 1024 : -1,
      maxConns: this.torrentConnections,
    });
  }

  /** What the torrent client is allowed to do. Off means private. */
  get torrentPrivacy() {
    return {
      dht: this.settings.get('torrentDht', false) === true,
      lsd: this.settings.get('torrentLsd', false) === true,
      utPex: this.settings.get('torrentPex', false) === true,
      // UPnP stays on for speed; the mapping is released when the queue empties.
      natUpnp: this.settings.get('torrentUpnp', true) !== false,
      natPmp: this.settings.get('torrentUpnp', true) !== false,
    };
  }

  /**
   * A connection pool that grows with the queue. One torrent at 80 peers is
   * plenty; ten torrents sharing one pool is not.
   */
  get torrentConnections() {
    const perTorrent = Number(this.settings.get('torrentMaxPeers', 80)) || 80;
    return Math.max(40, Math.min(160, perTorrent * Math.ceil(this.maxConcurrent / 3)));
  }

  targetFolder(category) {
    const base = this.downloadDir;
    if (!this.settings.get('sortIntoCategories', true)) return base;
    const folders = {
      video: 'Video', audio: 'Audio', documents: 'Documents',
      archives: 'Archives', programs: 'Programs', images: 'Images',
      torrents: 'Torrents', other: 'Other',
    };
    return path.join(base, folders[category] || 'Other');
  }

  // ---- persistence ---------------------------------------------------------

  _restore() {
    const saved = this.store.get('tasks', []);
    for (const raw of saved) {
      const task = { ...raw };
      // Anything that was mid-flight when we closed comes back paused, not lying.
      if (!TERMINAL.has(task.state)) {
        task.state = task.state === 'queued' ? 'queued' : 'paused';
        task.speed = 0;
        task.connections = 0;
        task.stage = '';
      }
      // These describe a request made to a run that no longer exists.
      task.pauseRequested = false;
      task.forceStart = false;
      this.tasks.set(task.id, task);
    }
  }

  _persist() {
    const list = [...this.tasks.values()].map((t) => {
      const { segments, ...rest } = t;
      return {
        ...rest,
        speed: 0,
        connections: 0,
        // A Cookie header is a live session. It is wanted in memory for the
        // duration of the download and has no business being written to a
        // plain file that survives it.
        headers: stripSession(rest.headers),
        pageHeaders: stripSession(rest.pageHeaders),
        parts: (rest.parts || []).map((p) => ({ ...p, headers: stripSession(p.headers) })),
      };
    });
    this.store.set('tasks', list);
  }

  _touch(task) {
    this._dirty = true;
    if (task) task.updatedAt = Date.now();
  }

  _flush() {
    if (!this._dirty) return;
    this._dirty = false;
    this.emit('tasks', this.list());
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id) { return this.tasks.get(id) || null; }

  stats() {
    let speed = 0;
    let active = 0;
    let queued = 0;
    let paused = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'running') { speed += t.speed || 0; active++; }
      else if (t.state === 'queued' || t.state === 'analyzing') queued++;
      else if (t.state === 'paused') paused++;
    }
    return {
      speed, active, queued, paused,
      total: this.tasks.size,
      maxConcurrent: this.maxConcurrent,
      allPaused: this.settings.get('paused', false) === true,
      limitKbps: Number(this.settings.get('speedLimitKbps', 0)) || 0,
    };
  }

  /**
   * Clear away working files nobody owns any more: scratch folders belonging to
   * tasks that are gone, half-written merges, and the `.fletch-tmp` folders
   * that earlier versions left inside the download folder.
   */
  async sweep() {
    const live = new Set([...this.tasks.keys()]);

    const entries = await fsp.readdir(this.tmpDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (live.has(entry.name)) continue;
      await fsp.rm(path.join(this.tmpDir, entry.name), { recursive: true, force: true }).catch(() => {});
    }

    const roots = new Set([this.downloadDir]);
    for (const t of this.tasks.values()) if (t.folder) roots.add(t.folder);
    for (const root of roots) {
      const kids = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const kid of kids) {
        if (kid.isDirectory() && kid.name === '.fletch-tmp') {
          await fsp.rm(path.join(root, kid.name), { recursive: true, force: true }).catch(() => {});
        } else if (kid.isDirectory()) {
          const grandkids = await fsp.readdir(path.join(root, kid.name), { withFileTypes: true }).catch(() => []);
          for (const g of grandkids) {
            if (g.isDirectory() && g.name === '.fletch-tmp') {
              await fsp.rm(path.join(root, kid.name, g.name), { recursive: true, force: true }).catch(() => {});
            }
          }
        }
      }
    }
  }

  // ---- adding --------------------------------------------------------------

  /**
   * Take a URL and make a task out of it. Returns immediately; the slow part
   * (asking the server or yt-dlp what this actually is) runs in the background
   * and fills the details in as they arrive.
   */
  async add(url, opts = {}) {
    url = String(url || '').trim();
    const torrentish = isTorrentSource(url);
    if (!isHttpUrl(url) && !torrentish) {
      throw new Error('That is not a link Fletch can take — use http, https or a magnet link.');
    }

    if (!opts.allowDuplicate) {
      // Same link, already in hand. A fragment never changes what is fetched,
      // and the browser add-on, the clipboard watcher and a second launch can
      // all offer the same address within a second of each other — which is
      // how a list fills up with copies of one file.
      const key = dedupeKey(url);
      const existing = [...this.tasks.values()].find(
        (t) => !TERMINAL.has(t.state)
          && (dedupeKey(t.sourceUrl) === key || dedupeKey(t.url) === key)
      );
      if (existing) return existing;
    }

    const task = {
      id: newId(),
      sourceUrl: url,
      url,
      title: '',
      filename: '',
      filePath: '',
      folder: '',
      category: 'other',
      kind: 'file',
      engine: 'http',
      state: 'analyzing',
      stage: 'Looking at the link…',
      size: null,
      downloaded: 0,
      speed: 0,
      progress: 0,
      eta: null,
      connections: 0,
      segments: [],
      error: '',
      thumbnail: '',
      duration: 0,
      uploader: '',
      formatLabel: '',
      parts: [],
      partIndex: 0,
      headers: opts.headers || {},
      // Kept, not just acted on: a failure later needs to know this started
      // life as a page rather than a direct link.
      forceVideo: Boolean(opts.forceVideo),
      maxHeight: opts.maxHeight || Number(this.settings.get('maxHeight', 0)) || 0,
      audioOnly: Boolean(opts.audioOnly),
      autoStart: opts.autoStart !== false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: 0,
    };

    if (Array.isArray(opts.cookies) && opts.cookies.length) {
      this._cookies.set(task.id, opts.cookies);
      task.hasCookies = true;
    }

    this.tasks.set(task.id, task);
    this._touch(task);
    this._persist();

    this._analyse(task, opts).catch((err) => this._fail(task, err));

    if (opts.wait) {
      // Wait for the download to finish (or fail) before returning.
      await new Promise((resolve, reject) => {
        const check = () => {
          if (TERMINAL.has(task.state)) {
            if (task.state === 'done') resolve(task);
            else reject(new Error(task.error || 'Download failed'));
          } else {
            setTimeout(check, 500);
          }
        };
        check();
      });
    }

    return task;
  }

  async _analyse(task, opts) {
    // A handful at a time: analysis is cheap but yt-dlp startup is not.
    while (this._analysing >= MAX_ANALYSING) {
      await new Promise((r) => setTimeout(r, 120));
      // Paused or thrown away while it waited its turn; nothing to inspect.
      if (!this.tasks.has(task.id) || TERMINAL.has(task.state)) return;
    }
    if (task.pauseRequested) {
      task.state = 'paused';
      task.stage = '';
      this._touch(task);
      return;
    }
    this._analysing++;
    try {
      if (isTorrentSource(task.sourceUrl)) {
        this._setupTorrent(task);
        task.state = task.pauseRequested ? 'paused' : 'queued';
        task.stage = '';
        this._touch(task);
        this._persist();
        this._drain();
        return;
      }

      // Present the browser's session from the first request onwards: some
      // hosts answer a probe quite differently to a stranger.
      const jar = this._cookies.get(task.id);
      if (jar) {
        const header = cookieJar.toHeader(cookieJar.forUrl(jar, task.url));
        if (header) task.headers = { ...task.headers, Cookie: header };
      }

      let info = null;
      if (!opts.forceVideo) {
        try { info = await probe(task.url, { headers: task.headers }); }
        catch (err) { task.probeError = err.message; }
      }

      // When the server answers, its content type decides. When it refuses to
      // answer at all — which plenty of file hosts do for links tied to one
      // IP and a short window — the shape of the URL decides instead. Sending
      // a perfectly good .mp4 link to the video extractor because a probe was
      // rejected is how a working download becomes "unsupported URL".
      const fileish = looksLikeFileUrl(task.url);
      const looksLikePage = info
        ? /text\/html|application\/xhtml/.test(info.mime || '')
        : !fileish;

      if (info && info.isPlaylist) {
        if (/\.mpd([\/?#]|$)/i.test(task.url)) {
          await this._setupDash(task, info);
        } else {
          await this._setupHls(task, info);
        }
      } else if (opts.forceVideo || looksLikePage) {
        await this._setupVideo(task, opts);
      } else if (info) {
        await this._setupFile(task, info);
      } else {
        this._setupUnprobedFile(task);
      }

      // A pause that arrived while the link was being inspected is honoured
      // here rather than being lost: the task is ready to run, and waits.
      task.state = task.pauseRequested ? 'paused' : 'queued';
      task.stage = '';
      this._touch(task);
      this._persist();
      this._drain();
    } finally {
      this._analysing--;
    }
  }

  async _setupFile(task, info) {
    task.kind = 'file';
    task.engine = 'http';
    task.url = info.url;
    task.title = task.title || info.filename;
    task.size = info.size;
    task.acceptRanges = info.acceptRanges;
    // Kept so a resume can ask the server whether this is still the same file
    // before it trusts a single byte of what is already on disk.
    task.validator = info.etag || info.lastModified || '';
    if (info.cookies) task.headers = { ...task.headers, Cookie: info.cookies };
    this._assignPath(task, info.filename);
  }

  async _setupHls(task, info) {
    task.kind = 'video';
    task.url = info.url;
    const base = sanitizeFilename((task.title || info.filename || 'stream').replace(/\.(m3u8|mpd)$/i, ''));
    task.title = task.title || base;

    let plan = null;
    try {
      plan = await inspectHls(info.url, { headers: task.headers, preferHeight: task.maxHeight });
    } catch {
      // Could not read the master playlist; let the HLS engine try it directly.
    }

    if (!plan) {
      task.engine = 'hls';
      task.formatLabel = 'HLS stream';
      this._assignPath(task, `${base}.ts`);
      return;
    }

    const quality = plan.height ? `${plan.height}p` : 'HLS';
    const ffmpeg = await this.binaries.resolve('ffmpeg');

    if (plan.audioUrl && ffmpeg) {
      // Picture and sound live in separate playlists: fetch both, then join.
      task.engine = 'merge';
      task.formatLabel = `${quality} stream + separate audio, merged`;
      task.parts = [
        { role: 'video', url: plan.videoUrl, engine: 'hls', ext: plan.container, headers: task.headers, size: null, filePath: '', done: false },
        { role: 'audio', url: plan.audioUrl, engine: 'hls', ext: plan.container, headers: task.headers, size: null, filePath: '', done: false },
      ];
      this._assignPath(task, `${base}.mp4`);
      return;
    }

    task.engine = 'hls';
    task.url = plan.videoUrl;
    task.formatLabel = plan.audioUrl
      ? `${quality} stream — install ffmpeg to get the sound track too`
      : `${quality} stream`;
    this._assignPath(task, `${base}.${plan.container === 'mp4' ? 'mp4' : 'ts'}`);
  }

  async _setupDash(task, info) {
    task.kind = 'video';
    task.engine = 'dash';
    task.url = info.url || task.url;
    const base = sanitizeFilename((task.title || (info.filename || 'stream')).replace(/\.mpd$/i, ''));
    task.title = task.title || base;
    task.formatLabel = 'DASH stream';
    this._assignPath(task, `${base}.mp4`);
  }

  /**
   * A link that plainly names a file, from a server that would not describe
   * it. The downloader finds out the size and whether ranges work when it
   * actually connects, so nothing is lost by not knowing yet.
   */
  _setupUnprobedFile(task) {
    task.kind = 'file';
    task.engine = 'http';
    task.size = null;
    task.acceptRanges = undefined;
    const name = sanitizeFilename(filenameFromUrl(task.url) || 'download');
    task.title = task.title || name;
    task.formatLabel = '';
    this._assignPath(task, name);
  }

  /**
   * Media found by reading the page rather than by an extractor. The page URL
   * becomes the Referer, which many hosts insist on before serving the file.
   */
  async _setupFromScrape(task, found) {
    task.kind = 'video';
    task.pageUrl = found.pageUrl;
    task.headers = { ...task.headers, Referer: found.pageUrl };
    task.foundOnPage = found.alternatives;
    const pageTitle = found.title ? sanitizeFilename(found.title) : '';

    if (/\.m3u8([\/?#]|$)/i.test(found.url)) {
      task.title = pageTitle || task.title;
      await this._setupHls(task, { url: found.url, filename: pageTitle || 'stream' });
      task.formatLabel = `${task.formatLabel} · found on the page`;
      return;
    }
    if (/\.mpd([\/?#]|$)/i.test(found.url)) {
      task.title = pageTitle || task.title;
      await this._setupDash(task, { url: found.url, filename: pageTitle || 'stream' });
      task.formatLabel = `${task.formatLabel} · found on the page`;
      return;
    }

    const info = await probe(found.url, { headers: task.headers }).catch(() => null);
    if (info) {
      await this._setupFile(task, info);
      if (pageTitle) {
        // The page's own title beats a CDN's filename, but keep the extension.
        const ext = path.extname(task.filename) || path.extname(info.filename) || '.mp4';
        task.title = pageTitle;
        this._assignPath(task, `${pageTitle}${ext}`);
      }
    } else {
      task.url = found.url;
      this._setupUnprobedFile(task);
      if (pageTitle) task.title = pageTitle;
    }
    // _setupFile and _setupUnprobedFile both call this a plain file. It came
    // off a video page, and the UI should keep treating it as one.
    task.kind = 'video';
    task.formatLabel = 'Found on the page';
  }

  _setupTorrent(task) {
    task.kind = 'torrent';
    task.engine = 'torrent';
    // A torrent may be a whole folder, so it gets its own place rather than
    // being filed by the extension of a name we do not know yet.
    task.category = 'torrents';
    task.folder = this.settings.get('sortIntoCategories', true)
      ? path.join(this.downloadDir, 'Torrents')
      : this.downloadDir;
    fs.mkdirSync(task.folder, { recursive: true });
    task.title = task.title || nameFromMagnet(task.sourceUrl) || 'Torrent';
    task.filename = task.title;
    task.filePath = path.join(task.folder, task.filename);
    task.formatLabel = 'Torrent';
    task.parts = [];
  }

  async _setupVideo(task, opts) {
    const bin = await this.binaries.resolve('yt-dlp');
    let info = null;
    // The headers the page itself came with, before any format's own are
    // merged in, so that picking another quality later starts from these.
    if (!task.pageHeaders) task.pageHeaders = { ...task.headers };
    let extractError = null;

    if (bin) {
      task.stage = 'Reading the page…';
      this._touch(task);

      // yt-dlp takes cookies as a file, not a header. The extension's are
      // preferred over reading the browser's own store, which current Chrome
      // encrypts specifically to stop other programs doing that.
      const jar = this._cookies.get(task.id);
      let cookieFile = null;
      try {
        cookieFile = await cookieJar.writeCookieFile(jar, path.join(this.tmpDir, task.id), 'session');
      } catch { /* carry on without them */ }

      try {
        info = await ytdlp.extract(bin, task.url, {
          cookieFile: cookieFile || undefined,
          cookiesFromBrowser: cookieFile
            ? undefined
            : (this.settings.get('cookiesFromBrowser', '') || undefined),
          proxy: this.settings.get('proxy', '') || undefined,
        });
      } catch (err) {
        extractError = err;
      } finally {
        if (cookieFile) await fsp.rm(cookieFile, { force: true }).catch(() => {});
      }
    }

    // yt-dlp covers the sites it knows. For the rest — embed pages, file
    // lockers, one-off hosts — read the page and find the player's source.
    if (!info || !(info.formats || []).length) {
      task.stage = 'Looking for media on the page…';
      this._touch(task);
      const found = await scrapePage(task.url, { headers: task.headers }).catch(() => null);
      if (found) return this._setupFromScrape(task, found);

      if (!bin) {
        throw new Error('This link is a web page. Fletch found no media on it, and the yt-dlp helper is not installed — add it from Settings to cover far more sites.');
      }

      // Being bounced to a sign-in or onboarding page is a specific, common
      // failure, and "Unsupported URL" is a misleading way to report it.
      const message = (extractError && extractError.message) || '';
      if (/login|signin|sign-in|onboarding|redirect_after_login|consent|age.?gate|private/i.test(message)) {
        const using = this.settings.get('cookiesFromBrowser', '');
        throw new Error(
          using
            ? `That page wants you signed in, and the ${using} cookies Fletch is using were not accepted. Close ${using} and try again, or open the post directly rather than from a feed.`
            : 'That page wants you signed in. Turn on Settings → Browser → "Sign in as you, using your browser’s cookies", then try again.'
        );
      }
      if (/unsupported url/i.test(message)) {
        throw new Error(
          `No video was found at that address. ${/\/(home|explore|feed)\b/i.test(task.url)
            ? 'It points at a feed rather than a particular post — open the post itself and try again.'
            : 'The site may need you signed in, or may not expose a downloadable stream.'}`
        );
      }
      throw extractError || new Error('No downloadable video was found on that page.');
    }

    task.kind = 'video';
    task.title = info.title;
    task.thumbnail = info.thumbnail;
    task.duration = info.duration;
    task.uploader = info.uploader;
    task.extractor = info.extractor;
    task.pageUrl = info.webpageUrl || task.sourceUrl;
    task.availableFormats = info.formats
      .filter((f) => f.hasVideo || f.hasAudio)
      .map((f) => ({ id: f.id, label: f.label, height: f.height, size: f.size, hasAudio: f.hasAudio, hasVideo: f.hasVideo }));

    const ffmpeg = await this.binaries.resolve('ffmpeg');
    const choice = ytdlp.chooseFormats(info, {
      maxHeight: task.maxHeight,
      audioOnly: task.audioOnly,
      canMerge: Boolean(ffmpeg),
      formatId: task.preferredFormat || '',
    });
    task.formatLabel = choice.reason;
    // The page needed Chrome's fingerprint to read; yt-dlp will need it again
    // if it ever has to fetch the media itself.
    task.impersonate = Boolean(info.impersonated);
    // What to ask yt-dlp for if the site turns Fletch's own engine away.
    task.ytdlpFallbackFormat = choice.needsMerge
      ? `${choice.video.id}+${choice.audio.id}`
      : (choice.video || choice.audio).id;
    task.triedYtdlp = false;

    const main = choice.video || choice.audio;
    const container = task.audioOnly
      ? (choice.audio.ext || 'm4a')
      : (choice.needsMerge ? (main.ext === 'webm' ? 'webm' : 'mp4') : (main.ext || 'mp4'));
    const baseName = sanitizeFilename(info.title || 'video');
    this._assignPath(task, `${baseName}.${container}`);

    // A protocol our engine cannot speak means handing the whole job to yt-dlp.
    const engines = [choice.video, choice.audio].filter(Boolean).map(ytdlp.engineFor);
    if (engines.includes('ytdlp')) {
      task.engine = 'ytdlp';
      task.ytdlpFormat = choice.needsMerge
        ? `${choice.video.id}+${choice.audio.id}`
        : main.id;
      task.parts = [];
      return;
    }

    // The headers yt-dlp says this format needs, plus any session cookies it
    // picked up reading the page, on top of what the browser handed over.
    const headersFor = (f) => {
      const merged = { ...task.headers, ...(f.headers || {}) };
      const cookie = ytdlp.mergeCookieHeaders(task.headers.Cookie, f.cookies);
      if (cookie) merged.Cookie = cookie;
      return merged;
    };
    const mkPart = (f, role) => ({
      role,
      url: f.url,
      engine: ytdlp.engineFor(f),
      size: f.size,
      ext: f.ext,
      chunkSize: f.chunkSize || 0,
      headers: headersFor(f),
      filePath: '',
      done: false,
    });

    if (choice.needsMerge) {
      task.engine = 'merge';
      task.parts = [mkPart(choice.video, 'video'), mkPart(choice.audio, 'audio')];
    } else {
      task.engine = ytdlp.engineFor(main);
      task.url = main.url;
      task.headers = headersFor(main);
      task.size = main.size;
      task.chunkSize = main.chunkSize || 0;
      // yt-dlp's figure can be an estimate; the server's own answer at
      // download time is the one to lay the file out by.
      task.acceptRanges = undefined;
      task.parts = [];
    }

    task.size = task.size || (task.parts.length
      ? task.parts.reduce((a, p) => a + (p.size || 0), 0) || null
      : null);
  }

  _assignPath(task, filename) {
    const name = sanitizeFilename(filename || 'download');
    task.category = categoryFor(name);
    task.folder = this.targetFolder(task.category);
    fs.mkdirSync(task.folder, { recursive: true });
    task.filePath = uniquePath(task.folder, name);
    task.filename = path.basename(task.filePath);
    if (!task.title) task.title = task.filename;
  }

  // ---- queue ---------------------------------------------------------------

  /**
   * Start whatever the limit has room for.
   *
   * "Pause all" is a setting rather than a state on each task, so it used to
   * sit in front of this gate and swallow every later start — including the
   * one the user made by hand on a single download, which then waited in the
   * queue forever with no way to explain itself. A task the user has
   * deliberately resumed carries `forceStart` and goes past that gate.
   */
  _drain() {
    const allPaused = this.settings.get('paused', false) === true;
    let running = [...this.tasks.values()].filter((t) => t.state === 'running').length;
    if (running >= this.maxConcurrent) return;

    const queued = [...this.tasks.values()]
      .filter((t) => t.state === 'queued'
        && t.autoStart !== false
        && !t.pauseRequested
        && !this._live.has(t.id)
        && (!allPaused || t.forceStart))
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const task of queued) {
      if (running >= this.maxConcurrent) break;
      running++;
      this._start(task);
    }
  }

  _start(task) {
    // One run per task. Without this, a resume that lands while the previous
    // run is still unwinding gives a task two downloaders writing the same
    // file, and only one of them reachable from the pause button.
    if (this._live.has(task.id)) return;
    if (task.pauseRequested) {
      task.state = 'paused';
      task.speed = 0;
      task.connections = 0;
      this._touch(task);
      return;
    }

    const run = ++this._runSeq;
    task.runId = run;
    task.forceStart = false;
    task.state = 'running';
    task.error = '';
    task.startedAt = task.startedAt || Date.now();
    this._touch(task);
    // Claimed before the first await, so a second _drain in the same tick
    // cannot start the same task twice.
    this._live.set(task.id, { run, dl: null });

    this._run(task)
      .then((res) => {
        // Overtaken: the task was restarted while this run was finishing, and
        // the newer run owns its state now.
        if (task.runId !== run) return;
        if (res && res.cancelled) return;
        if (res && res.paused) {
          task.state = 'paused';
          task.speed = 0;
          task.connections = 0;
          task.stage = '';
          this._touch(task);
          return;
        }
        this._complete(task);
      })
      .catch((err) => { if (task.runId === run) this._fail(task, err); })
      .finally(() => {
        const held = this._live.get(task.id);
        if (held && held.run === run) this._live.delete(task.id);
        this._persist();
        this._drain();
      });
  }

  /** The downloader currently driving a task, if this run still owns it. */
  _liveOf(id) {
    const held = this._live.get(id);
    return held ? held.dl : null;
  }

  async _run(task) {
    switch (task.engine) {
      case 'torrent': return this._runTorrent(task);
      case 'merge': return this._runMerge(task);
      case 'hls': return this._runHls(task, task.url, task.filePath, true);
      case 'dash': return this._runDash(task);
      case 'ytdlp': return this._runYtDlp(task);
      default: return this._runHttp(task, task.url, task.filePath, task.headers);
    }
  }

  _wire(task, dl, offset = 0, totalOverride = null) {
    dl.on('progress', (p) => {
      task.downloaded = offset + (p.downloaded || 0);
      task.speed = p.speed || 0;
      task.connections = p.connections || 0;
      task.segments = p.segments || [];
      task.note = [p.note, task.noteExtra].filter(Boolean).join(' · ');
      const total = totalOverride || (p.size ? offset + p.size : null);
      if (total) task.size = total;
      task.progress = task.size ? Math.min(1, task.downloaded / task.size) : (p.progress || 0);
      task.eta = p.eta;
      this._touch(task);
    });
    dl.on('retry', (r) => { task.stage = `Reconnecting (attempt ${r.attempt})…`; this._touch(task); });
    dl.on('throttled', (t) => {
      task.warning = `This server only allows ${t.connections} connection${t.connections > 1 ? 's' : ''} at a time, so Fletch eased off from ${t.requested}.`;
      this._touch(task);
    });
    dl.on('stage', (s) => { task.stage = s; this._touch(task); });
    dl.on('warning', (w) => { task.warning = w; this._touch(task); });

    const held = this._live.get(task.id);
    if (held && held.run === task.runId) held.dl = dl;
    // A pause that arrived between runs — while a probe was in flight, or
    // between the two tracks of a merge — is applied the moment there is
    // something to apply it to, rather than being quietly dropped.
    if (task.pauseRequested) { try { dl.pause(); } catch { /* not started yet */ } }
  }

  async _runHttp(task, url, filePath, headers, offset = 0, opts = {}) {
    let size = opts.size !== undefined ? opts.size : task.size;
    let acceptRanges = opts.acceptRanges !== undefined ? opts.acceptRanges : task.acceptRanges;
    let validator = null;
    if (size == null || acceptRanges === undefined) {
      const info = await probe(url, { headers }).catch(() => null);
      // The server's answer beats an extractor's estimate: laying the file out
      // at a guessed size would truncate it or pad it with zeros.
      if (info) {
        size = info.size || size;
        acceptRanges = info.acceptRanges;
        validator = info.etag || info.lastModified || null;
      }
    }
    if (task.pauseRequested) return { paused: true };
    // A host that turns Node away is retried on Chromium's network stack by
    // the request layer itself, with byte ranges and every worker intact, so
    // there is no single-stream fallback to make here.
    const dl = new HttpDownload({
      url, filePath, size, acceptRanges,
      headers: { ...headers, 'User-Agent': headers['User-Agent'] || UA_DESKTOP },
      connections: task.connectionsOverride || this.connections,
      chunkSize: opts.chunkSize !== undefined ? opts.chunkSize : (task.chunkSize || 0),
      limiter: this.limiter,
      stallMs: Math.max(5, Number(this.settings.get('stallSeconds', 90)) || 90) * 1000,
      // What a resume matches itself against. A media URL handed over by an
      // extractor is signed and short-lived, so the next attempt at the same
      // file arrives under a different address — matching on the URL threw
      // away a half-finished download every single time. The task and the
      // role within it do not change, and the size and validator still have
      // to agree before a byte of the old file is trusted.
      resumeKey: opts.resumeKey || `${task.id}:${opts.role || 'main'}`,
      validator: validator || task.validator || null,
    });
    this._wire(task, dl, offset);
    dl.on('upgraded', (u) => {
      // Found out the size mid-stream and split the file up after all.
      if (!task.parts.length) { task.acceptRanges = true; task.size = u.size; }
      this._touch(task);
    });
    return dl.start();
  }

  async _runHls(task, url, filePath, remux, opts = {}) {
    const dl = new HlsDownload({
      url, filePath,
      headers: opts.headers || task.headers,
      connections: Math.min(24, (task.connectionsOverride || this.connections) * 2),
      preferHeight: task.maxHeight,
    });
    this._wire(task, dl, opts.offset || 0);
    const res = await dl.start();
    if (res && (res.cancelled || res.paused)) return res;

    // Repacking can take a while, and nothing is holding a downloader during
    // it, so a pause asked for as the last segment landed is honoured here
    // rather than after a minute of ffmpeg.
    if (task.pauseRequested) return { paused: true };

    if (remux && this.settings.get('remuxHls', true)) {
      const ffmpeg = await this.binaries.resolve('ffmpeg');
      if (ffmpeg) {
        task.stage = 'Repacking as MP4…';
        this._touch(task);
        const mp4 = task.filePath.replace(/\.ts$/i, '.mp4');
        // An fMP4 stream is already named .mp4, so remux through a temp file
        // rather than asking ffmpeg to read and write the same path.
        const scratch = `${mp4}.remux.mp4`;
        try {
          await merge.remuxToMp4(ffmpeg, task.filePath, scratch);
          await fsp.rm(task.filePath, { force: true });
          await merge.replace(scratch, mp4);
          task.filePath = mp4;
          task.filename = path.basename(mp4);
          const stat = await fsp.stat(mp4);
          task.size = stat.size;
        } catch {
          await fsp.rm(scratch, { force: true }).catch(() => {});
          // Keep the .ts: it plays fine, it just seeks poorly.
          task.warning = 'Saved as .ts — ffmpeg could not repack it as MP4.';
        }
        task.stage = '';
      }
    }
    return res;
  }

  async _runDash(task) {
    const dl = new DashDownload({
      url: task.url,
      filePath: task.filePath,
      headers: task.headers,
      connections: Math.min(24, (task.connectionsOverride || this.connections) * 2),
    });
    this._wire(task, dl);
    const res = await dl.start();
    if (res && (res.cancelled || res.paused)) return res;
    return res;
  }

  async _runTorrent(task) {
    const privacy = this.torrentPrivacy;
    // A magnet with no tracker links has nothing but the DHT to ask, so DHT is
    // borrowed for that download alone. Everything else stays private.
    const trackerless = isTorrentSource(task.sourceUrl) && !hasTrackers(task.sourceUrl);
    const useDht = trackerless && !privacy.dht;
    if (useDht) task.noteExtra = 'No trackers in this link — DHT used for this download.';

    const dl = new TorrentDownload({
      url: task.sourceUrl,
      dir: task.folder,
      maxConns: this.torrentConnections,
      addPeers: task.addPeers || [],
      announce: task.announce,
      useDht,
      metadataTimeout: Math.max(10, Number(this.settings.get('torrentMetadataSeconds', 90)) || 90) * 1000,
    });

    // The real name only shows up once peers hand over the metadata.
    dl.on('meta', (meta) => {
      task.title = meta.name || task.title;
      task.filename = meta.name || task.filename;
      task.filePath = path.join(task.folder, meta.name || task.filename);
      task.size = meta.size;
      task.formatLabel = meta.files > 1 ? `Torrent · ${meta.files} files` : 'Torrent';
      // A torrent belongs under Torrents whatever it happens to contain.
      // Filing a single-file torrent of a .mkv under Video just loses it.
      task.category = 'torrents';
      this._touch(task);
      this._persist();
    });

    this._wire(task, dl);
    let res;
    try {
      res = await dl.start();

      // Seeding is opt-in: most people want the file, not an upload obligation.
      if (res && res.filePath && !this.settings.get('keepSeeding', false)) {
        await dl.stopSeeding().catch(() => {});
      }
    } finally {
      // Nothing left to share: drop the client so the listening port closes and
      // the router mapping goes with it. Downloads in flight keep their own,
      // and a torrent that only paused still needs its client to resume.
      const pausedHere = Boolean(res && res.paused);
      const stillSeeding = this.settings.get('keepSeeding', false) === true;
      if (!pausedHere && !stillSeeding && !this._hasLiveTorrents(task.id)) {
        await destroyClient().catch(() => {});
      }
    }
    return res;
  }

  /** Any torrent still using the client, ignoring the one that just stopped. */
  _hasLiveTorrents(exceptId = '') {
    for (const task of this.tasks.values()) {
      if (task.id === exceptId) continue;
      if (task.engine === 'torrent' && (task.state === 'running' || task.state === 'paused')) return true;
    }
    return false;
  }

  async _runYtDlp(task) {
    const bin = await this.binaries.resolve('yt-dlp');
    if (!bin) throw new Error('yt-dlp is needed for this link. Install it from Settings.');
    const ffmpeg = await this.binaries.resolve('ffmpeg');
    const jar = this._cookies.get(task.id);
    let cookieFile = null;
    try {
      cookieFile = await cookieJar.writeCookieFile(jar, path.join(this.tmpDir, task.id), 'session');
    } catch { /* carry on without them */ }

    const dl = new ytdlp.YtDlpDownload({
      ytdlpPath: bin,
      cookieFile: cookieFile || undefined,
      ffmpegPath: ffmpeg ? path.dirname(ffmpeg) : undefined,
      url: task.pageUrl || task.sourceUrl,
      filePath: task.filePath,
      formatId: task.ytdlpFormat,
      connections: this.connections,
      cookiesFromBrowser: this.settings.get('cookiesFromBrowser', '') || undefined,
      proxy: this.settings.get('proxy', '') || undefined,
      impersonate: Boolean(task.impersonate),
    });
    this._wire(task, dl);
    try {
      return await dl.start();
    } finally {
      if (cookieFile) await fsp.rm(cookieFile, { force: true }).catch(() => {});
    }
  }

  /** Separate video and audio streams, fetched in turn then stitched together. */
  async _runMerge(task) {
    const ffmpeg = await this.binaries.resolve('ffmpeg');
    if (!ffmpeg) throw new Error('ffmpeg is needed to join the video and audio tracks. Set its location in Settings.');

    const tmpDir = path.join(this.tmpDir, task.id);
    await fsp.mkdir(tmpDir, { recursive: true });
    const stamp = task.id;

    // Both tracks count toward one progress bar, so each part reports against
    // the bytes already banked by the parts before it.
    const expected = task.parts.reduce((a, p) => a + (p.actualSize || p.size || 0), 0) || null;
    let offset = task.parts.slice(0, task.partIndex).reduce((a, p) => a + (p.actualSize || 0), 0);

    for (let i = task.partIndex; i < task.parts.length; i++) {
      // Between tracks nothing is holding a downloader, so this is where a
      // pause asked for during the hand-over actually takes effect.
      if (task.pauseRequested) return { paused: true };
      const part = task.parts[i];
      task.partIndex = i;
      part.filePath = part.filePath || path.join(tmpDir, `${stamp}.${part.role}.${part.ext || 'bin'}`);
      task.stage = part.role === 'video' ? 'Fetching video track…' : 'Fetching audio track…';
      this._touch(task);

      const res = part.engine === 'hls'
        ? await this._runHls(task, part.url, part.filePath, false, { headers: part.headers, offset })
        : await this._runHttp(task, part.url, part.filePath, part.headers, offset,
          {
            size: part.size ?? null,
            acceptRanges: undefined,
            chunkSize: part.chunkSize || 0,
            role: part.role,
          });

      if (res && (res.cancelled || res.paused)) return res;
      part.done = true;
      const stat = await fsp.stat(part.filePath).catch(() => null);
      part.actualSize = stat ? stat.size : 0;
      offset += part.actualSize;
      if (expected) task.size = Math.max(expected, offset);
    }

    task.stage = 'Joining video and audio…';
    task.speed = 0;
    task.connections = 0;
    this._touch(task);

    const video = task.parts.find((p) => p.role === 'video');
    const audio = task.parts.find((p) => p.role === 'audio');
    // ffmpeg writes beside the destination so the final step is a rename on the
    // same volume rather than a copy across drives.
    const tmpOut = `${task.filePath}.merging${path.extname(task.filePath)}`;
    try {
      await merge.mergeTracks(ffmpeg, video.filePath, audio.filePath, tmpOut);
      await merge.replace(tmpOut, task.filePath);
    } catch (err) {
      await fsp.rm(tmpOut, { force: true }).catch(() => {});
      throw err;
    } finally {
      // Recursive: the parts bring their own sidecars, and a half-finished one
      // must not keep the folder alive.
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    const stat = await fsp.stat(task.filePath);
    task.size = stat.size;
    task.stage = '';
    return { filePath: task.filePath, size: stat.size };
  }

  _complete(task) {
    task.state = 'done';
    task.progress = 1;
    task.speed = 0;
    task.connections = 0;
    task.eta = 0;
    task.stage = '';
    task.segments = [];
    task.autoRetries = 0;
    // It finished before the pause could land. Leaving the request set would
    // have the next retry stop itself before it started.
    task.pauseRequested = false;
    task.forceStart = false;
    task.finishedAt = Date.now();
    if (task.size) task.downloaded = task.size;
    // Mark it as from the internet, as a browser would, before anyone — the
    // user, or Fletch opening an installer it fetched — can open it.
    markDownload(task.filePath, {
      hostUrl: task.url || task.sourceUrl,
      referrerUrl: task.pageUrl || (task.headers && (task.headers.Referer || task.headers.referer)),
    }).catch(() => {});
    this._touch(task);
    this._persist();
    this.emit('completed', task);
  }

  // Failures that usually mean "too many sockets for this server" rather than
  // "this link is broken". Worth one quiet retry at a gentler setting before
  // bothering the user, since the partial file is still on disk.
  static RECOVERABLE = /stopped waiting|refusing extra connections|ECONNRESET|socket hang up|timed out|ETIMEDOUT|EPIPE|aborted/i;

  // ---- browser-assisted downloads ------------------------------------------
  // When Fletch cannot download a file (TLS fingerprinting, 403, etc.), the
  // browser extension downloads it instead and reports progress here.

  addBrowserDownload(payload) {
    const url = String(payload.url || '').trim();
    // Everything here arrives over the local HTTP bridge, so none of it is
    // trusted shape. A path in particular is never taken as given: the file
    // gets marked, and may later be deleted, so a caller that could name any
    // path on the disk would be naming a file to write to and remove.
    const raw = payload.filename || filenameFromUrl(url) || 'download';
    const filename = sanitizeFilename(path.basename(String(raw)));
    const folder = this.downloadDir;
    const task = {
      id: newId(),
      sourceUrl: url,
      url,
      title: filename,
      filename,
      filePath: path.join(folder, filename),
      folder,
      category: 'other',
      kind: 'file',
      engine: 'browser',
      state: 'running',
      stage: 'Downloading via browser…',
      size: payload.size || null,
      downloaded: 0,
      speed: 0,
      progress: 0,
      eta: null,
      connections: 0,
      segments: [],
      error: '',
      thumbnail: '',
      duration: 0,
      uploader: '',
      formatLabel: 'Browser download',
      parts: [],
      partIndex: 0,
      headers: {},
      forceVideo: false,
      maxHeight: 0,
      audioOnly: false,
      autoStart: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: 0,
      browserDownloadId: payload.browserDownloadId || null,
    };
    this.tasks.set(task.id, task);
    this._touch(task);
    this._persist();
    return task;
  }

  updateBrowserDownload(payload) {
    const task = [...this.tasks.values()].find((t) => t.browserDownloadId === payload.browserDownloadId);
    if (!task) return;
    if (payload.downloaded != null) task.downloaded = payload.downloaded;
    if (payload.size != null) task.size = payload.size;
    if (payload.speed != null) task.speed = payload.speed;
    if (task.size) task.progress = Math.min(1, task.downloaded / task.size);
    task.updatedAt = Date.now();
    this._touch(task);
  }

  completeBrowserDownload(payload) {
    const task = [...this.tasks.values()].find((t) => t.browserDownloadId === payload.browserDownloadId);
    if (!task) return;
    task.state = 'done';
    task.progress = 1;
    task.downloaded = task.size || task.downloaded;
    task.speed = 0;
    task.connections = 0;
    task.stage = '';
    task.finishedAt = Date.now();
    this._touch(task);
    this._persist();
    this.emit('completed', task);
  }

  failBrowserDownload(payload) {
    const task = [...this.tasks.values()].find((t) => t.browserDownloadId === payload.browserDownloadId);
    if (!task) return;
    task.state = 'error';
    task.error = payload.error || 'Browser download failed';
    task.speed = 0;
    task.connections = 0;
    task.stage = '';
    this._touch(task);
    this._persist();
    this.emit('failed', task);
  }

  /**
   * Media yt-dlp found, that the site then refused to hand to Fletch's own
   * engine — a signed URL that will not take a second client, a CDN that
   * screens anything not shaped like the extractor. yt-dlp knows that site's
   * rules, so it gets to fetch the file itself before anything is reported.
   */
  _handToYtDlp(task, message) {
    if (!task.extractor || !task.ytdlpFallbackFormat || task.triedYtdlp) return false;
    if (!['http', 'hls', 'merge', 'dash'].includes(task.engine)) return false;
    if (!/HTTP (40[13]|410|429)|Access denied|ranged request|refus|ECONNRESET|socket hang up|TLS|certificate|blocks automated/i.test(message)) return false;

    task.triedYtdlp = true;
    task.engine = 'ytdlp';
    task.ytdlpFormat = task.ytdlpFallbackFormat;
    const leftovers = [task.filePath, ...(task.parts || []).map((p) => p.filePath)].filter(Boolean);
    task.parts = [];
    task.partIndex = 0;
    task.downloaded = 0;
    task.progress = 0;
    task.state = 'queued';
    task.error = '';
    task.stage = 'Handing over to yt-dlp…';
    task.warning = 'The site would not serve this to Fletch’s own downloader, so yt-dlp is fetching it instead.';
    this._touch(task);
    this._persist();
    // Clear what the first attempt left so yt-dlp starts clean.
    (async () => {
      for (const file of leftovers) {
        await fsp.rm(`${file}.fletchpart`, { force: true }).catch(() => {});
        await fsp.rm(`${file}.fletchpart.meta`, { force: true }).catch(() => {});
      }
      await fsp.rm(path.join(this.tmpDir, task.id), { recursive: true, force: true }).catch(() => {});
    })();
    // _start's finally drains the queue once this task is off the live list.
    return true;
  }

  _fail(task, err) {
    if (task.state === 'cancelled') return;
    const message = err && err.message ? err.message : String(err);

    if (this._handToYtDlp(task, message)) return;

    // Sites that block non-browser TLS fingerprints (connection reset during
    // handshake) cannot be downloaded by Fletch's own HTTP stack. Say so
    // plainly rather than leaving a cryptic network error.
    if (/ECONNRESET|connection (reset|aborted|closed)|TLS (handshake|certificate)/i.test(message)) {
      task.error = 'This site blocks automated downloads. The browser grabber will try to download it via your browser instead.';
      task.speed = 0;
      task.connections = 0;
      task.stage = '';
      this._touch(task);
      this._persist();
      this.emit('failed', task);
      return;
    }

    if (DownloadManager.RECOVERABLE.test(message) && (task.autoRetries || 0) < 2) {
      task.autoRetries = (task.autoRetries || 0) + 1;
      const current = task.connectionsOverride || this.connections;
      task.connectionsOverride = Math.max(2, Math.floor(current / 2));
      task.warning = `That server stopped responding on ${current} connections, so Fletch is trying again on ${task.connectionsOverride}.`;
      task.state = 'queued';
      task.error = '';
      task.stage = 'Retrying more gently…';
      this._touch(task);
      this._persist();
      // _start's finally will drain the queue once this task is off the live list.
      return;
    }

    task.state = 'error';
    task.error = err && err.message ? err.message : String(err);
    task.speed = 0;
    task.connections = 0;
    task.stage = '';
    task.pauseRequested = false;
    task.forceStart = false;
    this._touch(task);
    this._persist();
    this.emit('failed', task);
    this._blameMissingHelper(task);
  }

  /**
   * Say when a failure is really a missing helper.
   *
   * A media URL scraped off a page is a borrowed thing — signed, short-lived,
   * often tied to the session that was playing it — and when it stops working
   * the download looks broken. It is not: it is the case yt-dlp exists to
   * handle, by asking the site for a URL of its own instead. Without yt-dlp
   * installed there is nothing to fall back to, and the user is left reading a
   * network error that tells them nothing they can act on.
   *
   * Runs after the failure is already reported, so the task fails at the usual
   * moment and simply gains a sentence once the check comes back.
   */
  async _blameMissingHelper(task) {
    if (!task || task.state !== 'error') return;
    // Only for something that came from a page: a plain link that is dead is
    // dead, and yt-dlp would not have saved it.
    const fromPage = Boolean((task.headers && task.headers.Referer) || task.forceVideo);
    if (!fromPage) return;
    try {
      if (await this.binaries.resolve('yt-dlp')) return;
    } catch {
      return; // cannot tell; say nothing rather than guess
    }
    if (task.state !== 'error') return; // retried or cleared while we looked
    task.error = `${task.error} This came from a web page, and yt-dlp is not installed — `
      + 'without it Fletch can only try the address the page was using, which sites expire. '
      + 'Add it from Settings → Helpers and try again.';
    this._touch(task);
    this._persist();
  }

  // ---- controls ------------------------------------------------------------

  /**
   * Pause one download, whatever it happens to be doing.
   *
   * A task is not always holding a downloader: it may be waiting on a probe,
   * between the two tracks of a merge, or inside ffmpeg. Those gaps used to
   * swallow the request entirely — the button did nothing, the row stayed on
   * "Downloading", and the only way out was to let it finish. The intent is
   * recorded on the task instead, and acted on at the next point where
   * stopping is safe.
   */
  pause(id) {
    const task = this.tasks.get(id);
    if (!task || TERMINAL.has(task.state)) return;
    task.pauseRequested = true;
    task.forceStart = false;

    const dl = this._liveOf(id);
    if (dl) {
      try { dl.pause(); } catch { /* already finishing */ }
      this._touch(task);
      return;
    }

    if (this._live.has(id)) {
      // A run owns it but has no downloader at this instant. It will see the
      // request at its next checkpoint.
      task.stage = 'Pausing…';
      this._touch(task);
      return;
    }

    task.state = 'paused';
    task.speed = 0;
    task.connections = 0;
    task.stage = '';
    this._touch(task);
    this._persist();
  }

  /**
   * Resume one download.
   *
   * `forceStart` is what makes this work while "Pause all" is on: the queue
   * gate would otherwise refuse every start and leave the row sitting at
   * Queued with no explanation.
   */
  resume(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    task.pauseRequested = false;
    // Already going, with something driving it: nothing to do.
    if (task.state === 'running' && this._live.has(id)) return;
    // Nothing of a cancelled or failed attempt is worth resuming into; those
    // start again from whatever is still on disk, which is what retry does.
    if (task.state === 'cancelled' || task.state === 'error') return this.retry(id);
    if (task.state === 'done') return;

    task.state = 'queued';
    task.error = '';
    task.stage = '';
    task.autoStart = true;
    task.forceStart = true;
    this._touch(task);
    this._persist();
    this._drain();
  }

  retry(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    task.error = '';
    task.partIndex = 0;
    // A deliberate retry starts from a clean slate, including the connection
    // count that any earlier automatic back-off reduced.
    task.autoRetries = 0;
    task.connectionsOverride = 0;
    task.warning = '';
    task.stage = '';
    task.pauseRequested = false;
    for (const p of task.parts || []) p.done = false;
    task.state = 'queued';
    task.autoStart = true;
    task.forceStart = true;
    this._touch(task);
    this._persist();
    this._drain();
  }

  cancel(id) {
    const task = this.tasks.get(id);
    if (!task) return;
    const dl = this._liveOf(id);
    task.state = 'cancelled';
    task.speed = 0;
    task.connections = 0;
    task.stage = '';
    task.pauseRequested = false;
    // Whatever that run reports back, it no longer speaks for this task.
    task.runId = ++this._runSeq;
    this._live.delete(id);
    if (dl) { try { dl.cancel(); } catch { /* already finishing */ } }
    this._touch(task);
    this._persist();
  }

  async remove(id, alsoDeleteFile = false) {
    const task = this.tasks.get(id);
    if (!task) return;
    const dl = this._liveOf(id);
    task.runId = ++this._runSeq;
    this._live.delete(id);
    if (dl) { try { dl.cancel(); } catch { /* already finishing */ } }
    this.tasks.delete(id);
    this._cookies.delete(id);

    await fsp.rm(task.filePath + '.fletchpart', { force: true }).catch(() => {});
    await fsp.rm(task.filePath + '.fletchpart.meta', { force: true }).catch(() => {});
    for (const p of task.parts || []) {
      if (!p.filePath) continue;
      // Each part is itself a segmented download, so it has its own sidecars.
      for (const stray of [p.filePath, `${p.filePath}.fletchpart`, `${p.filePath}.fletchpart.meta`]) {
        await fsp.rm(stray, { force: true }).catch(() => {});
      }
    }
    await fsp.rm(path.join(this.tmpDir, task.id), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(`${task.filePath}.merging${path.extname(task.filePath || '')}`, { force: true }).catch(() => {});
    if (alsoDeleteFile && task.state === 'done' && task.filePath) {
      await fsp.rm(task.filePath, { force: true }).catch(() => {});
    }
    this._touch();
    this._persist();
  }

  pauseAll() {
    this.settings.set('paused', true);
    for (const t of [...this.tasks.values()]) {
      if (t.state === 'running' || t.state === 'queued' || t.state === 'analyzing') this.pause(t.id);
    }
  }

  resumeAll() {
    this.settings.set('paused', false);
    for (const t of this.tasks.values()) {
      t.pauseRequested = false;
      if (t.state === 'paused') {
        t.state = 'queued';
        t.autoStart = true;
        t.stage = '';
      }
    }
    this._touch();
    this._persist();
    this._drain();
  }

  // ---- bulk controls -------------------------------------------------------
  // The UI lets people pick a run of downloads and act on all of them at once.
  // Each of these applies the single-item rule to every id it is given and
  // reports how many it actually changed, so the window can say so.

  pauseMany(ids = []) {
    let count = 0;
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task || TERMINAL.has(task.state) || task.state === 'paused') continue;
      this.pause(id);
      count++;
    }
    return { count };
  }

  resumeMany(ids = []) {
    let count = 0;
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task || task.state === 'done' || task.state === 'running') continue;
      this.resume(id);
      count++;
    }
    return { count };
  }

  retryMany(ids = []) {
    let count = 0;
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task || task.state === 'running') continue;
      this.retry(id);
      count++;
    }
    return { count };
  }

  /**
   * Take a set of downloads out of the list in one go, whatever state they are
   * in: running, paused, queued, finished or failed. One that will not let go
   * of its file — a virus scanner holding it open is the usual reason — is
   * reported rather than silently left behind, and the rest still go.
   */
  async removeMany(ids = [], alsoDeleteFiles = false) {
    const failed = [];
    let removed = 0;
    // Stop everything first, so the files are not being written to while they
    // are being deleted, and the queue does not start the next one between
    // removals only to have it removed a moment later.
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (!task) continue;
      const dl = this._liveOf(id);
      task.runId = ++this._runSeq;
      this._live.delete(id);
      if (dl) { try { dl.cancel(); } catch { /* already finishing */ } }
    }

    for (const id of ids) {
      if (!this.tasks.has(id)) continue;
      const title = this.tasks.get(id).title || id;
      try {
        await this.remove(id, alsoDeleteFiles);
        removed++;
      } catch (err) {
        failed.push({ id, title, error: err && err.message ? err.message : String(err) });
      }
    }

    this._touch();
    this._persist();
    this._drain();
    return { removed, failed };
  }

  clearCompleted() {
    for (const t of [...this.tasks.values()]) {
      if (t.state === 'done' || t.state === 'cancelled') {
        this.tasks.delete(t.id);
        this._cookies.delete(t.id);
      }
    }
    this._touch();
    this._persist();
  }

  /**
   * Re-pick a format on an already-analysed video task and queue it again.
   *
   * The page is read afresh, because the media URLs it gave last time are
   * short-lived, and the chosen format then goes through Fletch's own engines
   * like any other — split across parallel connections — rather than being
   * handed whole to yt-dlp's single one.
   */
  async chooseFormat(id, formatId) {
    const task = this.tasks.get(id);
    if (!task) throw new Error('That download is no longer in the list.');
    const bin = await this.binaries.resolve('yt-dlp');
    if (!bin) throw new Error('yt-dlp is not installed.');

    this.cancel(id);
    // Back to the page and the headers it came with: last time's media URL
    // and the format-specific headers merged into it are both spent.
    task.url = task.pageUrl || task.sourceUrl;
    if (task.pageHeaders) task.headers = { ...task.pageHeaders };
    task.preferredFormat = formatId;
    task.ytdlpFormat = formatId; // used only if the native engines are refused
    task.state = 'analyzing';
    task.stage = 'Fetching that quality…';
    task.error = '';
    task.warning = '';
    task.downloaded = 0;
    task.progress = 0;
    task.parts = [];
    task.partIndex = 0;
    task.formatLabel = (task.availableFormats || []).find((f) => f.id === formatId)?.label || formatId;
    this._touch(task);
    this._analyse(task, { forceVideo: true }).catch((err) => this._fail(task, err));
    return task;
  }

  shutdown() {
    clearInterval(this._pulse);
    for (const [, live] of this._live) {
      try { live.pause(); } catch { /* going away anyway */ }
    }
    this._persist();
    this.store.saveNow();
  }
}

module.exports = { DownloadManager };
