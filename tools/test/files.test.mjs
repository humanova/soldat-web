// Map downloads through the relay (relay/lib/files.mjs) from a stand-in file server.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { proxyFiles } from '../../relay/lib/files.mjs';

test('a file server that sends too much ends the download with an error', { timeout: 10_000 }, async (t) => {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    const chunk = Buffer.alloc(1 << 20);
    const more = () => { while (!s.destroyed && s.write(chunk)); };
    s.on('drain', more);
    more();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const texts = [];
  await new Promise((closed) => {
    proxyFiles({ buffered: 0, sendBinary() {}, sendText: (m) => texts.push(m), close: closed },
      '127.0.0.1', server.address().port, ['maps/ctf_Ash.pms']);
  });
  assert.deepEqual(texts, [{ type: 'error', message: 'file server: too large' }]);
});
