#!/usr/bin/env node
// Soldat Web spectator hub: the public counterpart of relay/play.mjs. It serves the
// spectator page and streams matches of the game servers named in its config. For each
// watched server it holds a single spectator connection (relay/lib/hub.mjs) that all
// viewers share; viewers pick a server by its id and never send anything to it. Viewers
// chat with each other (relay/lib/chat.mjs): everyone on the site, or the viewers of a server.
// Servers with `record` get their matches recorded while watched (relay/lib/recorder.mjs):
// the page lists them, replays them and offers the demo files.
// No dependencies (Node.js 18+).
//
//   node relay/spectator.mjs [--config relay/spectator.json] [--port 8090]
//
// Config (JSON, see relay/spectator.example.json):
//   servers: [{ id, name, host, port, password?, delaySeconds?, group?, askPassword?, record?, game?, play?, country? }]
//                   the only servers it joins. group: the guide's tab the server is listed
//                   under (none: the main list); askPassword: viewers give the server's
//                   password (a link has it, /<id>?password=..., or the page asks), the hub
//                   keeps the last one that worked and then anyone can watch; record: demos
//                   of its matches while Soldat TV watches it; game: "reloaded" for a Soldat
//                   Reloaded server (relay/lib/reloaded/hub.mjs; its port is the game port);
//                   play: a Reloaded server's Play link in the guide, to its game on
//                   play.soldat.live: true for host:port, or the "host:port" to join (when
//                   host is internal); none, no link: an address is shown only for a
//                   server put on the play relay's list too (its SERVER_LIST or ALLOW);
//                   a server in a group (Gather) has none; country: its flag in the guide,
//                   two letters (ISO 3166), for a server the lobby doesn't list
//   reloaded        { dir (default data/reloaded next to the config): the map files the hubs
//                   fetched from Reloaded servers, for viewers' games to download; web (default
//                   reloaded/web/dist, the web build of the reloaded/ submodule): the game
//                   viewers watch a Reloaded server in, served at /reloaded/ }
//   recordings      { dir (default data/recordings next to the config), keepDays (14), maxGB (5),
//                   archive (false), minSeconds (60), minPlayers (2) }: shorter demos, or with
//                   fewer players, are not kept; the oldest go after keepDays or while all take
//                   more than maxGB, or with archive only once tools/archive-hf.py pushed them
//   playerName      name of the spectator on the servers (at most 23 characters)
//   notPlayers      names the server list does not count as players (a server's own bots the
//                   lobby counts as people, as "https://mellbot.site" on the #Mellouki servers)
//   delaySeconds    broadcast delay (anti ghosting), per server overridable
//   lingerSeconds   how long the spectator stays on a server after the last viewer left (with
//                   record, and a match under way then, until the match ends)
//   maxViewersPerIp, maxViewers, maxChatPerIp (chat connections, 2), origins (other page
//   origins allowed), trustProxy,
//   lobbyUrl (the Soldat lobby's server list, for the current map and players of servers not
//             watched; their names come from .../server/<ip>/<port>/players next to it)
// Environment: PORT, ROOT, CONFIG.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import dns from 'node:dns/promises';
import net from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { log, makeArg, originChecker, clientIpOf, requestUrl } from './lib/util.mjs';
import { serveStatic, sendFile, assetVersion } from './lib/static.mjs';
import { acceptWebSocket, wsFrame } from './lib/ws.mjs';
import { proxyFiles } from './lib/files.mjs';
import { Hub } from './lib/hub.mjs';
import { ReloadedHub } from './lib/reloaded/hub.mjs';
import { makeReloadedFiles } from './lib/reloaded/files.mjs';
import { makeReloadedPlays } from './lib/reloaded/plays.mjs';
import { makeLobby, makeLobbyPlayers } from './lib/lobby.mjs';
import { makeChat } from './lib/chat.mjs';
import { makeRecordings, DEMO_ID, demoExt } from './lib/recorder.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = makeArg(process.argv.slice(2));
const CONFIG = path.resolve(arg('config', process.env.CONFIG || path.join(here, 'spectator.json')));
const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const PORT = parseInt(arg('port', process.env.PORT || config.port || '8090'), 10);
const ROOT = path.resolve(arg('root', process.env.ROOT || path.join(here, '..', 'web')));
const MAX_VIEWERS = config.maxViewers ?? 500;
const MAX_VIEWERS_PER_IP = config.maxViewersPerIp ?? 3;
const PLAYER_NAME = String(config.playerName || '[soldat.live] Soldat TV').slice(0, 23);
const LOBBY_URL = config.lobbyUrl || 'https://api.soldat.pl/v0/servers';
// not counted as players: notPlayers, and Soldat TV's own spectator (the lobby lists it a moment after it left)
const NOT_PLAYERS = new Set([...(config.notPlayers || []), PLAYER_NAME]);
const lobby = makeLobby(LOBBY_URL, log);
const lobbyPlayers = makeLobbyPlayers(LOBBY_URL, log);
const originAllowed = originChecker(new Set(config.origins || []));
const clientIp = clientIpOf(!!config.trustProxy);

// the game client is not served here: the public site only spectates
const HIDDEN = new Set(['/index.html', '/soldat.wasm', '/js/main.js', '/llms-tv.txt']);

const rec = config.recordings || {};
const recordings = (config.servers || []).some((s) => s.record) ? makeRecordings({
  dir: path.resolve(path.dirname(CONFIG), rec.dir || 'data/recordings'),
  keepDays: rec.keepDays ?? 14,
  maxBytes: (rec.maxGB ?? 5) * 1024 ** 3,
  archive: !!rec.archive,
  minSeconds: rec.minSeconds ?? 60,
  minPlayers: rec.minPlayers ?? 2,
  log,
}) : null;

const GAMES = { '1.7.1': Hub, reloaded: ReloadedHub };
// the Soldat Reloaded recordings kept without highlights and a rating: those found
const reloadedPlays = recordings && (config.servers || []).some((s) => s.game === 'reloaded')
  ? makeReloadedPlays(recordings, log) : null;
const reloaded = config.reloaded || {};
const reloadedFiles = (config.servers || []).some((s) => s.game === 'reloaded') ? makeReloadedFiles({
  dir: path.resolve(path.dirname(CONFIG), reloaded.dir || 'data/reloaded'),
  log,
}) : null;
const RELOADED_WEB = reloadedFiles
  ? (reloaded.web ? path.resolve(path.dirname(CONFIG), reloaded.web) : path.join(here, '..', 'reloaded', 'web', 'dist')) : null;

const hubs = new Map();
for (const s of config.servers || []) {
  if (!/^[a-z0-9_-]{1,32}$/i.test(s.id || '') || !s.host || !(s.port > 0 && s.port < 65536) ||
      (s.group != null && !/^[\w .'-]{1,24}$/.test(s.group)) || (s.game != null && !GAMES[s.game]) ||
      (s.play != null && s.play !== true && s.play !== false && !/^[\w.-]{1,253}:\d{1,5}$/.test(s.play)) ||
      (s.country != null && !/^[a-z]{2}$/i.test(s.country))) {
    throw new Error('bad server entry in config: ' + JSON.stringify(s));
  }
  if (hubs.has(s.id)) throw new Error('duplicate server id ' + s.id);
  hubs.set(s.id, new GAMES[s.game || '1.7.1']({ ...s, name: s.name || s.id }, {
    playerName: PLAYER_NAME, delaySeconds: config.delaySeconds ?? 0, log,
    lingerMs: (config.lingerSeconds ?? 20) * 1000, recordings, reloadedFiles,
  }));
}

// ---------------------------------------------------------------- viewers

const viewersByIp = new Map();
let viewerCount = 0;

// wrong passwords (askPassword servers), per address: a few tries, then a pause
const WRONG_MAX = 5, WRONG_WINDOW_MS = 10 * 60_000;
const wrongByIp = new Map();
function wrongTries(ip) {
  const w = wrongByIp.get(ip);
  return w && Date.now() - w.since < WRONG_WINDOW_MS ? w.count : 0;
}
function addWrong(ip) {
  const count = wrongTries(ip);
  wrongByIp.set(ip, { count: count + 1, since: count ? wrongByIp.get(ip).since : Date.now() });
}
setInterval(() => { for (const ip of wrongByIp.keys()) if (!wrongTries(ip)) wrongByIp.delete(ip); }, 60_000).unref();

function handleWatch(req, socket, head) {
  const ip = clientIp(req);
  if (!originAllowed(req)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  const count = viewersByIp.get(ip) || 0;
  if (count >= MAX_VIEWERS_PER_IP || viewerCount >= MAX_VIEWERS) {
    socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    return;
  }
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  viewersByIp.set(ip, count + 1);
  viewerCount++;
  let cleanup = () => {};
  ws.onclose = () => {
    viewerCount--;
    const c = (viewersByIp.get(ip) || 1) - 1;
    if (c <= 0) viewersByIp.delete(ip); else viewersByIp.set(ip, c);
    cleanup();
  };
  const hello = setTimeout(() => ws.close(1008), 10_000);
  let started = false;
  ws.onmessage = (msg, binary) => {
    // one request per connection: a second one would start another stream or download
    if (binary || started) return;
    started = true;
    clearTimeout(hello);
    let m;
    try { m = JSON.parse(msg); } catch (_) { ws.close(1003); return; }
    if (!m || typeof m !== 'object') { ws.close(1003); return; }
    const hub = typeof m.server === 'string' ? hubs.get(m.server) : null;
    if (!hub) { ws.sendText({ type: 'error', message: 'Unknown server.' }); ws.close(1008); return; }
    let password;
    if (m.type === 'watch' && hub.cfg.askPassword) {
      const refuse = (message, reason) => { ws.sendText({ type: 'error', message, reason }); ws.close(1008); };
      const blocked = wrongTries(ip) >= WRONG_MAX;
      if (!blocked && typeof m.password === 'string') password = m.password.slice(0, 64);
      const ok = hub.checkPassword(password);
      if (ok === 'missing' && blocked && m.password) { refuse('Too many wrong passwords. Try again in a few minutes.'); return; }
      if (ok === 'missing') { refuse('This server needs a password.', 'password'); return; }
      if (ok === 'wait') { refuse('Someone just tried a wrong password. Try again in a few seconds.'); return; }
    }
    if (m.type === 'watch') cleanup = watch(ws, ip, hub, password);
    else if (m.type === 'files' && !hub.cfg.game) cleanup = files(ws, ip, hub, m.files);
    else ws.close(1003);
  };
}

// A hub sends a datagram or message to all its viewers in a row: the frame is built for the
// first and reused for the others. It is kept until the end of the turn only, so a buffer
// changed later is framed again.
let lastPayload = null, lastFrame = null;
function frameOf(op, payload) {
  if (payload !== lastPayload) {
    if (lastPayload === null) queueMicrotask(() => { lastPayload = lastFrame = null; });
    lastPayload = payload;
    lastFrame = wsFrame(op, op === 0x1
      ? Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)) : payload);
  }
  return lastFrame;
}

function watch(ws, ip, hub, password) {
  const viewer = {
    send: (buf) => ws.sendRaw(frameOf(0x2, buf)),
    sendText: (obj) => ws.sendRaw(frameOf(0x1, obj)),
    cork: () => ws.cork(),
    uncork: () => ws.uncork(),
    close: (code) => ws.close(code),
    get buffered() { return ws.buffered; },
    password,
    wrongPassword: () => addWrong(ip),
  };
  let windowStart = Date.now(), windowCount = 0;
  ws.onmessage = (msg, binary) => {
    // game messages and pings alike: at most 200 a second, of at most 2 KB
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; windowCount = 0; }
    if (++windowCount > 200 || msg.length > 2048) return;
    if (!binary) {
      try {
        const c = JSON.parse(msg);
        if (c && c.type === 'ping' && typeof c.t === 'number') ws.sendText({ type: 'pong', t: c.t });
      } catch (_) {}
      return;
    }
    hub.fromViewer(viewer, msg);
  };
  hub.addViewer(viewer);
  log(`viewer ${ip} -> ${hub.cfg.id} (${hub.viewers.size} watching)`);
  return () => hub.removeViewer(viewer);
}

// map downloads from the watched server's file server (game port + 10); a Reloaded game
// downloads its maps from the hub over its own line (relay/lib/reloaded/hub.mjs)
const filesInFlight = new Map();

function files(ws, ip, hub, list) {
  const busy = filesInFlight.get(hub.cfg.id) || 0;
  if (busy >= 4) { ws.sendText({ type: 'error', message: 'busy, try again' }); ws.close(1013); return () => {}; }
  filesInFlight.set(hub.cfg.id, busy + 1);
  let stop = () => {};
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    filesInFlight.set(hub.cfg.id, (filesInFlight.get(hub.cfg.id) || 1) - 1);
    stop();
  };
  (async () => {
    try {
      let host = hub.cfg.host;
      if (net.isIP(host) === 0) host = (await dns.lookup(host, { family: 4 })).address;
      if (ws.closed) { release(); return; }
      stop = proxyFiles(ws, host, hub.cfg.port + 10, list);
      log(`file request ${ip} -> ${hub.cfg.id}`);
    } catch (e) {
      ws.sendText({ type: 'error', message: e.message });
      ws.close(1008);
      release();
    }
  })();
  return release;
}

// ---------------------------------------------------------------- chat

const chat = makeChat({ isRoom: (id) => hubs.has(id), perIp: config.maxChatPerIp ?? 2 });

function handleChat(req, socket, head) {
  const ip = clientIp(req);
  if (!originAllowed(req)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  if (!chat.accepts(ip)) { socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
  const ws = acceptWebSocket(req, socket, head);
  if (ws) chat.attach(ws, ip);
}

// ---------------------------------------------------------------- server list

// addresses of the configured servers, to find them in the lobby's list
const addresses = new Map();
async function resolveAll() {
  for (const h of hubs.values()) {
    try {
      const ip = net.isIP(h.cfg.host) ? h.cfg.host : (await dns.lookup(h.cfg.host, { family: 4 })).address;
      addresses.set(`${ip}:${h.cfg.port}`, h.cfg.id);
    } catch (e) {
      log(`cannot resolve ${h.cfg.host}: ${e.message}`);
    }
  }
}
resolveAll();
setInterval(resolveAll, 10 * 60_000).unref();

// the load, in the log every few minutes: what each hub passed on, and how late the
// event loop ran
const STATS_MS = 5 * 60_000;
const LOOP_SAMPLE_MS = 10;
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_SAMPLE_MS });
loopDelay.enable();
setInterval(() => {
  // the histogram holds whole sampling intervals: the delay is what is over
  const ms = (ns) => Math.max(0, ns / 1e6 - LOOP_SAMPLE_MS).toFixed(1);
  log(`event loop delay: p50 ${ms(loopDelay.percentile(50))} ms, p99 ${ms(loopDelay.percentile(99))} ms,` +
    ` max ${ms(loopDelay.max)} ms (${viewerCount} viewers)`);
  loopDelay.reset();
  for (const h of hubs.values()) {
    const line = h.takeStats();
    if (line) h.log(line);
  }
}, STATS_MS).unref();

// a Reloaded server's query answer as a lobby entry
function reloadedEntry(q) {
  return q && {
    Name: q.hostname, GameStyle: q.mode, CurrentMap: q.map, NumPlayers: q.players + q.bots, NumBots: q.bots,
    MaxPlayers: q.maxPlayers, Country: null,
  };
}

// The watchable servers, busiest first: what the hub knows when it watches, else what
// the lobby reports (servers outside the lobby show only their name until watched).
// fresh: someone pressed Refresh (the lobby is still asked at most every 5 seconds).
async function listServers(fresh) {
  const l = await lobby(fresh ? 5_000 : 15_000);
  const fromLobby = new Map();
  for (const e of l.servers) {
    const id = addresses.get(`${e.IP}:${e.Port}`);
    if (id) fromLobby.set(id, e);
  }
  const list = await Promise.all([...hubs.values()].map(async (h) => {
    const info = h.info();
    // a Reloaded server is in no 1.7.1 lobby: it says itself what it plays
    const e = h.query ? reloadedEntry(await h.query()) : fromLobby.get(h.cfg.id);
    const bots = e ? e.NumBots || 0 : 0;
    // who plays: the hub's own roster while it watches (with teams), else the lobby's names
    // (it has none of a Reloaded server's)
    let names = info.names ?? (e && !h.query && e.NumPlayers > 0
      ? (await lobbyPlayers(e.IP, e.Port))?.map((name) => ({ name })) ?? null
      : null);
    let players = info.players ?? (e ? e.NumPlayers : null);
    // the names that are no one playing (notPlayers) out of the count too
    if (names && NOT_PLAYERS.size) {
      const kept = names.filter((p) => !NOT_PLAYERS.has(p.name));
      if (players != null) players = Math.max(0, players - (names.length - kept.length));
      names = kept;
    }
    return {
      ...info,
      game: h.cfg.game || '1.7.1',
      group: h.cfg.group || null,
      record: !!h.cfg.record,
      locked: h.locked(),
      names,
      title: e ? e.Name : null,
      mode: e ? e.GameStyle : null,
      map: info.state === 'live' ? info.map : (e ? e.CurrentMap : info.map) || null,
      players,
      maxPlayers: e ? e.MaxPlayers : null,
      bots,
      country: h.cfg.country || (e ? e.Country : null),
      listed: !!e,
      // a Reloaded server's Play link (play.soldat.live/reloaded/?play=<host>:<port>): only
      // where the config asks for one and not in a group's tab (Gather), the one place a
      // server's address is in the listing
      play: h.cfg.game === 'reloaded' && h.cfg.play && !h.cfg.group
        ? (h.cfg.play === true ? `${h.cfg.host}:${h.cfg.port}` : h.cfg.play) : null,
    };
  }));
  const humans = (s) => (s.players || 0) - (s.bots || 0);
  list.sort((a, b) => humans(b) - humans(a) || (b.players || 0) - (a.players || 0) ||
    b.viewers - a.viewers || a.name.localeCompare(b.name));
  return { servers: list, updated: l.time };
}

// ---------------------------------------------------------------- recordings

// /api/demos: the recorded matches, newest first; ?id=<demo>, ?server=<id>, ?group=<name>
// (empty: the main list), ?limit=<n> (50). A replay's clips the page finds in its demo.
async function listDemos(url, res) {
  const q = url.searchParams;
  const filter = {};
  if (q.get('id')) filter.id = q.get('id');
  if (q.get('server')) filter.server = q.get('server');
  if (q.has('group')) filter.group = q.get('group') || null;
  const limit = Math.min(500, Math.max(1, parseInt(q.get('limit'), 10) || 50));
  const demos = recordings ? recordings.list(filter).slice(0, limit).map(({ delay, ...m }) => m) : [];
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ demos, keepDays: rec.keepDays ?? 14 }));
}

// /demos/<id>.sdm (a Soldat Reloaded server's: .srdm): the demo, gzipped on the way when the browser takes it. A demo never
// changes once its match is over (a recount of its score rewrites its .json, not it), so
// browsers and a cache in front (Cloudflare) keep it for good; a missing one is not kept
function serveDemo(req, res, id, ext) {
  let f = recordings && DEMO_ID.test(id) ? recordings.file(id) : null;
  if (f && demoExt(f.meta) !== ext) f = null;
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('not found'); return; }
  const etag = `"${f.meta.bytes.toString(16)}-${f.meta.end.toString(16)}"`;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${id}${ext}"`,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = f.meta.bytes;
  } else {
    headers['Content-Length'] = f.meta.rawBytes;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  if (gzip) sendFile(res, f.path); else sendFile(res, f.path, zlib.createGunzip());
}

// ---------------------------------------------------------------- http

// spectate.html as `edit` changes it (`kind` names the edit), built once per version of the file;
// status: the answer's (404: the page, saying what is not here)
const pages = new Map();  // kind -> { etag, html, gz }

// what the page loads under /v/<version>/ (lib/static.mjs assetVersion), kept by browsers and
// Cloudflare for good. The game's own files (soldat.smod, the .wasm) keep their addresses: one
// changed script would have everybody download those 13 MB again.
const ASSETS = ['js', 'gfx', 'intros', 'spectate.css', 'flags.png', 'play-regular.ttf', 'soldat-icon.png'];
const versioned = (html, version) =>
  html.replace(/\b(href|src)="(spectate\.css|js\/spectate\/main\.js|soldat-icon\.png)"/g, `$1="v/${version}/$2"`);
function serveVersioned(req, res, version, file) {
  const now = assetVersion(ROOT, ASSETS);
  if (!now.files.has(file) || HIDDEN.has(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('not found');
    return;
  }
  // (a page opened before an update asks for the old version: it gets the file there is, not kept)
  serveStatic(ROOT, req, res, { file, headers: {
    'Cache-Control': version === now.version ? 'public, max-age=31536000, immutable' : 'no-store' } });
}
function servePage(req, res, kind, edit, status = 200) {
  const file = path.join(ROOT, 'spectate.html');
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
    const { version } = assetVersion(ROOT, ASSETS);
    const etag = `"${kind}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-${version}"`;
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache',
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding' };
    if (status === 200) headers.ETag = etag;
    if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
    let page = pages.get(kind);
    if (!page || page.etag !== etag) {
      const html = versioned(edit(fs.readFileSync(file, 'utf8')), version);
      page = { etag, html: Buffer.from(html), gz: zlib.gzipSync(html) };
      pages.set(kind, page);
    }
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gzip) headers['Content-Encoding'] = 'gzip';
    const body = gzip ? page.gz : page.html;
    headers['Content-Length'] = body.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

// /demo: the page with the demo player's title, description and address
const DEMO_HEAD = {
  title: 'Soldat demo player · Watch .sdm demos of any version in your browser',
  description: 'Watch Soldat demos (.sdm) in your browser: any version from 1.2.0 to 1.7.1 plays here. ' +
    'Older demos are converted as they open, and you can download the converted file. No install, no account.',
  url: 'https://soldat.live/demo',
};
function serveDemoPage(req, res) {
  const attr = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  servePage(req, res, 'demo', (html) => html
    .replace(/<title>[^<]*<\/title>/, `<title>${DEMO_HEAD.title}</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, `$1${attr(DEMO_HEAD.description)}`)
    .replace(/(<link rel="canonical" href=")[^"]*/, `$1${DEMO_HEAD.url}`)
    .replace(/(<meta property="og:url" content=")[^"]*/, `$1${DEMO_HEAD.url}`)
    .replace(/(<meta property="og:title" content=")[^"]*/, `$1${attr(DEMO_HEAD.title)}`)
    .replace(/(<meta property="og:description" content=")[^"]*/, `$1${attr(DEMO_HEAD.description)}`));
}

// a Soldat Reloaded match's address (its server's, a replay's): the page marked so
// (<html data-game="reloaded">), which leaves the 1.7.1 game it loads for later, the match's own
// game coming first (js/spectate/main.js load171)
function servePageFor(req, res, game) {
  if (game === 'reloaded') servePage(req, res, 'reloaded', (html) => html.replace('<html lang="en">', '<html lang="en" data-game="reloaded">'));
  else servePage(req, res, 'tv', (html) => html);
}

const server = http.createServer((req, res) => {
  const url = requestUrl(req);
  if (!url) { res.writeHead(400).end(); return; }
  if (url.pathname === '/api/watch') {
    listServers(url.searchParams.has('fresh')).then(({ servers, updated }) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      // updated: when the lobby was asked (0: never), in the hub's clock like now
      res.end(JSON.stringify({ servers, updated, now: Date.now() }));
    }).catch((e) => { log('servers: ' + e.message); if (!res.headersSent) res.writeHead(500).end(); });
    return;
  }
  if (url.pathname === '/api/demos') {
    listDemos(url, res).catch((e) => { log('demos: ' + e.message); if (!res.headersSent) res.writeHead(500).end(); });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  const demo = /^\/demos\/([^/]+)(\.sdm|\.srdm)$/.exec(url.pathname);
  if (demo) {
    serveDemo(req, res, demo[1], demo[2]);
    return;
  }
  const asset = /^\/v\/([0-9a-f]{10})(\/.+)$/.exec(url.pathname);
  if (asset) { serveVersioned(req, res, asset[1], asset[2]); return; }
  if (url.pathname === '/') { servePage(req, res, 'tv', (html) => html); return; }
  // a recorded match: /replay?id=<demo>; one not here (gone to Hugging Face, or never) a 404, the
  // page saying so, or search engines keep its address as an empty page
  if (url.pathname === '/replay') {
    const demo = recordings && url.searchParams.get('id') ? recordings.list({ id: url.searchParams.get('id') })[0] : null;
    if (demo) servePageFor(req, res, demo.game);
    else servePage(req, res, 'missing', (html) => html, 404);
    return;
  }
  // the demo player's own address: the page, with the player's title and description for search
  // engines and link previews (the page opens on the player there: js/spectate/main.js demoPage)
  if (url.pathname === '/demo/') { res.writeHead(301, { Location: '../demo' + url.search }).end(); return; }
  if (url.pathname === '/demo') { serveDemoPage(req, res); return; }
  // one address for the page (search engines would list both)
  if (url.pathname === '/spectate.html') { res.writeHead(301, { Location: './' + url.search }).end(); return; }
  // a map the hubs fetched from a Reloaded server, by its SHA-256: a replay's, for the game
  const mapFile = reloadedFiles && /^\/reloaded\/maps\/([0-9a-f]{64})\.pms$/.exec(url.pathname);
  if (mapFile) {
    const bytes = reloadedFiles.get(mapFile[1]);
    if (!bytes) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length,
      'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : bytes);
    return;
  }
  // the game a Reloaded server is watched in (reloaded/web), shown in the page; not a page for
  // search engines to list (a black canvas to them)
  if (RELOADED_WEB && (url.pathname === '/reloaded' || url.pathname.startsWith('/reloaded/'))) {
    let file;
    try { file = decodeURIComponent(url.pathname.slice('/reloaded'.length)); } catch (_) { res.writeHead(400).end(); return; }
    if (file === '' || file.endsWith('/')) file += (file ? '' : '/') + 'index.html';
    serveStatic(RELOADED_WEB, req, res, { file, headers: { 'X-Robots-Tag': 'noindex' } });
    return;
  }
  // a server's own address (/<id>): the page, tuned in to it
  const id = url.pathname.slice(1);
  if (hubs.has(id)) { servePageFor(req, res, hubs.get(id).cfg.game); return; }
  if (url.pathname === '/llms.txt') { serveStatic(ROOT, req, res, { file: '/llms-tv.txt' }); return; }
  serveStatic(ROOT, req, res, { hidden: HIDDEN });
});

server.on('upgrade', (req, socket, head) => {
  const url = requestUrl(req);
  socket.on('error', () => {});
  if (url && url.pathname === '/watch') handleWatch(req, socket, head);
  else if (url && url.pathname === '/chat') handleChat(req, socket, head);
  else socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});

server.listen(PORT, () => {
  log(`Soldat Web spectator on http://localhost:${PORT}/ (serving ${ROOT})`);
  log(`servers: ${[...hubs.values()].map(h => `${h.cfg.id} (${h.cfg.host}:${h.cfg.port})`).join(', ') || 'none'}`);
  if (RELOADED_WEB && !fs.existsSync(path.join(RELOADED_WEB, 'soldat-reloaded.wasm'))) {
    log(`no Reloaded web build in ${RELOADED_WEB}: Reloaded servers can't be watched (docs/RELOADED.md)`);
  }
  if (reloadedPlays) reloadedPlays.backfill();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    for (const h of hubs.values()) h.disconnect('shutting down');
    // the demos being recorded are finished first (a few seconds at most)
    const settled = recordings ? recordings.settle() : Promise.resolve();
    Promise.race([settled, new Promise((r) => setTimeout(r, 10_000))]).then(() => setTimeout(() => process.exit(0), 200));
  });
}
