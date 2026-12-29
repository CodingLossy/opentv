import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { replacement } from './fixtures/media-replacement.ts';

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  for (const read of ['direct', 'get']) for (const [slot, phase] of [
    [1, 'asset'], [3, 'asset'], [4, 'asset'], [4, 'before-save'], [4, 'canvas'],
  ] as const) {
    test([kind, 'history lookup SIGKILL', slot, phase, read, complete ? 'complete' : 'interrupted'].join(' '), async t => {
      const f = await replacement(t, kind, slot, complete);
      const child = (phase: string, read = 'direct') => fork(new URL('./fixtures/history-lookup-process.ts', import.meta.url),
        [f.root, ...f.args, f.orderId, f.takeId, phase, read], { execArgv: ['--experimental-strip-types'], signal: t.signal });
      const keys = f.keys();
      const [code, signal] = await once(child(phase), 'exit');
      assert.equal(readFileSync(path.join(f.root, 'killed'), 'utf8'), phase);
      if (process.platform === 'win32') assert.notEqual(code, 0);
      else assert.equal(signal, 'SIGKILL');
      const onDisk = await f.selection();
      const restarted = child('resume', read);
      const exit = once(restarted, 'exit');
      const [message] = await Promise.race([once(restarted, 'message'), exit]);
      assert.equal(message, 'recovered');
      // Read storage directly. An HTTP canvas read here would repair a stuck status.
      const recovered = await f.selection();
      const lookupKeys = f.keys();
      const status = once(restarted, 'message');
      restarted.send('run');
      const [http] = await Promise.race([status, exit]);
      assert.deepEqual(await exit, [0, null]);
      assert.deepEqual(lookupKeys, keys);
      assert.equal(recovered.takeHistory?.filter(take => take.id === f.takeId).length, 1);
      assert.deepEqual(recovered.outputAssets, f.before.outputAssets);
      assert.equal(recovered.activeTakeIndex, f.before.activeTakeIndex);
      if (complete || slot < 4) {
        assert.deepEqual(f.keys(), keys);
        assert.deepEqual((await f.selection()).outputAssets, f.before.outputAssets);
        assert.equal(http, complete ? 200 : 409);
      } else {
        assert.equal(http, 200);
        const fresh = f.keys().slice(keys.length);
        const batchId = fresh[0]?.split('-b0-')[0];
        assert.ok(batchId && !keys.some(key => key?.startsWith(batchId)));
        assert.deepEqual(fresh, [0, 1, 2, 3].map(i => batchId + '-b' + i + '-r0'));
        assert.equal((await f.selection()).outputAssets?.length, 4);
      }
      assert.equal(recovered.status, f.before.status);
      assert.equal(recovered.errorMessage, f.before.errorMessage);
      assert.equal(recovered.lastJobId, f.before.lastJobId);
      assert.deepEqual(recovered.takeHistory?.slice(0, -1), f.before.takeHistory);
      for (const snapshot of [onDisk, recovered]) {
        assert.deepEqual({ ...snapshot, takeHistory: f.before.takeHistory }, f.before);
      }
    });
  }
}
