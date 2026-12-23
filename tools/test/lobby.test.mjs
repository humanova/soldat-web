// The Soldat lobby's list (relay/lib/lobby.mjs) from a stand-in that fails halfway.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { makeLobby } from '../../relay/lib/lobby.mjs';

test('a lobby answer that breaks off is a failed one, and the next is asked for', { timeout: 5000 }, async (t) => {
  let whole = false;
  const server = http.createServer((req, res) => {
    const body = JSON.stringify({ Servers: [{ IP: '10.0.0.1', Port: 1 }] });
    res.writeHead(200, { 'Content-Length': body.length });
    if (whole) { res.end(body); return; }
    res.write(body.slice(0, 5));
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  t.mock.method(https, 'get', (url, opts, cb) => http.get(url, { ...opts, agent: false }, cb));
  const lines = [];
  const lobby = makeLobby(`http://127.0.0.1:${server.address().port}/`, (...a) => lines.push(a.join(' ')));
  assert.deepEqual((await lobby()).servers, []);
  assert.match(lines[0], /^lobby fetch failed:/);
  whole = true;
  assert.equal((await lobby()).servers.length, 1);
});
