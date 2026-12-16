'use strict';

// Fletch Capture talks to one place only: the Fletch app on this machine,
// at 127.0.0.1, using a token the user pastes in once. It never sends a page,
// a cookie or a browsing record anywhere else.

// chrome.storage.local.get hands back only the keys it is asked for, so every
// setting the background script reads has to be named here. One that is not
// reads as undefined however carefully the options page saved it.
const DEFAULTS = {
  port: 47809,
  token: '',
  takeover: true,
  skipExt: '',
  shareCookies: true,
  downloadDir: '',
  // What Fletch will run at once. The app is the authority and says so over
  // /config; this is only what to assume until it has been asked.
  maxConcurrent: 30,
  configAt: 0,
};

const MEDIA_RE = /\.(m3u8|mpd|mp4|webm|mkv|mov|avi|flv|m4v|ts|mp3|m4a|aac|ogg|opus|flac|wav)(\?|$)/i;
const MEDIA_TYPE_RE = /^(video|audio)\//i;

// Per-tab list of media URLs we have seen fly past, newest first.
const seen = new Map();

// Why the last send failed, so the page can say something true rather than
// blaming the app for being closed when it was actually the app that refused.
let lastSendError = '';

function config() {
  return new Promise((resolve) => chrome.storage.local.get(DEFAULTS, resolve));
}

/**
 * Run storage read-modify-writes one at a time.
 *
 * Every record this script keeps across a service-worker restart lives in
 * chrome.storage.session, and each update is a read, a change and a write.
 * Downloads arrive in bursts, so two of those interleave readily, and the
 * second write then lands on a copy taken before the first — losing the entry
 * that says "this one has already been dealt with". A lost entry there is
 * exactly a download handled twice.
 */
let gate = Promise.resolve();
function serialised(work) {
  const run = gate.then(work, work);
  gate = run.then(() => {}, () => {});
  return run;
}

function newRequestId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Pair with the Fletch app without troubling the user.
 *
 * The app recognises this extension by the id the browser gives it, which is
 * fixed by the public key in the manifest, and hands over the token on
 * request. Copying it across by hand is only a fallback now.
 */
// Chrome does not reliably attach an Origin to a fetch from a service worker,
// so the extension names itself here instead. A web page cannot set this
// header on a cross-origin request without a preflight the app refuses.
function identityHeaders() {
  return {
    'X-Fletch-Extension': chrome.runtime.id,
    // So the app can say when a browser is still running a withdrawn copy of
    // this extension: updating the app does not reload what the browser holds.
    'X-Fletch-Extension-Version': chrome.runtime.getManifest().version,
  };
}

/**
 * The cookies that would be sent to this exact URL, and nothing else.
 *
 * Fletch runs as its own program, so it arrives at every site as a stranger
 * even while the browser is signed in. Reading the browser's cookie store from
 * outside no longer works on current Chrome, which encrypts it on purpose, so
 * the extension — which is already inside the signed-in browser — passes along
 * the session for the one site being downloaded from.
 *
 * Deliberately narrow: chrome.cookies.getAll({ url }) returns only what that
 * URL itself would receive. No other site's cookies are read, and this runs
 * only when a download is started.
 */
async function collectCookies(url) {
  if (!/^https?:\/\//i.test(url || '')) return [];
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      hostOnly: Boolean(c.hostOnly),
      expires: c.expirationDate ? Math.floor(c.expirationDate) : 0,
    }));
  } catch {
    return []; // permission withheld, or an internal URL
  }
}

/**
 * What the app has told us about itself: where it saves, and how much it will
 * run at once.
 *
 * The second figure is what this extension paces itself against, so it is
 * asked for rather than guessed. A number written down here would drift away
 * from the app's own the first time the user changed it.
 */
const CONFIG_REFRESH_MS = 10 * 60 * 1000;

async function refreshAppConfig(port, token) {
  if (!token) return;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/config`, {
      headers: { Authorization: `Bearer ${token}`, ...identityHeaders() },
    });
    if (!res.ok) return;
    const cfg = await res.json();
    const next = { configAt: Date.now() };
    if (cfg.downloadDir) next.downloadDir = cfg.downloadDir;
    if (Number(cfg.maxConcurrent) > 0) next.maxConcurrent = Number(cfg.maxConcurrent);
    await chrome.storage.local.set(next);
  } catch { /* config is optional; the stored figures stand */ }
}

async function ensurePaired(force = false) {
  const { port, token } = await config();
  if (token && !force) return token;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/pair`, { headers: identityHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.token) return null;
    await chrome.storage.local.set({ token: data.token, port: data.port || port });
    await refreshAppConfig(data.port || port, data.token);
    return data.token;
  } catch {
    return null; // app not running yet; we will try again on the next action
  }
}

chrome.runtime.onInstalled.addListener(() => { ensurePaired(); });
chrome.runtime.onStartup.addListener(() => { ensurePaired(); });

/**
 * Ask Windows to start Fletch with a link.
 *
 * The bridge listens on loopback and only while Fletch is running, so a closed
 * app has nothing to POST to. `fletch://` is registered by the app itself:
 * opening it hands the link to Windows, which launches Fletch. The browser asks
 * once whether to allow the protocol, then it is a single click every time.
 */
async function launchFletch(link) {
  const clean = String(link || '').trim();
  if (!clean) return false;
  try {
    const tab = await chrome.tabs.create({
      url: `fletch://grab?u=${encodeURIComponent(clean)}`,
      active: false,
    });
    if (tab && tab.id !== undefined) {
      // Chrome needs the tab to stay alive long enough to hand the link over;
      // afterwards it is only clutter.
      setTimeout(() => { chrome.tabs.remove(tab.id).catch(() => {}); }, 1500);
    }
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------- submitting a link

// Query parameters that change on every request without changing the file:
// the expiry and signature a CDN mints fresh each time, cache busters, and the
// analytics tail a share link picks up on the way. Two addresses differing
// only in these name the same download.
const VOLATILE_PARAM = /^(utm_|_ga|_gl|fbclid|gclid|msclkid|igshid)/i;
const VOLATILE_EXACT = /^(e|t|ts|time|timestamp|expire|expires|expiry|exp|sig|signature|hmac|policy|nonce|cb|cachebust|rand|_)$/i;

/**
 * One address for one file, so the same file cannot be submitted under two.
 *
 * The fragment never reaches a server at all, and a signed URL is a different
 * string on every request for a file that has not changed — neither is a
 * difference worth queueing a second download over.
 */
function normaliseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^magnet:/i.test(value)) {
    // A magnet is its info hash; the trackers and display name hung off it
    // differ between the pages that link to the same torrent.
    const xt = /xt=urn:[a-z0-9]+:([a-z0-9]+)/i.exec(value);
    return xt ? `magnet:${xt[1].toLowerCase()}` : value.slice(0, 512);
  }
  try {
    const u = new URL(value);
    u.hash = '';
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (VOLATILE_PARAM.test(key) || VOLATILE_EXACT.test(key)) u.searchParams.delete(key);
    }
    // The host is case-insensitive; the path is emphatically not, and lower
    // casing it would merge two files whose names differ only in case.
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname}${u.search}`.slice(0, 512);
  } catch {
    return value.slice(0, 512);
  }
}

// Links handed to Fletch recently. Kept in session storage for the same reason
// as the hand-back record below: the service worker is stopped whenever it
// falls idle, and a submission forgotten that way is one the next event will
// make again.
const SUBMITTED_KEY = 'submitted';
const SUBMITTED_MS = 5 * 60 * 1000;
const SUBMITTED_MAX = 200;

/**
 * Claim this link, or report that it is already spoken for.
 *
 * Everything that can queue a download — the menus, the popup, the in-page
 * grabber, the download takeover, a retry after a lost answer — comes through
 * send(), so this is the only place the guard has to hold. The claim carries
 * the id the request will be stamped with, so a second attempt at the same
 * link really is the same request as far as the app is concerned.
 */
async function claimSubmission(url) {
  const key = normaliseUrl(url);
  if (!key) return { key: '', fresh: true, requestId: newRequestId() };
  return serialised(async () => {
    const stored = await chrome.storage.session.get(SUBMITTED_KEY);
    const map = stored[SUBMITTED_KEY] || {};
    const now = Date.now();
    for (const [k, entry] of Object.entries(map)) {
      if (!entry || now - entry.at > SUBMITTED_MS) delete map[k];
    }
    const held = map[key];
    // Deliberately not refreshed on a hit: the window runs from the first
    // submission, so a link really can be fetched again five minutes later,
    // while something resubmitting it in a loop never gets through.
    if (held) return { key, fresh: false, requestId: held.id };

    const requestId = newRequestId();
    map[key] = { at: now, id: requestId };
    const keys = Object.keys(map);
    if (keys.length > SUBMITTED_MAX) {
      keys.sort((a, b) => map[a].at - map[b].at)
        .slice(0, keys.length - SUBMITTED_MAX)
        .forEach((k) => delete map[k]);
    }
    await chrome.storage.session.set({ [SUBMITTED_KEY]: map });
    return { key, fresh: true, requestId };
  });
}

/** Give the claim back, for a link that in the end went nowhere. */
async function releaseSubmission(key) {
  if (!key) return;
  await serialised(async () => {
    const stored = await chrome.storage.session.get(SUBMITTED_KEY);
    const map = stored[SUBMITTED_KEY] || {};
    delete map[key];
    await chrome.storage.session.set({ [SUBMITTED_KEY]: map });
  });
}

/**
 * Post one link to Fletch, retrying once in a way that cannot double it up.
 *
 * A broken connection says nothing about whether Fletch took the link: the
 * answer may simply have been lost on the way back. Going straight to the
 * fletch:// hand-off there is how the same file ends up queued twice, so the
 * app is asked whether it is there at all first, and the retry carries the id
 * of the attempt it repeats, which the app recognises.
 */
async function deliver(payload, requestId, cfg, quiet, endpoint) {
  const port = cfg.port;
  let token = cfg.token || await ensurePaired();
  if (!token) {
    // Not paired means the app is not there to pair with. Return a special
    // result so the caller can trigger the fletch:// protocol via a hidden
    // iframe instead of creating a visible browser tab.
    return { needProtocol: true, url: payload && payload.url };
  }

  const body = JSON.stringify({ ...payload, requestId });

  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...identityHeaders(),
        },
        body,
      });
    } catch {
      appSeenAt = 0; // whatever we thought a moment ago, ask again
      if (attempt === 0 && await appIsRunning()) continue;
      return { needProtocol: true, url: payload && payload.url };
    }

    if (res.status === 401 && attempt === 0) {
      // The app regenerated its token. Pair again and retry once, rather than
      // sending the user off to copy a new one.
      const fresh = await ensurePaired(true);
      if (fresh) { token = fresh; continue; }
      if (!quiet) notify('Fletch would not accept this', 'Try restarting Fletch.');
      return null;
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).error || ''; } catch { /* no body */ }
      lastSendError = detail || `Fletch refused it (HTTP ${res.status})`;
      if (!quiet) notify('Fletch could not take that', lastSendError);
      return null;
    }

    lastSendError = '';
    const data = await res.json();
    const n = (data.added || []).length;
    if (!quiet) notify('Sent to Fletch', n === 1 ? (data.added[0].title || 'Queued.') : `${n} links queued.`);
    return data;
  }
  return null;
}

async function send(payload, quiet = false, endpoint = '/add') {
  const cfg = await config();

  // Claimed before anything else is done for this link: reading the browser's
  // cookies for a URL that is about to be dropped is work nobody asked for.
  const claim = await claimSubmission(payload && payload.url);
  if (!claim.fresh) {
    if (!quiet) notify('Fletch already has this', 'It was sent a moment ago.');
    return { duplicate: true, url: payload && payload.url };
  }

  // Carry the signed-in session for the site being downloaded from, so Fletch
  // is not turned away at the door while the browser is logged in.
  if (cfg.shareCookies && payload && payload.url && !payload.cookies) {
    const cookies = await collectCookies(payload.url);
    if (cookies.length) payload = { ...payload, cookies };
  }

  const result = await deliver(payload, claim.requestId, cfg, quiet, endpoint);
  // Fletch answered and refused. Nothing is queued and the caller is about to
  // fall back to the browser, so the link is let go rather than held shut for
  // the next five minutes. A hand-off over fletch:// keeps its claim: the link
  // is on its way, only by another road.
  if (result === null) await releaseSubmission(claim.key);
  return result;
}

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icon128.png',
    title,
    message: String(message || '').slice(0, 220),
  });
}

// ---------------------------------------------------------------- menus

function buildMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'link', title: 'Download with Fletch', contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: 'media', title: 'Download this media with Fletch', contexts: ['video', 'audio', 'image'],
    });
    chrome.contextMenus.create({
      id: 'page', title: 'Grab video from this page', contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: 'page-audio', title: 'Grab audio only from this page', contexts: ['page'],
    });
  });
}

chrome.runtime.onInstalled.addListener(buildMenus);
chrome.runtime.onStartup.addListener(buildMenus);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const referer = tab && tab.url ? tab.url : '';
  if (info.menuItemId === 'link' && info.linkUrl) {
    send({ url: info.linkUrl, headers: referer ? { Referer: referer } : {} });
  } else if (info.menuItemId === 'media' && info.srcUrl) {
    send({ url: info.srcUrl, headers: referer ? { Referer: referer } : {} });
  } else if (info.menuItemId === 'page') {
    send({ url: info.pageUrl || referer, forceVideo: true });
  } else if (info.menuItemId === 'page-audio') {
    send({ url: info.pageUrl || referer, forceVideo: true, audioOnly: true });
  }
});

// ---------------------------------------------------------- download takeover

// Chrome replays downloads.onCreated for everything already in its download
// list when the browser starts. Arriving here is therefore no proof that a
// file is being fetched right now: the record of a download finished last week
// looks like a fresh one apart from its state and the time it began. Acting on
// one cancels nothing and fetches the whole history over again.
const FRESH_MS = 60 * 1000;

function isLiveDownload(item) {
  if (item.state !== 'in_progress') return false;
  const started = Date.parse(item.startTime || '');
  return !Number.isFinite(started) || Date.now() - started < FRESH_MS;
}

// URLs handed back to Chrome because Fletch could not take them. Kept in
// session storage rather than a variable: the service worker is stopped
// whenever it falls idle, and an entry forgotten that way means the hand-back
// is caught as if it were new and handed back again, without end. Entries
// expire instead of being removed on sight, so a redirect that changes the URL
// cannot slip past on the second pass either.
const HANDBACK_KEY = 'handedBack';
const HANDBACK_MS = 5 * 60 * 1000;

async function handedBackMap() {
  const stored = await chrome.storage.session.get(HANDBACK_KEY);
  const map = stored[HANDBACK_KEY] || {};
  const now = Date.now();
  for (const [url, at] of Object.entries(map)) {
    if (now - at > HANDBACK_MS) delete map[url];
  }
  return map;
}

async function wasHandedBack(urls) {
  return serialised(async () => {
    const map = await handedBackMap();
    return urls.some((url) => map[url]);
  });
}

async function markHandedBack(urls, mark = true) {
  return serialised(async () => {
    const map = await handedBackMap();
    for (const url of urls.filter(Boolean)) {
      if (mark) map[url] = Date.now();
      else delete map[url];
    }
    await chrome.storage.session.set({ [HANDBACK_KEY]: map });
  });
}

// Nobody clicks ten downloads in a second. A burst on this scale means
// something upstream is wrong — a page script gone mad, a browser behaviour
// nobody has met yet — and the honest answer to not understanding what is
// happening is to stop touching it, not to act on all of it.
//
// This is deliberately not a fix for the history replay, which is handled
// above and tested. It is the ceiling that was missing when that went wrong:
// the net for the next fault, whatever it turns out to be. The cost of being
// wrong here is a handful of downloads that Chrome keeps for itself, which is
// the harmless direction.
const BURST_KEY = 'takeoverBurst';
const BURST_WINDOW_MS = 10 * 1000;
const BURST_COOLDOWN_MS = 60 * 1000;

// Twelve takeovers inside the window is already several times faster than
// anyone clicks. This is a rate, not a queue depth: how many downloads Fletch
// is willing to run at once says nothing about how many a page should be
// allowed to start on its own, and a runaway is exactly the fault this net
// exists to catch. So the queue setting can only lower it, never raise it.
const BURST_CEILING = 12;

/**
 * The ceiling: no more at once than Fletch will actually run, and never more
 * than a person could plausibly have asked for.
 *
 * Taking over more than the app can start achieves nothing but a longer queue,
 * so a small queue lowers this — the figure comes from /config rather than
 * being a second number here to go quietly out of date. A large queue does not
 * raise it, because the thing being measured is a page firing downloads by
 * itself, and no queue size makes that something the user wanted.
 */
async function burstLimit() {
  const { maxConcurrent } = await config();
  const queue = Math.max(1, Number(maxConcurrent) || DEFAULTS.maxConcurrent);
  return Math.min(queue, BURST_CEILING);
}

/**
 * Record this takeover and say whether the extension should stand down.
 *
 * Kept in session storage for the same reason as the hand-back record: a
 * counter in a variable is reset every time Chrome stops the idle service
 * worker, which is precisely when a runaway would be at its worst.
 */
async function burstTripped() {
  const limit = await burstLimit();
  return serialised(async () => {
    const now = Date.now();
    const stored = await chrome.storage.session.get(BURST_KEY);
    const state = stored[BURST_KEY] || { times: [], until: 0 };

    if (state.until > now) return true; // still standing down

    const times = (state.times || []).filter((t) => now - t < BURST_WINDOW_MS);
    times.push(now);

    const tripped = times.length > limit;
    if (tripped) state.until = now + BURST_COOLDOWN_MS;
    state.times = times;
    await chrome.storage.session.set({ [BURST_KEY]: state });

    if (tripped) {
      notify('Fletch has stepped back',
        'Downloads were arriving faster than anyone could click. Your browser is handling them for the next minute.');
    }
    return tripped;
  });
}

// Whether the app is up, asked before anything is cancelled so that a closed
// Fletch leaves the browser's own downloads alone entirely, rather than
// stopping each one and starting it again.
let appSeenAt = 0;
let appSeenOk = false;

async function appIsRunning() {
  if (Date.now() - appSeenAt < 5000) return appSeenOk;
  const cfg = await config();
  const signal = AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined;
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/ping`, { signal });
    appSeenOk = res.ok;
  } catch {
    appSeenOk = false;
  }
  appSeenAt = Date.now();
  // The app is here and we have not asked it about itself in a while. Done on
  // this path rather than a timer because a service worker cannot keep one.
  if (appSeenOk && Date.now() - Number(cfg.configAt || 0) > CONFIG_REFRESH_MS) {
    refreshAppConfig(cfg.port, cfg.token).catch(() => {});
  }
  return appSeenOk;
}

function extensionOf(url, filename) {
  const name = filename || (() => {
    try { return new URL(url).pathname.split('/').pop() || ''; } catch { return ''; }
  })();
  const dot = name.lastIndexOf('.');
  return dot > -1 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * The IDM move: when Chrome starts a download, stop it and give it to Fletch
 * instead. Chrome is cancelled first so the file is never fetched twice; if
 * Fletch cannot be reached, the download is handed straight back to Chrome so
 * nothing is ever silently lost.
 */
chrome.downloads.onCreated.addListener(async (item) => {
  if (!isLiveDownload(item)) return;

  const { takeover, skipExt } = await config();
  if (!takeover) return;

  const url = item.finalUrl || item.url || '';
  // blob:, data: and filesystem: URLs exist only inside the page; Fletch has
  // nothing it could re-request, so Chrome keeps those.
  if (!/^https?:\/\//i.test(url)) return;

  // Both spellings: a redirect leaves the hand-back with a finalUrl that is
  // not the URL it was started with.
  const urls = [item.url, item.finalUrl].filter(Boolean);
  if (await wasHandedBack(urls)) return;

  const skips = String(skipExt || '').split(/[,\s]+/).map((s) => s.trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
  if (skips.length && skips.includes(extensionOf(url, item.filename))) return;

  // Nothing to take over with: let Chrome get on with it untouched.
  if (!await appIsRunning()) return;

  // Too many, too fast to be a person: leave the rest to the browser.
  if (await burstTripped()) return;

  let cancelled = false;
  try { await chrome.downloads.cancel(item.id); cancelled = true; } catch { /* finished first */ }
  // It beat us to it and Chrome has the file. Taking it over now would only
  // fetch a second copy of something already on disk.
  if (!cancelled) return;
  try { await chrome.downloads.erase({ id: item.id }); } catch { /* already gone */ }

  const sent = await send({
    url,
    headers: item.referrer ? { Referer: item.referrer } : {},
    show: false,
  }, true);

  // This link went to Fletch moments ago. Chrome starting it again is the
  // browser's own retry, or a page asking twice — either way Fletch has it,
  // and handing it back now would fetch a second copy of the same file.
  if (sent && sent.duplicate) return;

  if (sent && !sent.needProtocol) {
    const name = (sent.added && sent.added[0] && sent.added[0].title) || 'Queued in Fletch.';
    notify('Caught by Fletch', name);
    return;
  }

  // Fletch refused the download, or went away between the ping and the
  // request. Either way nothing is queued — a truthy answer was once taken as
  // success here, which lost the file altogether — so put it back the way it
  // was.
  await markHandedBack(urls);
  try {
    await chrome.downloads.download({ url });
    notify('Fletch could not take that', 'Chrome is handling this download instead.');
  } catch {
    await markHandedBack(urls, false);
    notify('Download could not be started', url.slice(0, 120));
  }
});

// ---------------------------------------------------------------- sniffing

function remember(tabId, url, type) {
  if (tabId < 0) return;
  const list = seen.get(tabId) || [];
  if (list.some((x) => x.url === url)) return;
  list.unshift({ url, type: type || '', at: Date.now() });
  seen.set(tabId, list.slice(0, 40));
  chrome.action.setBadgeText({ tabId, text: String(Math.min(99, list.length)) });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#FF9A2E' });
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const header = (details.responseHeaders || [])
      .find((h) => h.name.toLowerCase() === 'content-type');
    const type = header ? header.value : '';
    if (MEDIA_TYPE_RE.test(type) || /mpegurl|dash\+xml/i.test(type) || MEDIA_RE.test(details.url)) {
      // Ad and tracking pixels masquerade as media often enough to be worth skipping.
      if (/\/(ads?|beacon|pixel|analytics)\//i.test(details.url)) return;
      remember(details.tabId, details.url, type);
      // Tell the content script that media is flowing so it can show the
      // grabber button immediately, without waiting for the next poll.
      if (details.tabId >= 0) {
        chrome.tabs.sendMessage(details.tabId, { type: 'media-detected', url: details.url }).catch(() => {});
      }
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => seen.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) {
    seen.delete(tabId);
    chrome.action.setBadgeText({ tabId, text: '' });
  }
});

// ---- browser-assisted download tracking -------------------------------------
// When Fletch cannot download a file (TLS fingerprinting, 403, etc.), the
// browser downloads it instead. Track progress and report to Fletch.

// downloadId -> { url, filePath, size, startId, doneId }. In session storage
// rather than a Map: a download outlives the service worker easily, and a
// record lost with the worker is a download Fletch is left waiting on for ever.
const BROWSER_KEY = 'browserDownloads';

async function rememberBrowserDownload(id, info) {
  await serialised(async () => {
    const stored = await chrome.storage.session.get(BROWSER_KEY);
    const map = stored[BROWSER_KEY] || {};
    map[String(id)] = info;
    await chrome.storage.session.set({ [BROWSER_KEY]: map });
  });
}

/**
 * The record for this download, taken away in the same breath when it is over.
 *
 * Chrome will report a download finishing more than once — a 'complete' and
 * the byte count that comes with it, a cancellation that arrives after the
 * file is already there. Removing the record inside the same serialised turn
 * that reads it means the second report finds nothing and says nothing, so an
 * ending reaches Fletch exactly once.
 */
async function takeBrowserDownload(id, finished) {
  return serialised(async () => {
    const stored = await chrome.storage.session.get(BROWSER_KEY);
    const map = stored[BROWSER_KEY] || {};
    const info = map[String(id)];
    if (!info) return null;
    if (finished) {
      delete map[String(id)];
      await chrome.storage.session.set({ [BROWSER_KEY]: map });
    }
    return info;
  });
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta || delta.id == null) return;
  const state = delta.state && delta.state.current;
  const over = state === 'complete' || state === 'interrupted';
  const info = await takeBrowserDownload(delta.id, over);
  if (!info) return;

  if (state === 'complete') {
    const items = await new Promise((r) => chrome.downloads.search({ id: delta.id }, r));
    const item = items && items[0];
    await reportBrowserDownload('done', {
      browserDownloadId: delta.id,
      url: info.url,
      requestId: info.doneId,
      filePath: item ? item.filename : info.filePath,
      downloaded: item ? item.fileSize : info.size,
      size: item ? item.fileSize : info.size,
    });
  } else if (state === 'interrupted') {
    await reportBrowserDownload('done', {
      browserDownloadId: delta.id,
      url: info.url,
      requestId: info.doneId,
      error: (delta.error && delta.error.current) || 'Download interrupted',
    });
  } else if (delta.bytesReceived && delta.bytesReceived.current != null) {
    const items = await new Promise((r) => chrome.downloads.search({ id: delta.id }, r));
    const item = items && items[0];
    await reportBrowserDownload('progress', {
      browserDownloadId: delta.id,
      url: info.url,
      downloaded: delta.bytesReceived.current,
      size: item ? item.totalBytes : info.size,
    });
  }
});

async function reportBrowserDownload(type, payload) {
  try {
    const { port, token } = await config();
    if (!token) return;
    let endpoint = '/browser-download-progress';
    if (type === 'start') endpoint = '/browser-download-start';
    else if (type === 'done') endpoint = '/browser-download-done';
    await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...identityHeaders() },
      body: JSON.stringify(payload),
    });
  } catch { /* Fletch not running */ }
}

// In the grabber button handler, when falling back to browser download:
// register the download for progress tracking.

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type === 'list') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      reply({ items: (tab && seen.get(tab.id)) || [], page: tab ? tab.url : '', title: tab ? tab.title : '' });
    });
    return true;
  }
  if (msg.type === 'send') {
    send(msg.payload).then((r) => reply({ ok: Boolean(r) }));
    return true;
  }
  // From the in-page grabber button and the magnet-link handler. Quiet: the
  // content script shows its own feedback in the corner of the page.
  if (msg.type === 'grab-video' || msg.type === 'grab-magnet') {
    lastSendError = '';
    const endpoint = msg.type === 'grab-video' ? '/add-and-wait' : '/add';
    send({ ...msg.payload, show: false }, true, endpoint)
      .then(async (r) => {
        if (r && r.duplicate) { reply({ ok: true, reason: '' }); return; }
        if (r && r.needProtocol) {
          // Fletch is not running. Trigger the fletch:// protocol via a
          // hidden iframe so no visible tab or popup appears. Windows will
          // launch Fletch with the link attached.
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0]) {
              chrome.tabs.sendMessage(tabs[0].id, { type: 'trigger-protocol', url: msg.payload.url });
            }
          });
          reply({ ok: true, reason: '' });
          return;
        }
        if (r) { reply({ ok: true, reason: '' }); return; }
        // Fletch could not download (TLS fingerprinting, 403, connection
        // reset, etc.). Fall back to the browser's own download mechanism.
        try {
          const cfg = await config();
          const opts = { url: msg.payload.url };
          let name = msg.payload.url.split('/').pop().split('?')[0] || 'download';
          if (!name.includes('.')) name += '.mp4';
          name = name.replace(/[<>:"/\\|?*]/g, '_');
          if (cfg.downloadDir) {
            const browserDlDir = cfg.downloadDir.replace(/\\/g, '/');
            const dlMatch = browserDlDir.match(/Downloads\/(.+)$/i);
            if (dlMatch) {
              opts.filename = dlMatch[1] + '/' + name;
            } else {
              opts.filename = 'Fletch/' + name;
            }
          }
          // This download is the extension's own, standing in for Fletch. The
          // takeover listener must leave it alone: cancelling it would stop
          // the very file we are here to fetch, hand it back to Fletch, which
          // has just refused it, and start the round again.
          await markHandedBack([msg.payload.url]);
          const downloadId = await chrome.downloads.download(opts);
          // Both ids are settled now rather than at the moment each report is
          // sent, so a report that has to be repeated repeats itself exactly
          // and Fletch recognises it instead of making a second task of it.
          const startId = newRequestId();
          const doneId = newRequestId();
          await rememberBrowserDownload(downloadId, {
            url: msg.payload.url,
            filePath: opts.filename || name,
            size: null,
            startId,
            doneId,
          });
          await reportBrowserDownload('start', {
            browserDownloadId: downloadId,
            url: msg.payload.url,
            requestId: startId,
            filename: name,
          });
          reply({ ok: true, reason: '' });
        } catch (e) {
          reply({ ok: false, reason: lastSendError || 'Download failed' });
        }
      });
    return true;
  }
  if (msg.type === 'ping') {
    config().then(async ({ port }) => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/ping`);
        reply({ ok: res.ok });
      } catch { reply({ ok: false }); }
    });
    return true;
  }
  return false;
});
