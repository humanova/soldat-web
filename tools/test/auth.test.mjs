// The play relay's Discord sign-in (relay/lib/auth.mjs), without Discord.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeAuth } from '../../relay/lib/auth.mjs';

test('a login answer whose state does not match is turned away', async (t) => {
  const auth = makeAuth({ clientId: 'c', clientSecret: 's', secret: 'x'.repeat(32), publicUrl: 'http://x',
    minAgeDays: 30, discordUrl: 'http://127.0.0.1:1', log: () => {} });
  const server = http.createServer((req, res) => auth.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const ask = async (state) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/callback?code=1&state=${state}`,
      { redirect: 'manual', headers: { Cookie: 'soldat_login=abcd.', Connection: 'close' }, signal: AbortSignal.timeout(2000) });
    return [res.status, res.headers.get('location')];
  };
  assert.deepEqual(await ask('abce'), [302, '/?login=failed']);
  assert.deepEqual(await ask(''), [302, '/?login=failed']);
  // as many characters, not as many bytes
  assert.deepEqual(await ask('abc%C3%A9'), [302, '/?login=failed']);
});
