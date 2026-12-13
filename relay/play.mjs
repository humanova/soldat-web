#!/usr/bin/env node
// Soldat Web play relay: serves the browser client, proxies the lobby server list and
// bridges WebSocket <-> UDP so browsers can talk to Soldat 1.7.1 servers. Soldat Reloaded's
// game in the browser (reloaded/'s web build, served at /reloaded/) plays through it too, on
// a server the relay may join: { type: 'reloaded', host, port } (lib/reloaded/play.mjs).
// (relay/spectator.mjs is the public spectator hub; it shares only relay/lib.)
// No dependencies (Node.js 18+).
//
//   node relay/play.mjs [--port 8080] [--root ./web] [--allow 127.0.0.1:23073] [--servers relay/spectator.json]
//
// Environment: PORT, ROOT, ALLOW (comma separated host:port list), ALLOW_ANY=1,
// SERVER_LIST (a Soldat TV config whose servers are the only ones to join instead of the lobby's;
// a Soldat Reloaded server is joined only from it, ALLOW or ALLOW_ANY, as it is in no 1.7.1 lobby),
// RELOADED_WEB (the web build of reloaded/, served at /reloaded/; default reloaded/web/dist),
// LOBBY_URL, TRUST_PROXY=1, MAX_SESSIONS_PER_IP, ORIGINS (comma separated page
// origins allowed to use the relay besides its own; "*" for any).
// Discord sign-in (required to play when DISCORD_CLIENT_ID is set): DISCORD_CLIENT_ID,
// DISCORD_CLIENT_SECRET, AUTH_SECRET, PUBLIC_URL, MIN_ACCOUNT_AGE_DAYS (default 30),
// DISCORD_URL (default https://discord.com; a stand-in for tests), BLOCKED_DISCORD_IDS
// (comma separated accounts that may not use the relay).

import http from 'node:http';
import fs from 'node:fs';
import dgram from 'node:dgram';
import net from 'node:net';
import dns from 'node:dns/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, makeArg, originChecker, clientIpOf, requestUrl } from './lib/util.mjs';
import { serveStatic } from './lib/static.mjs';
import { acceptWebSocket } from './lib/ws.mjs';
import { proxyFiles } from './lib/files.mjs';
import { makeLobby } from './lib/lobby.mjs';
import { makeAuth } from './lib/auth.mjs';
import { startReloadedPlay } from './lib/reloaded/play.mjs';
import {
  MSG, PLAYERS_LIST_SIZE, PLAYERS_LIST_SESSION_ID, SessionCipher, splitDatagram, setRequestGameHwid, setPlayerInfoHwid,
} from './lib/soldat171.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = makeArg(args);

const PORT = parseInt(arg('port', process.env.PORT || '8080'), 10);
const ROOT = path.resolve(arg('root', process.env.ROOT || path.join(here, '..', 'web')));
const LOBBY_URL = process.env.LOBBY_URL || 'https://api.soldat.pl/v0/servers';
const ALLOW_ANY = process.env.ALLOW_ANY === '1' || args.includes('--allow-any');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const clientIp = clientIpOf(TRUST_PROXY);
const MAX_SESSIONS_PER_IP = parseInt(process.env.MAX_SESSIONS_PER_IP || '4', 10);
const MAX_SESSIONS = 1000;
const MAX_GAMES_PER_ACCOUNT = 2;
const IDLE_TIMEOUT = 60_000;
const MAX_DATAGRAM = 8192;
// what a player may send per second; a busy one sends about 25 messages, under 1 KB
const MAX_PACKETS_PER_SEC = 120;
const MAX_BYTES_PER_SEC = 16 * 1024;

// The 1.7.1 server firewalls an address that sends more than 18 RequestGame/PlayerInfo
// messages within 1000 ticks (~16.7 s). All relayed players share our address, so
// these messages are paced per target server.
const JOIN_MSG_IDS = new Set([14, 15]);
const JOIN_WINDOW_MS = 17_000;
const JOIN_MAX_PER_WINDOW = 14;

const RELOADED_WEB = path.resolve(process.env.RELOADED_WEB || path.join(here, '..', 'reloaded', 'web', 'dist'));

const originAllowed = originChecker(new Set((process.env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)));

const staticAllow = new Set((arg('allow', process.env.ALLOW || '') || '').split(',').map(s => s.trim()).filter(Boolean));

// ---------------------------------------------------------------- Discord sign-in

let auth = null;
if (process.env.DISCORD_CLIENT_ID) {
  const secret = process.env.AUTH_SECRET || '';
  if (!process.env.DISCORD_CLIENT_SECRET || secret.length < 32 || !process.env.PUBLIC_URL) {
    console.error('Discord sign-in needs DISCORD_CLIENT_SECRET, PUBLIC_URL and AUTH_SECRET (32+ characters).');
    process.exit(1);
  }
  auth = makeAuth({
    clientId: process.env.DISCORD_CLIENT_ID,
    clientSecret: process.env.DISCORD_CLIENT_SECRET,
    secret,
    publicUrl: process.env.PUBLIC_URL,
    minAgeDays: Number(process.env.MIN_ACCOUNT_AGE_DAYS ?? 30),
    discordUrl: (process.env.DISCORD_URL || 'https://discord.com').replace(/\/$/, ''),
    log,
  });
}

const blocked = new Set((process.env.BLOCKED_DISCORD_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
const gamesByAccount = new Map();

// With sign-in on, games and map downloads need an account that is not blocked.
function checkAccount(user, clientAddr) {
  if (!auth) return;
  if (!user) {
    const e = new Error('Sign in with Discord to play.');
    e.reason = 'auth';
    throw e;
  }
  if (blocked.has(user.id)) {
    log(`blocked account refused: ${clientAddr} discord=${user.id} (${user.name})`);
    throw new Error('This Discord account may not use this relay.');
  }
}

// ---------------------------------------------------------------- lobby list

const lobbyList = makeLobby(LOBBY_URL, log);

// the lobby's servers as the page gets them, and their addresses
async function lobby() {
  const l = await lobbyList();
  if (l.body === undefined) {
    const servers = listed ? l.servers.filter(s => listed.has(`${s.IP}:${s.Port}`)) : l.servers;
    l.body = JSON.stringify({ Servers: servers });
    l.allowed = new Set(servers.map(s => `${s.IP}:${s.Port}`));
  }
  return l;
}

async function resolveTarget(host, port) {
  if (typeof host !== 'string' || host.length > 253 || !/^[a-zA-Z0-9.\-:]+$/.test(host)) throw new Error('invalid host');
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  let ip = host;
  if (net.isIP(host) === 0) {
    const r = await dns.lookup(host, { family: 4 });
    ip = r.address;
  }
  if (net.isIP(ip) !== 4) throw new Error('only IPv4 servers are supported');
  return { ip, port };
}

// With a server list, only its servers can be joined (and the page lists only those):
// every server the relay joins sees the relay's address, so strangers' servers are out.
const SERVER_LIST = arg('servers', process.env.SERVER_LIST || '');
let listed = null; // their "ip:port"
if (SERVER_LIST) {
  listed = new Set();
  for (const s of JSON.parse(fs.readFileSync(SERVER_LIST, 'utf8')).servers || []) {
    try {
      const t = await resolveTarget(s.host, s.port);
      listed.add(`${t.ip}:${t.port}`);
    } catch (e) { log(`server list: ${s.host}:${s.port} left out: ${e.message}`); }
  }
}

function notAllowed() {
  return new Error(listed ? 'This server is not on this site\'s server list.'
    : 'This relay only connects to servers listed in the Soldat lobby.');
}

async function targetAllowed(host, ip, port) {
  if (ALLOW_ANY) return true;
  if (staticAllow.has(`${ip}:${port}`) || staticAllow.has(`${host}:${port}`)) return true;
  if (listed) return listed.has(`${ip}:${port}`);
  const l = await lobby();
  return l.allowed.has(`${ip}:${port}`);
}

// ---------------------------------------------------------------- sessions

const sessionsByIp = new Map();
let sessionCount = 0;
const joinPacing = new Map(); // "ip:port" -> { times: [], queue: [], timer }
let sessionCounter = 0;

function paceJoin(target, send, key) {
  let p = joinPacing.get(target);
  if (!p) { p = { times: [], queue: [], timer: 0 }; joinPacing.set(target, p); }
  // one pending message per session and type: a newer retry replaces the queued one
  const pending = p.queue.find(item => item.key === key);
  if (pending) { pending.send = send; pending.at = Date.now(); return; }
  const pump = () => {
    p.timer = 0;
    const now = Date.now();
    p.times = p.times.filter(t => now - t < JOIN_WINDOW_MS);
    while (p.queue.length && p.times.length < JOIN_MAX_PER_WINDOW) {
      const item = p.queue.shift();
      if (now - item.at > 20_000) continue; // stale, the client retries anyway
      p.times.push(now);
      item.send();
    }
    if (p.queue.length) p.timer = setTimeout(pump, Math.max(50, JOIN_WINDOW_MS - (now - p.times[0])));
    else if (!p.times.length) joinPacing.delete(target);
  };
  if (p.queue.length > 64) return; // drop, far too many joins in flight
  p.queue.push({ at: Date.now(), send, key });
  if (!p.timer) pump();
}

function handleRelay(req, socket, head) {
  const ip = clientIp(req);
  if (!originAllowed(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const count = sessionsByIp.get(ip) || 0;
  if (count >= MAX_SESSIONS_PER_IP || sessionCount >= MAX_SESSIONS) {
    socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    return;
  }
  const user = auth && auth.user(req);
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  sessionsByIp.set(ip, count + 1);
  sessionCount++;
  let started = false;
  let cleanup = () => {};
  ws.onclose = () => {
    sessionCount--;
    const c = (sessionsByIp.get(ip) || 1) - 1;
    if (c <= 0) sessionsByIp.delete(ip); else sessionsByIp.set(ip, c);
    cleanup();
  };
  const hello = setTimeout(() => { if (!started) ws.close(1008); }, 10_000);
  ws.onmessage = async (msg, binary) => {
    if (started || binary) return;
    let m;
    try { m = JSON.parse(msg); } catch (_) { ws.close(1003); return; }
    started = true;
    clearTimeout(hello);
    try {
      if (m.type === 'udp') cleanup = await startUdp(ws, ip, m, user);
      else if (m.type === 'files') cleanup = await startFiles(ws, ip, m, user);
      else if (m.type === 'reloaded') cleanup = await startReloaded(ws, ip, m, user);
      else throw new Error('unknown request');
      if (ws.closed) cleanup(); // gone while the session started
    } catch (e) {
      ws.sendText({ type: 'error', message: e.message, ...(e.reason && { reason: e.reason }) });
      ws.close(1008);
    }
  };
}

async function startUdp(ws, clientAddr, m, user) {
  checkAccount(user, clientAddr);
  const { ip, port } = await resolveTarget(m.host, m.port);
  if (!(await targetAllowed(m.host, ip, port))) {
    throw notAllowed();
  }
  if (user) {
    const games = gamesByAccount.get(user.id) || 0;
    if (games >= MAX_GAMES_PER_ACCOUNT) throw new Error(`This Discord account is already in ${games} games.`);
    gamesByAccount.set(user.id, games + 1);
  }
  const target = `${ip}:${port}`;
  const sessionId = ++sessionCounter;
  const sock = dgram.createSocket('udp4');
  let last = Date.now();
  let windowStart = Date.now(), windowCount = 0, windowBytes = 0;
  // Signed-in players join with their account's hardware id, whatever the page sends.
  // PlayerInfo carries it encrypted with the key from the server's PlayersList, which
  // follows each RequestGame (also when the client joins again after a map change).
  const hwid = user ? auth.hwid(user.id) : null;
  let cipher = null, awaitingList = false;
  sock.on('message', (data, rinfo) => {
    if (rinfo.address !== ip || rinfo.port !== port) return;
    last = Date.now();
    if (awaitingList && (data[0] === MSG.PlayersList || data[0] === 0xFF)) {
      for (const msg of splitDatagram(data)) {
        if (msg[0] !== MSG.PlayersList || msg.length < PLAYERS_LIST_SIZE) continue;
        cipher = new SessionCipher(msg.readUInt16LE(PLAYERS_LIST_SESSION_ID));
        awaitingList = false;
      }
    }
    if (ws.buffered > 1 << 20) return; // client too slow; drop like UDP would
    ws.sendBinary(data);
  });
  sock.on('error', (e) => { log('udp error', target, e.message); ws.close(1011); });
  await new Promise((resolve) => sock.bind(0, resolve));
  const send = (buf) => { try { sock.send(buf, port, ip); } catch (_) {} };
  ws.onmessage = (msg, binary) => {
    if (!binary) {
      try {
        const c = JSON.parse(msg);
        if (c.type === 'ping') ws.sendText({ type: 'pong', t: c.t });
      } catch (_) {}
      return;
    }
    if (msg.length === 0 || msg.length > MAX_DATAGRAM) return;
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; windowCount = 0; windowBytes = 0; }
    if (++windowCount > MAX_PACKETS_PER_SEC || (windowBytes += msg.length) > MAX_BYTES_PER_SEC) return;
    last = now;
    if (hwid) {
      // the page sends one message per datagram, never compressed ones
      if (msg[0] === 0xFF) return;
      if (msg[0] === MSG.RequestGame) {
        msg = Buffer.from(msg);
        if (!setRequestGameHwid(msg, hwid)) return;
        cipher = null;
        awaitingList = true;
      } else if (msg[0] === MSG.PlayerInfo) {
        // without the key yet it is dropped; the client sends it again
        msg = Buffer.from(msg);
        if (!cipher || !setPlayerInfoHwid(msg, hwid, cipher)) return;
      }
    }
    if (JOIN_MSG_IDS.has(msg[0])) paceJoin(target, () => send(msg), sessionId + ':' + msg[0]);
    else send(msg);
  };
  const idle = setInterval(() => { if (Date.now() - last > IDLE_TIMEOUT) ws.close(1000); }, 5000);
  ws.sendText({ type: 'ready' });
  log(`udp session ${clientAddr}${user ? ` discord=${user.id} (${user.name}) hwid=${hwid}` : ''} -> ${target}`);
  return () => {
    clearInterval(idle);
    try { sock.close(); } catch (_) {}
    if (user) {
      const games = (gamesByAccount.get(user.id) || 1) - 1;
      if (games <= 0) gamesByAccount.delete(user.id); else gamesByAccount.set(user.id, games);
    }
  };
}

// a Soldat Reloaded game on a server: one ENet peer to it (lib/reloaded/play.mjs). Its servers are
// in no 1.7.1 lobby: one the relay may join is on its server list, or allowed by name
async function startReloaded(ws, clientAddr, m, user) {
  checkAccount(user, clientAddr);
  const { ip, port } = await resolveTarget(m.host, m.port);
  const allowed = ALLOW_ANY || staticAllow.has(`${ip}:${port}`) || staticAllow.has(`${m.host}:${port}`) ||
    (listed && listed.has(`${ip}:${port}`));
  if (!allowed) throw new Error('This server is not on this site\'s server list.');
  if (user) {
    const games = gamesByAccount.get(user.id) || 0;
    if (games >= MAX_GAMES_PER_ACCOUNT) throw new Error(`This Discord account is already in ${games} games.`);
    gamesByAccount.set(user.id, games + 1);
  }
  const hwid = user ? auth.hwid(user.id) : null;
  log(`reloaded session ${clientAddr}${user ? ` discord=${user.id} (${user.name}) hwid=${hwid}` : ''} -> ${ip}:${port}`);
  const close = startReloadedPlay(ws, { ip, port, hwid, log, label: `${clientAddr} -> ${ip}:${port}` });
  return () => {
    close();
    if (user) {
      const games = (gamesByAccount.get(user.id) || 1) - 1;
      if (games <= 0) gamesByAccount.delete(user.id); else gamesByAccount.set(user.id, games);
    }
  };
}

async function startFiles(ws, clientAddr, m, user) {
  checkAccount(user, clientAddr);
  const filePort = Number(m.port);
  const { ip } = await resolveTarget(m.host, filePort - 10);
  if (!(await targetAllowed(m.host, ip, filePort - 10))) {
    throw notAllowed();
  }
  log(`file request ${clientAddr} -> ${ip}:${filePort}`);
  return proxyFiles(ws, ip, filePort, m.files);
}

// ---------------------------------------------------------------- http server

const server = http.createServer(async (req, res) => {
  const url = requestUrl(req);
  if (!url) { res.writeHead(400).end(); return; }
  if (url.pathname.startsWith('/auth/')) {
    if (auth) auth.handle(req, res, url);
    else if (url.pathname === '/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ required: false }));
    } else res.writeHead(404).end();
    return;
  }
  if (url.pathname === '/api/servers') {
    const l = await lobby();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(l.body);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  // Soldat Reloaded's game (reloaded/web/dist), played through this relay
  if (url.pathname === '/reloaded' || url.pathname.startsWith('/reloaded/')) {
    let file;
    try { file = decodeURIComponent(url.pathname.slice('/reloaded'.length)); } catch (_) { res.writeHead(400).end(); return; }
    if (file === '' || file.endsWith('/')) file += (file ? '' : '/') + 'index.html';
    serveStatic(RELOADED_WEB, req, res, { file });
    return;
  }
  serveStatic(ROOT, req, res, { hidden: new Set(['/llms-tv.txt']) });
});

server.on('upgrade', (req, socket, head) => {
  const url = requestUrl(req);
  socket.on('error', () => {});
  if (url && url.pathname === '/relay') handleRelay(req, socket, head);
  else socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});

server.listen(PORT, () => {
  log(`Soldat Web on http://localhost:${PORT}/ (serving ${ROOT})`);
  if (ALLOW_ANY) log('WARNING: relay accepts any destination (ALLOW_ANY)');
  if (auth) log(`Discord sign-in required to play (accounts at least ${process.env.MIN_ACCOUNT_AGE_DAYS ?? 30} days old)` +
    (blocked.size ? `, ${blocked.size} blocked` : ''));
  else log('WARNING: Discord sign-in is off (no DISCORD_CLIENT_ID): players choose their own hardware ids');
  if (listed) log(`joins only the ${listed.size} servers of ${SERVER_LIST}`);
  if (staticAllow.size) log('extra allowed servers:', [...staticAllow].join(', '));
});
