// The 1.7.1 hub (relay/lib/hub.mjs) against a stand-in for a server: just what lets it in.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { Hub } from '../../relay/lib/hub.mjs';
import { MSG, TEAM_SPECTATOR, PLAYERS_LIST_SIZE, setHash, writeFixed } from '../../relay/lib/soldat171.mjs';

const message = (id, size, edit = () => {}) => {
  const b = Buffer.alloc(size);
  b[0] = id;
  edit(b);
  return setHash(b);
};

// lets a spectator called TV in; then `after(send)`
async function fakeServer(t, after) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (m, from) => {
    const send = (b) => sock.send(b, from.port, from.address);
    if (m[0] === MSG.RequestGame) send(message(MSG.PlayersList, PLAYERS_LIST_SIZE));
    else if (m[0] === MSG.PlayerInfo) {
      send(message(MSG.NewPlayer, 61, (b) => { b[3] = 1; writeFixed(b, 7, 24, 'TV'); b[51] = TEAM_SPECTATOR; }));
      after(send);
    }
  });
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  t.after(() => sock.close());
  return sock.address().port;
}

test('a message the hub chokes on costs the connection, not the relay', { timeout: 5000 }, async (t) => {
  for (const delaySeconds of [0, 0.05]) {
    // a map change cut short, twice: also what is still held back by a delay has one
    const port = await fakeServer(t, (send) => { for (let i = 0; i < 2; i++) send(message(MSG.MapChange, 4)); });
    let failed;
    const why = new Promise((r) => { failed = r; });
    const hub = new Hub({ id: 't', name: 'Test', host: '127.0.0.1', port, delaySeconds }, {
      playerName: 'TV', log: (id, text) => { if (/; retrying in/.test(text)) failed(text); },
    });
    t.after(() => hub.clearTimers());
    hub.connect();
    assert.match(await why, /^internal error: /);
    assert.equal(hub.state, 'waiting');
  }
});
