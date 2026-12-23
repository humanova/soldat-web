// Match recordings: the hub of a server with `record` writes what it streams to viewers into
// a demo, one per map, while it watches. Finished demos are kept gzipped in a folder
// (`recordings.dir`), listed by /api/demos and downloaded from /demos/<id>.sdm; the page
// replays them (web/js/spectate/replay.js).
//
// A Soldat Reloaded server's are Reloaded's own demos (relay/lib/reloaded/record.mjs,
// <id>.srdm.gz), their .json marked `game: "reloaded"`, listed and kept with the rest.
//
// A demo has Soldat's demo layout (Demo.pas): a 180-byte header ('SOLDEM', version 0, the
// map, the start as a Unix time, the number of ticks), then records: a Word size and as many
// bytes; size 1 is the next tick (60 a second). The records are the server's messages as the
// hub got them (1.7.1 messages, in clear but for the PlayersList's three encrypted fields),
// and at tick 0 what a viewer gets on joining: a PlayersList, the hub spectator's own
// NewPlayer (always the first NewPlayer), then settings, items, scores and the clock.
// ClientSpriteSnapshot_Dead records (43) name the player the director follows from then on.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { MSG, setHash } from './soldat171.mjs';
// the page's own: the highlights a demo is listed with are the ones its replay shows
import { parseDemo, matchEnd } from '../../web/js/spectate/replay.js';
import { findHighlights, countHighlights, rateMatch } from '../../web/js/spectate/highlights.js';

const HEADER_SIZE = 180;
const TICKS_PER_SECOND = 60;
const MAX_MS = 3 * 3600_000;            // a longer stretch on one map goes on in the next demo
// only for the hub's own connection (pings stay: the client counts them as signs of life)
const SKIPPED = new Set([MSG.StatusRequest, 127]);
const HEARTBEATS = new Map([[MSG.HeartBeat, 32], [MSG.HeartBeat16, 16], [MSG.HeartBeat8, 8]]);
export const DEMO_ID = /^[a-z0-9_-]{1,32}-\d{8}-\d{6}(-\d)?$/i;

const stamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// the demo's file, by its game: a 1.7.1 .sdm or a Soldat Reloaded .srdm, gzipped
export const demoExt = (meta) => (meta.game === 'reloaded' ? '.srdm' : '.sdm');
const demoFile = (meta) => meta.id + demoExt(meta) + '.gz';

export function makeRecordings({ dir, keepDays = 14, maxBytes = 5 * 1024 ** 3, archive = false, minSeconds = 60, minPlayers = 2, log }) {
  fs.mkdirSync(dir, { recursive: true });
  const demos = new Map();     // id -> meta, the finished ones
  const pending = new Set();   // demos being finished
  const taken = new Set();     // ids in use

  // what is on disk; unfinished parts of an earlier run go
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    // (.plays: the clips a relay of early November 2026 kept, which the page finds now)
    if (f.endsWith('.part') || f.endsWith('.tmp') || f.endsWith('.plays')) { fs.rmSync(p, { force: true }); continue; }
    if (!f.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (DEMO_ID.test(meta.id) && fs.existsSync(path.join(dir, demoFile(meta)))) {
        demos.set(meta.id, meta);
        taken.add(meta.id);
      } else {
        fs.rmSync(p, { force: true });
      }
    } catch (_) {}
  }

  // the oldest go first: past keepDays, or while all of them take more than maxBytes. With
  // archive, none is deleted here: tools/archive-hf.py removes them once they are on Hugging
  // Face, and the ones it removed are forgotten
  async function removeOld() {
    if (archive) {
      const kept = [...demos.values()];
      const there = new Set(await fsp.readdir(dir));
      for (const m of kept) {
        if (there.has(demoFile(m)) || !demos.delete(m.id)) continue;
        taken.delete(m.id);
        log(`recording ${m.id} archived`);
      }
      return;
    }
    const list = [...demos.values()].sort((a, b) => a.start - b.start);
    let total = list.reduce((n, m) => n + m.bytes, 0);
    const old = Date.now() - keepDays * 86400_000;
    for (const m of list) {
      if (m.start >= old && total <= maxBytes) break;
      demos.delete(m.id);
      taken.delete(m.id);
      total -= m.bytes;
      await fsp.rm(path.join(dir, demoFile(m)), { force: true });
      await fsp.rm(path.join(dir, m.id + '.json'), { force: true });
      log(`recording ${m.id} removed`);
    }
  }
  const prune = () => removeOld().catch((e) => log(`recordings not looked through: ${e.message}`));
  prune();
  setInterval(prune, 3600_000).unref();

  function newId(server, at) {
    let id = `${server}-${stamp(at)}`;
    for (let n = 2; taken.has(id); n++) id = `${server}-${stamp(at)}-${n}`;
    taken.add(id);
    return id;
  }

  // published: once the server's broadcast delay has passed since the demo's end
  const published = (m) => Date.now() >= m.end + (m.delay || 0) * 1000;

  return {
    // info: { server, serverName, group, map, mode, delay, newMap }; opening: the messages of tick 0;
    // Kind: the recording's (a Soldat Reloaded server's: relay/lib/reloaded/record.mjs)
    start(info, at, opening, Kind = Recording) {
      return new Kind({ dir, log, minSeconds, minPlayers, newId, pending, taken,
        done: (meta) => { demos.set(meta.id, meta); return prune(); } }, info, at, opening);
    },
    list(filter = {}) {
      return [...demos.values()]
        .filter((m) => published(m) && (!filter.id || m.id === filter.id) && (!filter.server || m.server === filter.server) &&
          (filter.group === undefined || (m.group || null) === filter.group))
        .sort((a, b) => b.start - a.start);
    },
    // the gzipped file of a published demo
    file(id) {
      const m = demos.get(id);
      const p = m && path.join(dir, demoFile(m));
      return m && published(m) && fs.existsSync(p) ? { path: p, meta: m } : null;
    },
    // a published demo's summary with `patch` over it, on disk too (a Soldat Reloaded demo's
    // plays, found after it was kept: relay/lib/reloaded/plays.mjs)
    async update(id, patch) {
      const m = demos.get(id);
      if (!m) return;
      Object.assign(m, patch);
      const p = path.join(dir, id + '.json');
      await fsp.writeFile(p + '.tmp', JSON.stringify(m));
      await fsp.rename(p + '.tmp', p);
    },
    // resolves when the demos being finished are on disk
    settle() {
      return Promise.allSettled([...pending]);
    },
  };
}

// The score a demo is listed with, from the server's heartbeats. Scores that only went down
// keep the ones before until the next cap: the server zeroes them (team by team) before the
// countdown to the next map is over, and gathers zero them mid-map after an !ffr, with the
// clock still running.
export class Score {
  constructor() {
    this.value = [0, 0, 0, 0];
    this.last = null;          // of the last heartbeat
  }

  see(m) {
    const n = HEARTBEATS.get(m[0]);
    if (!n || m.length < 15 + 7 * n) return;
    const scores = [0, 1, 2, 3].map((i) => m.readUInt16LE(7 + 7 * n + 2 * i));
    const last = this.last;
    this.last = scores;
    if (!last || scores.some((v, i) => v > last[i])) this.value = scores;
  }

  // after the opening of a demo that starts a map: it may still have the scores the last
  // map ended with
  newMap() {
    this.value = [0, 0, 0, 0];
  }
}

// the score of a demo file (uncompressed); newMap: it starts a map
export function demoScore(demo, newMap) {
  const score = new Score();
  let opening = true;
  for (let o = HEADER_SIZE; o + 2 <= demo.length;) {
    const size = demo.readUInt16LE(o);
    o += 2;
    if (size === 1) {
      if (opening && newMap) score.newMap();
      opening = false;
      continue;
    }
    score.see(demo.subarray(o, o + size));
    o += size;
  }
  return score.value;
}

// how many highlights of each kind a demo file (uncompressed) has, as its replay has them, and
// how good the match is to watch (rateMatch; seconds: its length, scores: its final scores);
// nulls if it can't tell
export function demoPlays(demo, seconds, scores) {
  try {
    const d = parseDemo(demo);
    const clips = findHighlights(d, matchEnd(d));
    return { highlights: countHighlights(clips), rating: rateMatch(clips, seconds, scores) };
  } catch (_) {
    return { highlights: null, rating: null };
  }
}

// demoPlays of a demo's file, on a thread of its own (demo-plays-worker.mjs)
function playsOf(file, seconds, scores) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./demo-plays-worker.mjs', import.meta.url), { workerData: { file, seconds, scores } });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => reject(new Error('the plays worker stopped (' + code + ')')));
  });
}

class Recording {
  constructor(store, info, at, opening) {
    this.store = store;
    this.info = info;
    this.start = at;
    this.id = store.newId(info.server, at);
    this.part = path.join(store.dir, this.id + '.sdm.part');
    this.out = fs.createWriteStream(this.part);
    this.out.on('error', (e) => { store.log(`recording ${this.id}: ${e.message}`); this.failed = true; });
    this.out.write(Buffer.alloc(HEADER_SIZE));
    this.tick = 0;
    this.bytes = HEADER_SIZE;
    this.players = new Map();  // slot and name -> { name, team }, everyone who played
    this.mostPlaying = 0;
    this.score = new Score();
    this.finished = null;
    for (const m of opening) this.add(m, at);
    if (info.newMap) this.score.newMap();
  }

  // moves the clock to `at`: one size-1 record per tick
  advance(at) {
    const tick = Math.round(((at - this.start) * TICKS_PER_SECOND) / 1000);
    if (tick <= this.tick) return;
    const b = Buffer.alloc((tick - this.tick) * 2);
    for (let o = 0; o < b.length; o += 2) b[o] = 1;
    this.write(b);
    this.tick = tick;
  }

  write(b) {
    if (this.finished || this.failed) return;
    this.out.write(b);
    this.bytes += b.length;
  }

  record(m) {
    const b = Buffer.alloc(2 + m.length);
    b.writeUInt16LE(m.length, 0);
    m.copy(b, 2);
    this.write(b);
  }

  // a message of the server, received at `at`
  add(m, at) {
    if (m.length < 3 || SKIPPED.has(m[0])) return;
    this.advance(at);
    this.record(m);
    this.score.see(m);
  }

  // who plays now: [{ slot, name, team }] (no spectators)
  roster(playing) {
    this.mostPlaying = Math.max(this.mostPlaying, playing.length);
    for (const p of playing) this.players.set(`${p.slot} ${p.name}`, { name: p.name, team: p.team });
  }

  // the director follows `slot` from `at` on
  camera(slot, at) {
    this.advance(at);
    this.record(setHash(Buffer.from([MSG.ClientSpriteSnapshotDead, 0, 0, slot & 0xFF])));
  }

  full(at) {
    return at - this.start >= MAX_MS;
  }

  // ends the demo at `at`; kept when long enough and played by enough people
  finish(at) {
    if (this.finished) return this.finished;
    this.advance(at);
    const store = this.store;
    this.finished = (async () => {
      await new Promise((resolve) => this.out.end(resolve));
      const seconds = this.tick / TICKS_PER_SECOND;
      const name = `recording ${this.id} (${this.info.map}, ${Math.round(seconds / 60)} min)`;
      if (this.failed || seconds < store.minSeconds || this.mostPlaying < store.minPlayers) {
        await fsp.rm(this.part, { force: true });
        store.taken.delete(this.id);
        if (!this.failed) store.log(`${name} not kept: ${seconds < store.minSeconds ? 'too short' : 'too few players'}`);
        return;
      }
      const header = Buffer.alloc(HEADER_SIZE);
      header.write('SOLDEM', 0, 'latin1');
      header.writeUInt16LE(0, 6);
      header.write(this.info.map.slice(0, 160), 8, 'latin1');
      header.writeInt32LE(Math.floor(this.start / 1000), 172);
      header.writeInt32LE(this.tick, 176);
      const fh = await fsp.open(this.part, 'r+');
      try { await fh.write(header, 0, HEADER_SIZE, 0); } finally { await fh.close(); }
      const { highlights, rating } = await playsOf(this.part, seconds, this.score.value).catch((e) => {
        store.log(`recording ${this.id}: no plays found: ${e.message}`);
        return { highlights: null, rating: null };
      });
      const gz = path.join(store.dir, this.id + '.sdm.gz');
      await pipeline(fs.createReadStream(this.part), zlib.createGzip({ level: 9 }), fs.createWriteStream(gz + '.tmp'));
      await fsp.rename(gz + '.tmp', gz);
      await fsp.rm(this.part, { force: true });
      const meta = {
        id: this.id, server: this.info.server, serverName: this.info.serverName, group: this.info.group || null,
        map: this.info.map, mode: this.info.mode ?? null, start: this.start,
        end: this.start + Math.round((this.tick * 1000) / TICKS_PER_SECOND), seconds: Math.round(seconds),
        players: [...this.players.values()],
        scores: this.score.value, highlights, rating, delay: this.info.delay || 0, bytes: (await fsp.stat(gz)).size, rawBytes: this.bytes,
        ...(this.info.director ? { director: this.info.director } : {}),
      };
      await fsp.writeFile(path.join(store.dir, this.id + '.json.tmp'), JSON.stringify(meta));
      await fsp.rename(path.join(store.dir, this.id + '.json.tmp'), path.join(store.dir, this.id + '.json'));
      store.log(`${name} saved: ${(meta.bytes / 1048576).toFixed(1)} MB`);
      await store.done(meta);
    })().catch((e) => {
      store.log(`recording ${this.id} failed: ${e.message}`);
      store.taken.delete(this.id);
      return fsp.rm(this.part, { force: true });
    }).finally(() => store.pending.delete(this.finished));
    store.pending.add(this.finished);
    return this.finished;
  }
}
