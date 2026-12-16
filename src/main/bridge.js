'use strict';
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { sanitizeFilename } = require('./engine/util');

// A loopback-only endpoint so the browser extension can hand links to Fletch.
// Bound to 127.0.0.1, origin-checked, and gated on a token the extension is
// given once — nothing on the open network can reach it or post to it.

const DEFAULT_PORT = 47809;

// Everything below arrives over the wire from a caller that holds a token, and
// a token is not a character reference. A body that cannot be parsed, a URL
// that is really a megabyte of text, a header map with ten thousand entries —
// each has to be refused at the door rather than discovered halfway through a
// download, or worse, acted on.
const MAX_BODY = 256 * 1024;
const MAX_URL = 4096;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE = 2048;
const MAX_COOKIES = 256;
const MAX_COOKIE_VALUE = 8192;

// One request may queue a batch, but not an unbounded one. The queue itself
// runs thirty at a time, so thirty is the most a single POST can usefully hand
// over; anything past that is counted back to the caller rather than dropped
// where nobody will notice.
const MAX_LINKS = 30;
const FALLBACK_CONCURRENT = 30;

// A caller that has gone wrong — a retry loop that never gives up, a page
// script behind an extension that trusts it — must not be able to spin the
// queue for as long as it likes. Nobody queues a link a second by hand.
const ADD_WINDOW_MS = 60 * 1000;
const ADD_LIMIT = 60;

// A POST that was answered on a connection which then broke looks, to the
// caller, exactly like one that never arrived — so it is sent again. The
// caller stamps each attempt with the id it first used, and a short memory of
// ids already dealt with turns that second attempt back into the first
// answer instead of a second download.
const SEEN_IDS = 256;

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

/** A body Fletch will not act on, and the reason, phrased for the caller. */
class BadRequest extends Error {}

// The extension's identity is fixed by the public key in its manifest, so the
// browser always gives it this id. Pairing can therefore happen by itself:
// the app hands the token to a caller the browser vouches for, and the user
// never has to copy anything.
//
// A web page cannot forge an Origin header — the browser sets it — so this
// does not open the endpoint up to the internet. A malicious program already
// running on the machine could claim the origin, but it would not need Fletch
// to do anything it could not already do itself.
const TRUSTED_EXTENSIONS = new Set([
  'lmaaeoobpbmcgnaelmpakgnhbhaoejim', // Fletch Capture
]);

function extensionIdFrom(origin) {
  const m = /^chrome-extension:\/\/([a-p]{32})$/i.exec(String(origin || '').trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * Decide whether a request really came from the Fletch extension.
 *
 * Chrome does not reliably put an Origin on a fetch made from an extension's
 * service worker — with host permissions there is no CORS to satisfy, so the
 * header is often simply absent. Requiring it meant the extension could never
 * pair, while curl, which sends it, worked perfectly.
 *
 * The rule that holds either way: a browser ALWAYS sets Origin on a page's
 * cross-origin request. So an Origin naming a web site is a page and is
 * refused outright, and a request with no Origin cannot be a page at all —
 * for those, the extension names itself in a header instead.
 */
function identifyCaller(req) {
  const origin = String(req.headers.origin || '').trim();

  if (origin) {
    const id = extensionIdFrom(origin);
    if (id) return { kind: 'extension', id, origin };
    return { kind: 'web', origin }; // a page; never trusted
  }

  const claimed = String(req.headers['x-fletch-extension'] || '').trim().toLowerCase();
  if (/^[a-p]{32}$/.test(claimed)) return { kind: 'extension', id: claimed, origin: '' };
  return { kind: 'unknown', origin: '' };
}

/**
 * The link, if it is one Fletch could actually fetch.
 *
 * Anything else — a number, an object, a `file:` or `javascript:` URL, a
 * string with a newline in it hoping to be read as two — is not narrowed or
 * repaired, it is refused. There is no shape of input here worth guessing at.
 */
function safeUrl(value) {
  if (typeof value !== 'string') return '';
  const url = value.trim();
  if (!url || url.length > MAX_URL) return '';
  if (!/^(https?:\/\/|magnet:)/i.test(url)) return '';
  if (/[\u0000-\u001f\u007f]/.test(url)) return '';
  return url;
}

/**
 * The request headers to carry to the server, bounded in count and in size.
 *
 * These are copied into Fletch's own outgoing requests, so a value holding a
 * carriage return would be a second header of the caller's choosing.
 */
function safeHeaders(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequest('Headers must be given as an object.');
  }
  const names = Object.keys(value);
  if (names.length > MAX_HEADERS) {
    throw new BadRequest(`That is more than ${MAX_HEADERS} headers.`);
  }
  const out = {};
  for (const name of names) {
    const raw = value[name];
    if (!HEADER_NAME_RE.test(name)) throw new BadRequest(`"${name.slice(0, 32)}" is not a header name.`);
    if (typeof raw !== 'string' || raw.length > MAX_HEADER_VALUE || /[\r\n\u0000]/.test(raw)) {
      throw new BadRequest(`The value given for "${name}" is not one a header can carry.`);
    }
    out[name] = raw;
  }
  return out;
}

/** The browser's session for the one site being fetched from, bounded. */
function safeCookies(value) {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new BadRequest('Cookies must be given as a list.');
  if (value.length > MAX_COOKIES) throw new BadRequest(`That is more than ${MAX_COOKIES} cookies.`);
  const out = [];
  for (const c of value) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.name !== 'string' || typeof c.value !== 'string') continue;
    if (c.name.length > 256 || c.value.length > MAX_COOKIE_VALUE) continue;
    if (/[\r\n\u0000]/.test(c.name) || /[\r\n\u0000]/.test(c.value)) continue;
    out.push({
      name: c.name,
      value: c.value,
      domain: String(c.domain || '').slice(0, 256),
      path: String(c.path || '/').slice(0, 256),
      secure: Boolean(c.secure),
      hostOnly: Boolean(c.hostOnly),
      expires: Number.isFinite(Number(c.expires)) ? Number(c.expires) : 0,
    });
  }
  return out;
}

/** The caller's own id for this attempt, used to recognise a repeat of it. */
function safeRequestId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim();
  return /^[A-Za-z0-9._:-]{8,128}$/.test(id) ? id : '';
}

class Bridge {
  constructor(opts) {
    this.manager = opts.manager;
    this.settings = opts.settings;
    this.onActivate = opts.onActivate || (() => {});
    this.onPaired = opts.onPaired || (() => {});
    this.onExtension = opts.onExtension || (() => {});
    this.extensionVersion = '';
    this.server = null;
    this.port = null;
    // Insertion-ordered, so dropping the oldest key is the whole eviction
    // policy. Values are the promise of an answer, not the answer: a repeat
    // that arrives while the first is still being worked on waits for it
    // rather than starting a second copy of the same work.
    this._seen = new Map();
    this._addTimes = new Map();
    this.token = this.settings.get('bridgeToken', '');
    if (!this.token) {
      this.token = crypto.randomBytes(24).toString('hex');
      this.settings.set('bridgeToken', this.token);
    }
  }

  /** True when the caller is the paired extension, by token or by identity. */
  _authorised(req) {
    const header = req.headers.authorization || '';
    const supplied = header.replace(/^Bearer\s+/i, '').trim();
    if (supplied && supplied.length === this.token.length
      && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(this.token))) {
      return true;
    }
    // A request the browser itself stamps as coming from our extension is as
    // good as the token, and is what lets pairing happen without the user.
    return this._trustedExtension(req);
  }

  _trustedExtension(req) {
    const who = identifyCaller(req);
    return who.kind === 'extension' && TRUSTED_EXTENSIONS.has(who.id);
  }

  _send(res, code, payload, origin) {
    if (res.headersSent || res.writableEnded) return;
    const body = JSON.stringify(payload);
    try {
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        // Never `*`. A caller we have not recognised is told the answer is for
        // nobody, so a page that somehow reached this port cannot read it.
        // Only /ping, which says nothing but "Fletch is here", is open.
        'Access-Control-Allow-Origin': origin || 'null',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch { /* the caller hung up mid-answer; there is nobody to tell */ }
  }

  start(port = DEFAULT_PORT) {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this._handle(req, res));
      this.server.on('error', () => resolve(null)); // port busy: carry on without it
      this.server.listen(port, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  _handle(req, res) {
    const origin = req.headers.origin;
    const trusted = this._trustedExtension(req);
    const echo = trusted ? origin : undefined;

    // The extension names its version on every call it makes. That is the only
    // way the app can tell that a browser is still running a copy that was
    // withdrawn — the extension lives in the browser, not in the app, and an
    // app update does not reach it until it is reloaded.
    //
    // X-Fletch-Extension-Version is deliberately absent from the preflight's
    // allowed headers: the extension has host permissions and needs no
    // preflight, while a web page would have to ask for one and be refused.
    // Advertising it would hand a page the means to claim to be the
    // extension. It is read here, never promised there.
    if (trusted) {
      const seen = String(req.headers['x-fletch-extension-version'] || '0.0.0').trim();
      if (seen !== this.extensionVersion) {
        this.extensionVersion = seen;
        this.onExtension(seen);
      }
    }

    if (req.method === 'OPTIONS') return this._send(res, 204, {}, echo);

    const url = (req.url || '').split('?')[0];

    // Lets the extension confirm Fletch is running before it offers to capture.
    if (url === '/ping' && req.method === 'GET') {
      return this._send(res, 200, { app: 'Fletch', version: 1, ready: true }, echo || '*');
    }

    // Automatic pairing. The extension asks once and gets the token, so the
    // user never has to copy it across by hand.
    if (url === '/pair' && req.method === 'GET') {
      if (!this._trustedExtension(req)) {
        return this._send(res, 403, {
          error: 'Pairing is only offered to the Fletch browser extension.',
        }, echo);
      }
      this.onPaired();
      return this._send(res, 200, { token: this.token, port: this.port }, echo);
    }

    if (!this._authorised(req)) return this._send(res, 401, { error: 'bad token' }, echo);

    if (url === '/add' && req.method === 'POST') {
      this._handleAdd(req, res, echo, false);
      return;
    }

    if (url === '/add-and-wait' && req.method === 'POST') {
      this._handleAdd(req, res, echo, true);
      return;
    }

    if (url === '/status' && req.method === 'GET') {
      return this._send(res, 200, this.manager.stats(), echo);
    }

    if (url === '/config' && req.method === 'GET') {
      return this._send(res, 200, {
        downloadDir: this.settings.get('downloadDir', ''),
        maxConcurrent: this.maxConcurrent,
        maxLinksPerRequest: MAX_LINKS,
      }, echo);
    }

    // Browser-assisted download: the extension downloads a file that Fletch
    // could not fetch itself (TLS fingerprinting, 403, etc.) and reports
    // progress so Fletch can track it like any other download.
    if (url === '/browser-download-start' && req.method === 'POST') {
      this._readBody(req, res, echo, (payload) => {
        const id = safeRequestId(payload.requestId);
        if (id && this._seen.has(id)) return this._seen.get(id);
        const answer = Promise.resolve().then(() => {
          const task = this.manager.addBrowserDownload(this._safeDownload(payload));
          return { ok: true, id: task.id };
        });
        this._remember(id, answer);
        return answer;
      });
      return;
    }

    if (url === '/browser-download-progress' && req.method === 'POST') {
      this._readBody(req, res, echo, (payload) => {
        this.manager.updateBrowserDownload({
          browserDownloadId: payload.browserDownloadId,
          downloaded: Number(payload.downloaded) || 0,
          size: Number(payload.size) || null,
          speed: Number(payload.speed) || 0,
        });
        return { ok: true };
      });
      return;
    }

    if (url === '/browser-download-done' && req.method === 'POST') {
      this._readBody(req, res, echo, (payload) => {
        // The extension reports an ending once, but a browser that reports it
        // twice must not fail a download that already completed. The id makes
        // the second report the first one's answer again.
        const id = safeRequestId(payload.requestId);
        if (id && this._seen.has(id)) return this._seen.get(id);
        const answer = Promise.resolve().then(() => {
          const done = {
            browserDownloadId: payload.browserDownloadId,
            downloaded: Number(payload.downloaded) || 0,
            size: Number(payload.size) || null,
          };
          if (payload.error) {
            this.manager.failBrowserDownload({
              ...done,
              error: String(payload.error).slice(0, 400),
            });
          } else {
            this.manager.completeBrowserDownload(done);
          }
          return { ok: true };
        });
        this._remember(id, answer);
        return answer;
      });
      return;
    }

    this._send(res, 404, { error: 'no such endpoint' }, echo);
  }

  /** What the queue will run at once, which is what paces the extension too. */
  get maxConcurrent() {
    const n = Number(this.manager && this.manager.maxConcurrent);
    return Number.isFinite(n) && n > 0 ? n : FALLBACK_CONCURRENT;
  }

  /**
   * Read a JSON body, bounded, and answer with whatever the handler returns.
   *
   * Every endpoint goes through here for two reasons. The body cap is one: a
   * caller that never stops writing would otherwise be held in memory until it
   * did. The other is that a handler's failure — a throw, or a promise that
   * rejects — becomes a 400 for the caller, where before it became an
   * unhandled rejection inside an async 'end' listener, which in Node takes
   * the whole app down.
   */
  _readBody(req, res, echo, handler) {
    let body = '';
    let over = false;
    req.on('data', (d) => {
      if (over) return;
      body += d;
      if (body.length > MAX_BODY) {
        over = true;
        this._send(res, 413, { error: 'That request body is too large.' }, echo);
        req.destroy();
      }
    });
    req.on('error', () => { over = true; });
    req.on('end', () => {
      if (over) return;
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        return this._send(res, 400, { error: 'That body is not JSON.' }, echo);
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return this._send(res, 400, { error: 'That body is not a request Fletch understands.' }, echo);
      }
      Promise.resolve()
        .then(() => handler(payload))
        .then((answer) => this._send(res, 200, answer, echo))
        .catch((err) => this._send(res, err.status || 400,
          { error: err.message || 'Fletch could not take that.' }, echo));
    });
  }

  /** Keep the answer to this attempt, so a repeat of it gets the same one. */
  _remember(id, answer) {
    if (!id) return;
    this._seen.set(id, answer);
    // A rejected attempt is forgotten: the caller is entitled to a real second
    // try, and the memory exists to stop duplicates, not to make failures
    // permanent.
    answer.catch(() => this._seen.delete(id));
    while (this._seen.size > SEEN_IDS) {
      this._seen.delete(this._seen.keys().next().value);
    }
  }

  /**
   * Whether this caller has asked for too much, too fast.
   *
   * Counted against who the caller is rather than which socket it arrived on,
   * because a caller that has gone wrong will happily open a fresh connection
   * for every request.
   */
  _tooMany(req) {
    const who = identifyCaller(req);
    const key = who.kind === 'extension' ? who.id : 'token';
    const now = Date.now();
    const times = (this._addTimes.get(key) || []).filter((t) => now - t < ADD_WINDOW_MS);
    if (times.length >= ADD_LIMIT) {
      this._addTimes.set(key, times);
      return true;
    }
    times.push(now);
    this._addTimes.set(key, times);
    if (this._addTimes.size > 32) {
      for (const [k, v] of this._addTimes) {
        if (!v.length || now - v[v.length - 1] > ADD_WINDOW_MS) this._addTimes.delete(k);
      }
    }
    return false;
  }

  /**
   * A browser-assisted download, with the path it may write to decided here.
   *
   * The file this names is later marked with its origin, and deleted outright
   * if the user asks for the download to be removed with its file. A caller
   * that could name the path would be naming any file on the disk to write to
   * and remove, so the path is not taken from the request at all: only the
   * last part of the name survives, sanitised, inside the download folder.
   */
  _safeDownload(payload) {
    const url = safeUrl(payload.url);
    if (!url) throw new BadRequest('That is not a link Fletch can track.');
    const raw = String(payload.filename || payload.filePath || '').replace(/\\/g, '/');
    const filename = sanitizeFilename(path.basename(raw), 'download');
    const dir = String(this.settings.get('downloadDir', '')
      || (this.manager && this.manager.downloadDir) || '');
    return {
      url,
      filename,
      filePath: dir ? path.join(dir, filename) : undefined,
      size: Number(payload.size) > 0 ? Number(payload.size) : null,
      browserDownloadId: payload.browserDownloadId,
    };
  }

  _handleAdd(req, res, echo, wait) {
    this._readBody(req, res, echo, (payload) => {
      if (this._tooMany(req)) {
        const err = new BadRequest('Too many links too quickly. Try again in a moment.');
        err.status = 429;
        throw err;
      }

      // A retry carries the id of the attempt it is repeating, so a POST that
      // was answered on a connection which then broke is recognised here
      // rather than queued a second time. This is the other half of the
      // extension's backoff: without it, every lost answer is a duplicate
      // download.
      const id = safeRequestId(payload.requestId);
      if (id && this._seen.has(id)) return this._seen.get(id);

      const given = Array.isArray(payload.urls) ? payload.urls : [payload.url];
      if (given.length > MAX_LINKS * 4) throw new BadRequest('That is far too many links for one request.');
      const links = [];
      let refused = 0;
      for (const item of given) {
        const link = safeUrl(item);
        if (link) links.push(link);
        else if (item != null && item !== '') refused++;
      }
      if (!links.length) {
        throw new BadRequest('That is not a link Fletch can take — use http, https or a magnet link.');
      }

      const opts = {
        headers: safeHeaders(payload.headers),
        forceVideo: Boolean(payload.forceVideo),
        audioOnly: Boolean(payload.audioOnly),
        cookies: safeCookies(payload.cookies),
        wait,
      };

      const take = links.slice(0, MAX_LINKS);
      const skipped = links.length - take.length;

      const answer = (async () => {
        // Handed over together rather than one after another: manager.add()
        // returns as soon as the task exists and works out what the link
        // really is in the background, so waiting for each in turn only held
        // the answer back — long enough, on a slow analysis, for the caller to
        // give up and send the whole batch again.
        const results = await Promise.allSettled(take.map((link) => this.manager.add(link, opts)));
        const added = [];
        const failed = [];
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') added.push({ id: r.value.id, title: r.value.title || take[i] });
          else failed.push({ url: take[i], error: String(r.reason && r.reason.message || r.reason) });
        });
        if (!added.length) throw new BadRequest(failed[0] ? failed[0].error : 'Nothing could be queued.');
        const out = { ok: true, added };
        // Said rather than swallowed: a caller that sent more than the cap
        // needs to know which of its links are still waiting on it.
        if (skipped) out.skipped = skipped;
        if (refused) out.refused = refused;
        if (failed.length) out.failed = failed;
        if (skipped || refused || failed.length) {
          out.note = `Queued ${added.length} of ${given.length}. `
            + `A single request may carry ${MAX_LINKS} links.`;
        }
        if (payload.show !== false) this.onActivate();
        return out;
      })();

      this._remember(id, answer);
      return answer;
    });
  }

  stop() {
    if (this.server) {
      try { this.server.close(); } catch { /* shutting down */ }
      this.server = null;
    }
    this._seen.clear();
    this._addTimes.clear();
  }
}

module.exports = { Bridge, DEFAULT_PORT, MAX_LINKS };
