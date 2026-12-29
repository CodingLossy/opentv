import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { test } from 'node:test';
import { AppUpdater } from 'electron-updater/out/AppUpdater.js';
import { BRAND } from '../../shared/brand.ts';
import { tableEntries } from '../src/leveldb-table.ts';
import { restrictDownloads } from '../src/updateDownloads.ts';

test('macOS 12 never downloads an update that needs macOS 13', async t => {
  const version = '1.2.3';
  const files = ['x64', 'arm64'].map(arch => ({
    url: `${version}/${BRAND.internal.updateFeedCompatArtifactPrefix}-${version}-mac-${arch}.zip`,
    sha512: createHash('sha512').update(arch).digest('base64'),
  }));
  for (const [darwin, supported] of [['21.6.0', false], ['22.0.0', true], ['27.0.0', true]]) {
    t.mock.method(os, 'release', () => darwin);
    // MacUpdater inherits this check. AppUpdater avoids loading Squirrel.
    const updater = new AppUpdater(null, { isPackaged: true, version: '1.2.2' });
    updater.logger = null;
    restrictDownloads(updater, 'darwin', 'arm64', value => value);
    t.mock.method(updater, 'getUpdateInfoAndProvider', async () => ({ info: { version, minimumSystemVersion: '22.0.0', files } }));
    const download = t.mock.method(updater, 'downloadUpdate', async () => []);
    const result = await updater.checkForUpdates();
    assert.equal(result.isUpdateAvailable, supported, darwin);
    assert.equal(download.mock.callCount(), supported ? 1 : 0, darwin);
  }
});

test('finds draft origins after Electron 45 compacts an Electron 43 profile', () => {
  // 000003.ldb from a synthetic profile written on two ports by Electron 43.9.2
  // and then opened by 45.8.2. The second port appears only as a "222" suffix.
  const table = Buffer.from('lQKAACMLTUVUQTpodHRwOi8vMTI3LjAuMC4xOjQ1MTExAQQABQFICISt6o6gxvAXEBsYCwsyMjIBBwUYFAAI/qPZjwkZIAQlCUFDQ0VT' +
    'U15MAAADDTMAhA1MCB4LCQFKAAYNFxFKLAAPAVZFUlNJT04BAQkbEDEANwRfVqEAZAABb2Qub3BlbnR2LnYxLmhvbWVEcmFmdAECCTsoAW9sZBQjBDIyMgBeKgAABQ0q' +
    'KG5ldwAAAAABAAAAAXETxEoAAAAAAQAAAADA8qGwAAkDYAH/////////ALoBAAAAAAEAAAAAgrmbM78BCMwBFwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABX+4CLJHVH2w==', 'base64');
  const entries = new Map([...tableEntries(table)].map(([key, value]) => [key.toString('latin1'), value]));
  const draft = port => entries.get(`_http://127.0.0.1:${port}\0\x01od.opentv.v1.homeDraft`)?.toString('latin1');
  assert.equal(draft(45111), '\x01old');
  assert.equal(draft(45222), '\x01new');
  assert.equal(entries.get('META:http://127.0.0.1:45222')?.toString('hex'), '08fea3d98fa0c6f017101b');
  assert.throws(() => [...tableEntries(table.subarray(0, 100))]);
});
