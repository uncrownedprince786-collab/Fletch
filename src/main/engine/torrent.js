'use strict';
const path = require('path');
const fsp = require('fs/promises');
const { EventEmitter } = require('events');

// WebTorrent ships as ESM, so it is pulled in with a dynamic import the first
// time a torrent is actually started. That keeps a fairly heavy dependency out
// of startup for the many people who never touch a magnet link.

// How the swarm is allowed to find us is a privacy decision, not a constant.
//
// DHT is a public, crawlable index of who holds which torrent: leave it on and
// anyone scraping that index can tie an IP to a file. Peer exchange and local
// discovery widen the swarm the same way, so both are off. Trackers still do
// their job, which is why every link that already worked keeps working.
//
// UPnP stays on because it is worth real throughput, and the mapping is dropped
// again the moment nothing is downloading (see releaseClient).
const clientSettings = {
  dht: false,
  lsd: false,
  utPex: false,
  natUpnp: true,
  natPmp: true,
  uploadLimit: -1, // -1 = uncapped. Throttling upload to 0 slows the download.
  maxConns: 80,
};

let clientGeneration = 0;
const clients = new Map(); // "<generation>:<privacy|dht>" -> Promise<WebTorrent>

function applyUploadLimit(client) {
  if (!client || client.destroyed) return;
  try { client.throttleUpload(clientSettings.uploadLimit); } catch { /* older client */ }
}

/**
 * Change what new torrent clients are allowed to do.
 *
 * Options such as DHT are fixed when a client is constructed, so a change bumps
 * the generation. Running downloads keep their client; the next one built picks
 * up the new settings, and nothing in flight is torn down.
 */
function configureClient(patch = {}) {
  let structural = false;
  for (const key of ['dht', 'lsd', 'utPex', 'natUpnp', 'natPmp']) {
    if (patch[key] !== undefined && Boolean(patch[key]) !== clientSettings[key]) {
      clientSettings[key] = Boolean(patch[key]);
      structural = true;
    }
  }
  if (patch.uploadLimit !== undefined) clientSettings.uploadLimit = Number(patch.uploadLimit);
  if (patch.maxConns !== undefined) clientSettings.maxConns = Number(patch.maxConns);
  if (structural) clientGeneration += 1;
  for (const pending of clients.values()) {
    pending.then((client) => { if (client) applyUploadLimit(client); }).catch(() => {});
  }
}

async function getClient(opts = {}) {
  const useDht = opts.useDht === undefined ? clientSettings.dht : Boolean(opts.useDht);
  const key = `${clientGeneration}:${useDht ? 'dht' : 'privacy'}`;
  let pending = clients.get(key);
  if (!pending) {
    pending = (async () => {
      const { default: WebTorrent } = await import('webtorrent');
      return new WebTorrent({
        maxConns: Math.max(10, Math.min(200, opts.maxConns || clientSettings.maxConns)),
        dht: useDht,
        lsd: clientSettings.lsd,
        utPex: clientSettings.utPex,
        natUpnp: clientSettings.natUpnp,
        natPmp: clientSettings.natPmp,
        uploadLimit: clientSettings.uploadLimit,
        // TCP only. With uTP available WebTorrent puts nearly every peer on
        // it, and on a real swarm that measured clearly slower: 2.88 MB/s
        // against 3.7 over TCP from the same peers. The packaged app leaves
        // the uTP module out anyway; saying so here makes a run from source
        // behave the same.
        utp: false,
      });
    })();
    clients.set(key, pending);
  }
  return pending;
}

async function destroyClient() {
  const pending = [...clients.values()];
  clients.clear();
  clientGeneration += 1;
  await Promise.all(pending.map((p) => p
    .then((client) => client && new Promise((r) => client.destroy(() => r())))
    .catch(() => null)));
}

/** True when a magnet carries tracker links of its own. */
function hasTrackers(value) {
  const v = String(value || '');
  // A .torrent file brings its own tracker list, so it never needs DHT.
  if (/^https?:/i.test(v)) return true;
  return /[?&]tr=/i.test(v);
}

function isTorrentSource(value) {
  const v = String(value || '').trim();
  if (/^magnet:\?/i.test(v)) return true;
  if (/^https?:\/\/\S+\.torrent(\?|$)/i.test(v)) return true;
  if (/\.torrent$/i.test(v) && !/^https?:/i.test(v)) return true;
  return false;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * The info hash a magnet names, as lowercase hex, or '' if there is none.
 *
 * Magnets spell it one of two ways: 40 hex characters, or — from older
 * indexers and anything that came through a BEP 9 client — 32 base32 ones.
 * WebTorrent only ever reports the hex form on `torrent.infoHash`, so the
 * base32 spelling has to be folded into it before the two can be compared.
 * Without that, resuming a torrent fails to recognise the torrent it already
 * has and quietly starts a second copy of it.
 */
function infoHashFrom(source) {
  const m = /xt=urn:btih:([a-z0-9]+)/i.exec(String(source || ''));
  if (!m) return '';
  const raw = m[1];
  if (/^[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(raw)) return '';
  let bits = '';
  for (const ch of raw.toUpperCase()) bits += BASE32.indexOf(ch).toString(2).padStart(5, '0');
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.slice(0, 40);
}

/** The display name a magnet carries, before any metadata arrives. */
function nameFromMagnet(uri) {
  const m = /[?&]dn=([^&]+)/i.exec(String(uri || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch { return m[1]; }
}

// Public trackers added to every torrent, on top of whatever the link or
// .torrent file names. With DHT and peer exchange off by default, trackers are
// the only way Fletch hears about peers, so the more good ones the swarm is
// announced to, the more peers there are to download from. Each was checked to
// answer a tracker handshake when this list was made; one that has since gone
// dark costs nothing but a failed announce.
//
// They do learn this computer's address and which torrent it wants — as every
// tracker the link itself names already does.
const EXTRA_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker-udp.gbitt.info:80/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://tracker.qu.ax:6969/announce',
  'udp://tracker.theoks.net:6969/announce',
  'udp://tracker.bittor.pw:1337/announce',
  // Over HTTP, for networks that block UDP outright.
  'http://tracker.opentrackr.org:1337/announce',
  'wss://tracker.openwebtorrent.com',
];
// The old name, kept for anything that still asks for it.
const FALLBACK_TRACKERS = EXTRA_TRACKERS;

/**
 * One torrent, presented with the same shape as the HTTP and HLS downloaders
 * so the queue does not have to care which it is driving.
 */
class TorrentDownload extends EventEmitter {
  constructor(spec) {
    super();
    this.source = spec.url;
    this.dir = spec.dir;
    this.maxConns = spec.maxConns || 80;
    this.addPeers = spec.addPeers || [];
    this.announce = spec.announce;
    this.metadataTimeout = spec.metadataTimeout || 90000;
    // A magnet with no trackers at all has nothing to ask but the DHT, so it
    // gets DHT for itself rather than failing with "no peers answered".
    this.useDht = Boolean(spec.useDht);
    this.client = null;

    this.state = 'idle';
    this.downloaded = 0;
    this.size = null;
    this.speed = 0;
    this.progressRatio = 0;
    this.peers = 0;
    this.filePath = '';

    this.torrent = null;
    this._stop = null;
    this._tick = null;
    this._settle = null;
  }

  get progress() { return this.progressRatio; }
  get eta() {
    if (!this.torrent || !this.size || this.speed <= 0) return null;
    const left = this.size - this.downloaded;
    return left <= 0 ? 0 : left / this.speed;
  }

  pause() {
    this._stop = 'paused';
    this.state = 'paused';
    if (this.torrent) try { this.torrent.pause(); } catch { /* going away */ }
    if (this._settle) this._settle({ paused: true });
  }

  cancel() {
    this._stop = 'cancelled';
    this.state = 'cancelled';
    this._teardown(true);
    if (this._settle) this._settle({ cancelled: true });
  }

  async _teardown(destroyStore) {
    if (this._tick) { clearInterval(this._tick); this._tick = null; }
    if (this._peerTimer) { clearInterval(this._peerTimer); this._peerTimer = null; }
    const t = this.torrent;
    this.torrent = null;
    if (!t) return;
    try {
      const client = this.client || await getClient({ maxConns: this.maxConns, useDht: this.useDht });
      await new Promise((r) => client.remove(t, { destroyStore }, () => r()));
    } catch { /* already gone */ }
  }

  /** The shape the queue expects when a stop beat us to the starting line. */
  _stopResult() {
    return this._stop === 'cancelled' ? { cancelled: true } : { paused: true };
  }

  async start() {
    // `_stop` is deliberately not cleared here: a pause or cancel that arrived
    // between construction and this call is a real instruction, and clearing
    // it would quietly start a download the user has already stopped.
    if (this._stop) return this._stopResult();
    this.state = 'running';
    await fsp.mkdir(this.dir, { recursive: true });

    const client = await getClient({ maxConns: this.maxConns, useDht: this.useDht });
    this.client = client;
    // Bringing WebTorrent up takes a moment the first time — it is an ESM
    // import and a listening socket — and a user who hits Pause during it had
    // no torrent to pause. Honour it now, before one exists to be left behind.
    if (this._stop) return this._stopResult();

    const wantedHash = infoHashFrom(this.source);
    const existing = client.torrents.find((t) => (
      t.magnetURI === this.source
      || (t.infoHash && (
        t.infoHash.toLowerCase() === String(this.source).toLowerCase()
        || (wantedHash && t.infoHash.toLowerCase() === wantedHash)
      ))
    ));

    let torrent;
    if (existing) {
      torrent = existing;
      // This is the resume path. The queue builds a brand new downloader and
      // hands it the same link, and the torrent it finds here is the one our
      // predecessor paused — still in the client, still paused. Nothing else
      // in the app will ever un-pause it, so if this call is missed the
      // download simply sits at whatever percentage it stopped at forever.
      try { existing.resume(); } catch { /* already running, or going away */ }
      // A paused torrent stops announcing, so the swarm has long since
      // forgotten us and the peers it had have dropped the connection. Asking
      // the trackers again is what actually gets the pieces moving.
      try {
        const tracker = existing.discovery && existing.discovery.tracker;
        if (tracker && typeof tracker.update === 'function') tracker.update();
      } catch { /* no tracker client on this torrent; the peers we have will do */ }
    } else {
      torrent = client.add(this.source, {
        path: this.dir,
        // Added to the link's own trackers, not instead of them.
        announce: this.announce || EXTRA_TRACKERS,
        // Piece order stays WebTorrent's default. Rarest-first was measured
        // against it on a real swarm and was no faster (3.50 vs 3.71 MB/s).
      });
    }
    this.torrent = torrent;

    // Manually supplied peers have to be offered once the torrent has an
    // infoHash and a swarm to put them in; offering them earlier is a no-op.
    // They are re-offered until one sticks, since a refused connection during
    // startup is common and silent.
    if (this.addPeers.length) {
      const offer = () => {
        for (const peer of this.addPeers) {
          try { torrent.addPeer(peer); } catch { /* bad address, carry on */ }
        }
      };
      if (torrent.infoHash) offer();
      else torrent.once('infoHash', offer);
      this._peerTimer = setInterval(() => {
        if (!this.torrent || this.torrent.numPeers > 0 || this._stop) {
          clearInterval(this._peerTimer);
          this._peerTimer = null;
          return;
        }
        offer();
      }, 2000);
    }

    this._tick = setInterval(() => this._emit(), 500);

    const result = await new Promise((resolve, reject) => {
      this._settle = resolve;

      // On the resume path the details are already here, so there is nothing
      // for a metadata timeout to wait for. Arming it anyway would fail a
      // perfectly healthy download ninety seconds into every resume.
      const hasMetadata = Boolean(torrent.metadata || torrent.ready || (torrent.files && torrent.files.length));
      let gotMetadata = hasMetadata;

      // A magnet with no reachable peers would otherwise hang indefinitely.
      const metaTimer = hasMetadata ? null : setTimeout(() => {
        if (!gotMetadata && !this._stop) {
          reject(new Error(
            'No peers answered within '
            + `${Math.round(this.metadataTimeout / 1000)}s, so the torrent details never arrived. `
            + 'The link may be dead, or your network may be blocking peer traffic.'
          ));
        }
      }, this.metadataTimeout);
      const clearMeta = () => { if (metaTimer) clearTimeout(metaTimer); };

      // Pause and cancel are synchronous and can land in the gap between the
      // constructor and here, while the client was still coming up. Until
      // `_settle` was assigned there was nobody to tell, so check for one now.
      if (this._stop) {
        clearMeta();
        return resolve(this._stopResult());
      }

      const onMetadata = () => {
        gotMetadata = true;
        clearMeta();
        this.size = torrent.length;
        this.emit('stage', '');
        this.emit('meta', {
          name: torrent.name,
          size: torrent.length,
          files: torrent.files.map((f) => ({ name: f.name, size: f.length })),
        });
      };

      if (hasMetadata) onMetadata();
      else {
        this.emit('stage', 'Finding peers…');
        torrent.once('metadata', onMetadata);
      }

      // A torrent that finished before it was paused has already fired 'done',
      // and that event fires once. Waiting for it again would hang the queue
      // on a download that is sitting complete on the disk.
      if (torrent.done || torrent.progress === 1) {
        clearMeta();
        return resolve({ done: true });
      }

      torrent.once('done', () => {
        clearMeta();
        resolve({ done: true });
      });
      torrent.once('error', (err) => {
        clearMeta();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    }).finally(() => { this._settle = null; });

    if (this._tick) { clearInterval(this._tick); this._tick = null; }

    if (result && result.cancelled) return { cancelled: true };
    if (result && result.paused) { this.speed = 0; this._emit(); return { paused: true }; }

    // Where the finished data actually landed.
    const biggest = torrent.files.slice().sort((a, b) => b.length - a.length)[0];
    this.filePath = torrent.files.length > 1
      ? path.join(this.dir, torrent.name)
      : path.join(this.dir, biggest ? biggest.path : torrent.name);

    this.size = torrent.length;
    this.downloaded = torrent.length;
    this.progressRatio = 1;
    this.state = 'done';
    this.speed = 0;
    this._emit();

    // Keep seeding until the queue tells us otherwise; the manager decides.
    this.emit('done', {
      filePath: this.filePath,
      size: torrent.length,
      name: torrent.name,
      files: torrent.files.length,
    });
    return { filePath: this.filePath, size: torrent.length };
  }

  /** Stop sharing and release the torrent, keeping the downloaded files. */
  async stopSeeding() {
    await this._teardown(false);
  }

  /** The piece bitfield, folded into blocks the progress bar can draw. */
  _pieceBlocks(buckets = 36) {
    const t = this.torrent;
    if (!t || !t.pieces || !t.bitfield) return [];
    const total = t.pieces.length;
    if (!total) return [];
    const per = Math.max(1, Math.ceil(total / buckets));
    const out = [];
    for (let start = 0; start < total; start += per) {
      const end = Math.min(total, start + per);
      let have = 0;
      for (let i = start; i < end; i++) if (t.bitfield.get(i)) have++;
      out.push({ start, end: end - 1, pos: start + have, done: have / (end - start), state: 'active' });
    }
    return out;
  }

  _emit() {
    const t = this.torrent;
    if (t) {
      this.downloaded = t.downloaded;
      this.size = t.length || this.size;
      this.speed = t.downloadSpeed || 0;
      this.progressRatio = t.progress || 0;
      this.peers = t.numPeers || 0;
    }
    this.emit('progress', {
      downloaded: this.downloaded,
      size: this.size,
      speed: this.speed,
      progress: this.progressRatio,
      eta: this.eta,
      connections: this.peers,
      segments: this._pieceBlocks(),
      note: this.peers
        ? `${this.peers} peer${this.peers === 1 ? '' : 's'}`
        : 'looking for peers',
    });
  }
}

module.exports = {
  TorrentDownload, isTorrentSource, nameFromMagnet, hasTrackers,
  configureClient, getClient, destroyClient, FALLBACK_TRACKERS, EXTRA_TRACKERS,
};
