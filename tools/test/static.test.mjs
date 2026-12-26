// The static files (relay/lib/static.mjs), over HTTP: what a client that leaves early costs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serveStatic, assetVersion } from '../../relay/lib/static.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a client gone in the middle of a file leaves it closed', { skip: !fs.existsSync('/proc/self/fd') }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'static-test-')));
  const file = path.join(dir, 'big.png');
  fs.writeFileSync(file, Buffer.alloc(20 << 20));
  const server = http.createServer((req, res) => serveStatic(dir, req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const open = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
    try { return fs.readlinkSync('/proc/self/fd/' + fd) === file; } catch (_) { return false; }
  }).length;

  const socket = net.connect(server.address().port, '127.0.0.1', () => socket.write('GET /big.png HTTP/1.1\r\nHost: x\r\n\r\n'));
  await new Promise((r) => socket.once('data', r));
  socket.pause();
  assert.equal(open(), 1);
  socket.destroy();
  for (let i = 0; i < 100 && open(); i++) await wait(10);
  assert.equal(open(), 0);

  // gone before the answer began (as the file is looked up)
  await new Promise((resolve) => {
    const res = new http.ServerResponse({ method: 'GET' });
    res.destroy();
    serveStatic(dir, { url: '/big.png', method: 'GET', headers: {} }, res);
    setTimeout(resolve, 50);
  });
  assert.equal(open(), 0);
});

test('an address with a NUL in it is refused, not fatal', async (t) => {
  const server = http.createServer((req, res) => serveStatic(os.tmpdir(), req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/%00`);
  assert.equal(res.status, 400);
});

test('the version changes with any of the files, and only names those', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'js/sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'js/sub/a.js'), 'a');
  fs.writeFileSync(path.join(dir, 'page.css'), 'b');
  fs.writeFileSync(path.join(dir, 'big.smod'), 'c');
  const read = () => assetVersion(dir, ['js', 'page.css', 'missing.png']);
  const first = read();
  assert.deepEqual([...first.files].sort(), ['/js/sub/a.js', '/page.css']);
  assert.match(first.version, /^[0-9a-f]{10}$/);
  assert.equal(read().version, first.version);
  fs.writeFileSync(path.join(dir, 'big.smod'), 'changed');
  assert.equal(read().version, first.version);
  fs.writeFileSync(path.join(dir, 'js/sub/a.js'), 'changed');
  assert.notEqual(read().version, first.version);
});
