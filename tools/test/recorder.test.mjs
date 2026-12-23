// the recordings kept on disk (relay/lib/recorder.mjs): with archive, none is deleted by the
// relay, however old, and one tools/archive-hf.py removed is no longer served
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeRecordings } from '../../relay/lib/recorder.mjs';
import { MSG, setHash } from '../../relay/lib/soldat171.mjs';

test('with archive, old recordings stay until their files are gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-archive-'));
  try {
    const id = 'gather-eu-ctf-1-20200101-120000';
    const start = Date.UTC(2020, 0, 1, 12);
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, server: 'gather-eu-ctf-1', start, end: start + 600e3, bytes: 10 }));
    fs.writeFileSync(path.join(dir, id + '.sdm.gz'), 'x');
    const store = makeRecordings({ dir, keepDays: 1, maxBytes: 0, archive: true, log: () => {} });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(path.join(dir, id + '.sdm.gz')));
    assert.ok(store.file(id));
    fs.rmSync(path.join(dir, id + '.sdm.gz'));
    assert.equal(store.file(id), null);
    assert.equal(store.list().length, 1);

    // a match kept, with its highlights; the one gone is forgotten as it is
    const at = start + 3600e3;
    const rec = store.start({ server: 't', serverName: 'Test', map: 'ctf_Ash' }, at, [setHash(Buffer.from([MSG.Ping, 0, 0, 1, 0]))]);
    rec.roster([{ slot: 1, name: 'a', team: 1 }, { slot: 2, name: 'b', team: 2 }]);
    await rec.finish(at + 90e3);
    const [kept, ...others] = store.list();
    assert.equal(kept.id, rec.id);
    assert.equal(others.length, 0);
    assert.equal(kept.highlights.cap, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
