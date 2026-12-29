import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';
import timers from 'node:timers/promises';
import type { CanvasNode } from '../../shared/types.ts';
import { eventBus } from '../../server/events.ts';
import { createServer } from './server.ts';

const [projectsDir, projectId, canvasId, nodeId, orderId, takeId, phase, read] = process.argv.slice(2);
const delay = timers.setTimeout;
mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) => delay(ms === 2500 ? 0 : ms, value, options));
syncBuiltinESMExports();
const studio = await createServer({ projectsDir, configPath: path.join(projectsDir, '..', 'config.json'), enableWatcher: false });
const canvas = '/api/projects/' + projectId + '/canvases/' + canvasId;
const node = canvas + '/nodes/' + nodeId;
const post = (url: string, body: object) => studio.app.request(url, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
function kill() {
  writeFileSync(path.join(projectsDir, 'killed'), phase);
  process.kill(process.pid, 'SIGKILL');
}
try {
  await studio.providers.getAccountStatus(true);
  if (read === 'get') assert.equal((await studio.app.request(canvas)).status, 200);
  if (phase === 'before-save') mock.method(studio.store, 'saveAssetBuffer', kill);
  eventBus.subscribe(event => {
    if (event.type === 'assets:updated' && phase === 'asset') kill();
    if (event.type === 'node:updated' && phase === 'canvas' && (event.payload?.node as CanvasNode | undefined)?.data.takeHistory?.at(-1)?.id === takeId) kill();
  });
  if (orderId) {
    const response = await post('/api/projects/' + projectId + '/video-orders/' + orderId + '/recover', {});
    assert.equal(response.status, 200, await response.text());
  } else {
    const preview = await studio.app.request(node + '/media-retry');
    assert.equal(preview.status, 200);
    const { retry } = await preview.json();
    if (retry?.state === 'lookup') {
      const response = await post(node + '/run-media?wait=1', { mediaChoice: { action: 'recover', version: retry.version } });
      assert.equal(response.status, 200, await response.text());
    } else assert.equal(phase, 'resume');
  }
  assert.equal(phase, 'resume');
  const proceed = once(process, 'message');
  process.send!('recovered');
  await proceed;
  const run = await post(canvas + '/run?wait=1', { all: true });
  process.send!(run.status);
} finally { await studio.close(); }
