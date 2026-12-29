import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from './server.ts';

const [projectsDir, url] = process.argv.slice(2);
const studio = await createServer({ projectsDir, configPath: path.join(projectsDir, '..', 'config.json'), enableWatcher: false });
try {
  await studio.providers.getAccountStatus(true);
  const run = await studio.app.request(url + '/run?wait=1', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.ok(!run.ok);
  const preview = await studio.app.request(url + '/media-retry');
  assert.equal((await preview.json()).retry.state, 'charged');
} finally { await studio.close(); }
