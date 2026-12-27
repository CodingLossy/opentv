import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { OpenTvTracker } from '../../server/tracking.ts';
import { sharedVelaHome } from '../../server/providers/vela-paths.ts';
import { API_ENDPOINTS } from '../../shared/api-environment.ts';

it('source telemetry follows the active platform endpoints', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'tracking-source-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { AMR_HOME: home, HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, LOCALAPPDATA: home };
  const active = async (profile: object, vars = {}, environment = 'prod') => {
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
    const tracker = new OpenTvTracker({ env: { ...env, ...vars }, configDir: home, execArgv: [], argv: [],
      environment, endpoint: 'http://127.0.0.1:9', initialTelemetryEnabled: true });
    const enabled = tracker.isActive();
    assert.equal(Boolean(tracker.getBrowserRuntimeConfig().tracert), enabled);
    await tracker.shutdown();
    return enabled;
  };
  const regular = { apiUrl: API_ENDPOINTS.prod.api + '/', linkUrl: API_ENDPOINTS.prod.link };
  assert.equal(await active(regular), true);
  assert.equal(await active(regular, { OPENTV_AMR_PROFILE: 'test' }), false);
  assert.equal(await active(regular, { OPENTV_AMR_PROFILE: 'feature-test' }), false);
  assert.equal(await active(regular, { OPENTV_AMR_PROFILE: 'test', OPENTV_API_ENV: 'prod' }), true);
  assert.equal(await active({ apiUrl: 'http://127.0.0.1:9010' }), false);
  assert.equal(await active({ linkBaseUrl: 'https://proxy.invalid' }), false);
  assert.equal(await active({ linkUrl: 'https://proxy.invalid' }, {}, 'test'), true);
  const shared = sharedVelaHome(env);
  await mkdir(shared, { recursive: true });
  const login = { controlKey: 'fixture' };
  await writeFile(path.join(shared, 'config.json'), JSON.stringify({ profiles: { prod: { ...login, linkUrl: 'https://proxy.invalid' } } }));
  assert.equal(await active(regular), false);
  assert.equal(await active({ ...regular, ...login }), true);
  assert.equal(existsSync(path.join(home, 'tracking-identity.json')), false);
});

it('an injected environment without home paths never consults the host platform profile', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'tracking-host-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(home, '.amr'));
  const profile = { apiUrl: 'https://proxy.invalid', controlKey: 'fixture' };
  await writeFile(path.join(home, '.amr', 'config.json'), JSON.stringify({ profiles: { prod: profile } }));
  const fallback = t.mock.method(os, 'homedir', () => home);
  const otherHome = process.platform === 'win32' ? { HOME: home } : { USERPROFILE: home };
  for (const env of [{}, { AMR_HOME: home }, otherHome]) {
    const tracker = new OpenTvTracker({ env, configDir: home, argv: [], execArgv: [],
      endpoint: 'http://127.0.0.1:9', environment: 'prod', initialTelemetryEnabled: true });
    t.after(() => tracker.shutdown());
    assert.equal(fallback.mock.callCount(), 0);
    assert.equal(tracker.isActive(), true);
  }
});

it('desktop deferral records the existing skip choice without outbound navigation', async t => {
  const { createUpdateTracking } = await import('../../desktop/src/updateTracking.ts');
  const profile = await mkdtemp(path.join(os.tmpdir(), 'tracking-defer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const tracker = new OpenTvTracker({ spmA: null });
  const clicks: unknown[] = [];
  tracker.capture = (name, props) => clicks.push([name, props?.prompt_kind, props?.option_value, props?.nav_target]);
  const tracking = createUpdateTracking(profile, profile, '1.2.2', tracker);
  for (const prompt of ['banner', 'restart'] as const) {
    tracking.report({ type: 'prompt_choice', target: '1.2.3', prompt, choice: 'skip_version' });
  }
  assert.deepEqual(clicks, [
    ['element_clicked', 'banner', 'skip_version', 'none'],
    ['element_clicked', 'restart', 'skip_version', 'none'],
  ]);
});
