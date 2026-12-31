import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeFixture } from './fixtures/account-store.ts';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HostInvokeResult, ModelCatalog, SessionAccount, BillingSummary } from '@opendesignai/contracts';
import { parseOpenDesignWorkspacesPayload } from '../server/providers/opendesign.ts';
import { safeAuthorizationUrl } from '../shared/account-login.ts';
import { hostedApiPrefix, standaloneApiPrefix } from '../shared/api-prefix.ts';
import { CURATED_MODELS, DEFAULT_MODEL_BY_MODALITY } from '../shared/model-presets.ts';
import type { AccountStatus, ModelDescriptor } from '../shared/types.ts';
import { accountSnapshot, createStandaloneCapabilities, type Capabilities } from '../web/src/platform/capabilities.ts';
import { loginInProgress } from '../web/src/store/login-poll.ts';
import { agentSelection, defaultModelChoices, modelDefaults, modelKey, nodeModelId, rememberProvider, selectTextModels, textModelOptions } from '../web/src/platform/models.ts';

const signedOut: AccountStatus = {
  mode: 'byok', signedIn: false, connectorInstalled: true, checkedAt: '2026-01-01',
};
const signedIn: AccountStatus = {
  ...signedOut, mode: 'hybrid', signedIn: true, userId: 'fixture', plan: 'Pro',
};
const byok: ModelDescriptor = {
  ...CURATED_MODELS[0], modality: 'text', providerId: 'custom', providerKind: 'openai-compatible', id: 'shared:model',
};
const cloud: ModelDescriptor = {
  ...byok, providerId: 'opendesign-account', providerKind: 'opendesign-account', id: 'opendesign:shared:model',
};

function data<T>(result: HostInvokeResult<T>) {
  assert.ok(result.ok);
  return result.data;
}

test('browser sign-in accepts only trusted HTTPS authorization links without credentials', () => {
  const valid = 'https://open-design.ai/cloud/cli/activate?code=sample';
  assert.equal(safeAuthorizationUrl(valid), valid);
  for (const value of [
    'javascript:alert(1)', 'file:///etc/hosts', 'https://open-design.ai.example.org/',
    'http://open-design.ai/', 'https://open-design.ai:8443/', 'https://user:pass@open-design.ai/',
    valid + '#fragment', valid + '&access_token=sample', valid + '&api%5Fkey=sample', null, {},
  ]) assert.equal(safeAuthorizationUrl(value), undefined);
});

test('standalone maps the v1 actions without a second account probe or a fabricated balance', async () => {
  const requests: unknown[] = [];
  const adapter = createStandaloneCapabilities({
    async getAccountStatus(refresh) { requests.push(refresh); return refresh ? signedIn : signedOut; },
    async startAccountLogin() { return signedIn; },
    async logoutAccount() { return signedOut; },
    async listModels(query) { requests.push(query); return [byok, cloud]; },
  }, () => requests.push('pricing'), () => ({ text: cloud.id }));

  assert.equal(data(await adapter.session.getAccount()).state, 'signed-out');
  assert.equal(data(await adapter.auth!.login!()).account?.user?.id, 'fixture');
  const snapshot = data(await accountSnapshot(adapter, true));
  assert.equal(snapshot.accountStatus, signedIn);
  assert.deepEqual(snapshot.billing, { available: true, plan: 'pro', balance: null });
  assert.equal(data(await adapter.auth!.logout!()).account?.state, 'signed-out');
  assert.deepEqual(data(await adapter.billing.openUpgrade({ mode: 'upgrade', hookId: 'test' })), { opened: true });
  const catalog = data(await adapter.models!.listModels({ kind: 'text', refresh: true }));
  assert.deepEqual(requests, [undefined, true, 'pricing', { modality: 'text', refresh: true }]);
  assert.equal(catalog.status, 'ready');
  assert.equal(catalog.defaults.text, 'opendesign-account:opendesign:shared:model');
  assert.equal(catalog.models[1].modelId, cloud.id);
  assert.equal(catalog.models[1].descriptor, cloud);
  assert.equal(data(await adapter.models!.listModels({ kind: 'embedding' })).status, 'empty');
});

test('OPEND-7328: default choices check output modes, keep vision readers and put keyless presets last', () => {
  const atlas = CURATED_MODELS[0];
  const reader = { ...cloud, id: 'opendesign:gemini-3-pro', categories: ['REASONING', 'IMAGE-TO-TEXT'] };
  const image = { ...cloud, id: 'opendesign:gpt-image-2', modality: 'image' } as const;
  const models: ModelDescriptor[] = [
    atlas, reader, byok, image,
    { ...cloud, id: 'legacy', displayName: 'Gemini 3.1 Flash Image' },
    { ...cloud, id: 'art', categories: ['TEXT-TO-IMAGE'] },
    { ...cloud, id: 'vendor/illustrator/text-to-image' },
    { ...cloud, id: 'movie', supportedModes: ['image_to_video'] },
    { ...cloud, id: 'speech', supportedModes: ['text-to-speech'] },
    { ...image, id: 'wrong-image', supportedModes: ['text-to-video'] },
    { ...image, id: 'wrong-video', modality: 'video', supportedModes: ['text-to-image'] },
    { ...image, id: 'wrong-audio', modality: 'audio', supportedModes: ['text-to-video'] },
  ];
  const choices = defaultModelChoices(models, []);
  assert.deepEqual(choices.text, [reader, byok, { ...atlas, available: false }]);
  assert.deepEqual(choices.image, [image]);
  assert.deepEqual(choices.video, []);
  assert.deepEqual(choices.audio, []);

  const provider = { id: atlas.providerId, kind: atlas.providerKind, name: 'AtlasCloud', enabled: true, hasApiKey: true };
  assert.deepEqual(defaultModelChoices([atlas, byok], [provider]).text, [atlas, byok]);
  assert.deepEqual(defaultModelChoices([{ ...atlas, available: false }, byok], [provider]).text,
    [byok, { ...atlas, available: false }]);
  assert.deepEqual(defaultModelChoices([atlas]).text, [atlas]); // Host owns credentials.
});

test('native account text keeps the Link default, explicit choices and configured AtlasCloud priority', () => {
  const linkDefault = { ...cloud, id: 'opendesign:default', isDefault: true };
  const atlas = { ...byok, id: 'atlas-model', providerId: 'atlascloud', providerKind: 'atlascloud' } as const;
  const provider = { id: 'atlascloud', kind: 'atlascloud', enabled: true, hasApiKey: true, name: 'AtlasCloud' } as const;
  const models = [atlas, cloud, linkDefault, byok];
  const native = selectTextModels(models, [], true, atlas.id);
  assert.deepEqual(native.textModels, [cloud, linkDefault, byok]);
  assert.equal(native.selectedModelId, linkDefault.id);
  assert.equal(native.selectedKey, modelKey(linkDefault));
  assert.equal(modelDefaults([cloud, linkDefault], {}).text, modelKey(linkDefault));
  assert.equal(selectTextModels(models, [provider], true).selectedModelId, atlas.id);
  assert.equal(selectTextModels(models, [provider], true, cloud.id).selectedModelId, cloud.id);
  assert.equal(selectTextModels(models, [], true, cloud.id, byok.id).selectedModelId, byok.id);
  assert.equal(selectTextModels(models, [], true, cloud.id, byok.id, modelKey(linkDefault)).selectedModelId, linkDefault.id);
  assert.deepEqual(selectTextModels(models, [], false).textModels, [atlas, byok]);
});

test('an unavailable explicit text pin stays actionable in Settings and native selection', () => {
  const saved = { ...cloud, id: 'opendesign:previous' };
  const preferred = { text: saved.id };
  rememberProvider(saved);
  assert.equal(modelDefaults([cloud, saved], preferred).text, modelKey(saved));
  for (const models of [[cloud, { ...saved, available: false }], [cloud]]) {
    assert.equal(modelDefaults(models, preferred).text, undefined);
    assert.equal(selectTextModels(models, [], true, saved.id).unavailable, true);
  }
  assert.equal(modelDefaults([{ ...cloud, available: false }, byok], preferred).text, undefined);
});

test('signed-out standalone pickers preview keyless presets without mutating the live catalog', () => {
  const preset = { ...byok, id: DEFAULT_MODEL_BY_MODALITY.text, providerId: 'atlascloud', providerKind: 'atlascloud', available: false } as const;
  const other = { ...preset, id: 'other' };
  const preview = selectTextModels([other, preset, cloud], [], false);
  assert.equal(preview.selectedKey, modelKey(preset));
  assert.equal(preview.unavailable, false);
  assert.equal(preview.textModels.length, 2);
  assert.equal(preset.available, false);
  assert.equal(selectTextModels([other, preset], [], false, other.id).selectedKey, modelKey(other));
  assert.equal(selectTextModels([other, preset, byok], [], false).selectedKey, modelKey(byok));
  assert.equal(modelDefaults([preset, byok], DEFAULT_MODEL_BY_MODALITY).text, modelKey(byok));
  assert.equal(modelDefaults([preset], DEFAULT_MODEL_BY_MODALITY).text, undefined);
});

test('filtered account and AtlasCloud text nodes keep their saved model', () => {
  const atlas = CURATED_MODELS.find(m => m.modality === 'text')!;
  const signedOut = selectTextModels([byok, cloud], [], false, undefined, cloud.id);
  const signedIn = selectTextModels([cloud, atlas], [], true, undefined, atlas.id);
  assert.equal(nodeModelId('text', cloud.id, signedOut.selectedModelId), cloud.id);
  assert.equal(nodeModelId('text', atlas.id, signedIn.selectedModelId), atlas.id);
  assert.equal(nodeModelId('text', undefined, signedIn.selectedModelId), cloud.id);
  assert.equal(nodeModelId('image', undefined, signedIn.selectedModelId), undefined);
});

test('provider selections survive reordering, missing providers and same-id collisions', () => {
  const duplicate = { ...byok, providerId: 'other' };
  const preferred = { text: byok.id };
  assert.equal(modelDefaults([duplicate, byok], preferred).text, undefined);
  rememberProvider(byok);
  assert.equal(modelDefaults([duplicate, byok], preferred).text, modelKey(byok));
  assert.equal(modelDefaults([duplicate, cloud], preferred).text, undefined);
  assert.equal(modelDefaults([{ ...byok, available: false }, cloud], preferred).text, undefined);
  const missing = selectTextModels([cloud], [], true, byok.id);
  assert.equal(missing.unavailable, true);
  assert.equal(missing.selectedKey, modelKey(byok));
  assert.equal(missing.selectedModelId, byok.id);
  assert.equal(selectTextModels([cloud], [], true, byok.id, cloud.id).unavailable, false);
  assert.equal(selectTextModels([cloud], [], true, byok.id, undefined, modelKey(cloud)).unavailable, false);
  assert.equal(modelDefaults([byok, cloud], { text: cloud.id }).text, modelKey(cloud));
  assert.equal(agentSelection([cloud, byok], modelKey(byok), cloud.id).selectedModelId, byok.id);
  assert.equal(agentSelection([byok], modelKey(cloud), byok.id).unavailable, true);
  assert.equal(agentSelection([duplicate, byok], modelKey(byok), cloud.id).unavailable, true);
  // A raw id may itself look like another provider's composite key.
  const lookalike = { ...duplicate, id: modelKey(byok) };
  assert.equal(agentSelection([lookalike], modelKey(byok), cloud.id).unavailable, true);
});

test('mounted builds start without standalone model presets', async (t) => {
  const vite = await createTestViteModuleLoader(t, {
    configFile: false,
    define: { __OPENTV_MOUNTED__: 'true' },
  });
  const { initialModels } = await vite.ssrLoadModule('/web/src/platform/initialModels.ts');
  assert.deepEqual(initialModels, []);
});

test('OPEND-7290: Pro login resolves all four keyless presets to available workspace models', async (t) => {
  const { store, apiUrl } = await storeFixture(t);
  const kinds = ['text', 'image', 'video', 'audio'] as const;
  const models = kinds.flatMap((modality) => [
    { ...byok, modality, id: DEFAULT_MODEL_BY_MODALITY[modality], providerId: 'atlascloud', providerKind: 'atlascloud', available: false },
    { ...cloud, modality, id: 'opendesign:restricted', available: false, isDefault: true },
    { ...cloud, modality, id: 'opendesign:' + modality, available: true, isDefault: false },
  ]);
  models.push({ ...cloud, modality: 'text', id: 'opendesign:recommended', available: true, isDefault: true });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) return Response.json({ account: signedIn });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models });
    throw new Error('Unexpected request');
  });
  const state = store.useAppStore.getState;
  await state().loginOpenDesign();
  assert.deepEqual(state().modelDefaults, {
    text: 'opendesign-account:opendesign:recommended',
    image: 'opendesign-account:opendesign:image',
    video: 'opendesign-account:opendesign:video',
    audio: 'opendesign-account:opendesign:audio',
  });
  assert.deepEqual(state().userSettings.defaultModels, DEFAULT_MODEL_BY_MODALITY);
});

test('OPEND-7633: standalone callers share one login result, including failure, until a fresh retry', async t => {
  const { store, timers, apiUrl } = await storeFixture(t);
  const state = store.useAppStore.getState;
  const first = Promise.withResolvers<Response>();
  const hooks: string[] = [];
  const pending = { ...signedOut, loginPending: true, loginId: 'shared' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === apiUrl('/account/login')) {
      hooks.push(JSON.parse(String(init.body)).hookId);
      return hooks.length === 1 ? first.promise : Response.json({ account: pending });
    }
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    if (url.startsWith(apiUrl('/account/status'))) {
      return Response.json({ account: { ...signedOut, loginError: 'runtime', loginCreateFailed: true } });
    }
    throw new Error('Unexpected request');
  });
  const a = state().loginOpenDesign({ hookId: 'sidebar_signin' });
  const b = state().loginOpenDesign({ hookId: 'canvas_avatar_signin' });
  first.resolve(Response.json({}, { status: 503 }));
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  assert.deepEqual(hooks, ['sidebar_signin']);
  assert.equal(await state().retryLogin(), true);
  assert.equal(await state().loginOpenDesign(), true);
  assert.deepEqual(hooks, ['sidebar_signin', 'sidebar_signin']);
  assert.equal(timers.length, 1);
  await timers.pop()!();
  assert.equal(state().loginNotice, 'create_failed');
  assert.equal(state().loginPolling, false);
  assert.equal(await state().retryLogin(), true);
  assert.equal(hooks.length, 3);
});

for (const restart of [false, true]) for (const stillPending of [false, true]) {
  const scenario = stillPending ? 'returns the same pending login ID' : 'clears the login ID';
  test(`OPEND-7633: cancelLogin(${restart}) survives a refresh that ${scenario}`, async t => {
    const { store, apiUrl } = await storeFixture(t);
    const state = store.useAppStore.getState;
    const cancel = Promise.withResolvers<Response>();
    const refreshed = stillPending ? { ...signedOut, loginPending: true, loginId: '1' } : signedOut;
    let logins = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === apiUrl('/account/login')) {
        return Response.json({ account: { ...signedOut, loginPending: true, loginId: String(++logins) } });
      }
      if (url === apiUrl('/account/login/cancel')) return cancel.promise;
      if (url.startsWith(apiUrl('/account/status'))) return Response.json({ account: refreshed });
      if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
      throw new Error('Unexpected request');
    });
    assert.equal(await state().loginOpenDesign(), true);
    assert.equal(state().accountStatus.loginId, '1');
    const cancelling = state().cancelLogin(restart);
    assert.equal(state().loginNotice, 'starting');
    assert.equal(state().loginPolling, false);
    await state().refreshAccount(true, { skipModels: true });
    assert.equal(state().accountStatus.loginId, stillPending ? '1' : undefined);
    assert.equal(state().loginPolling, stillPending);
    cancel.resolve(Response.json({}));
    await cancelling;
    if (!restart) {
      assert.equal(state().loginNotice, 'cancelled');
      assert.equal(state().loginPolling, false);
      assert.equal(loginInProgress(state()), false);
      assert.equal(logins, 1);
      assert.equal(await state().retryLogin(), true);
    }
    assert.equal(logins, 2);
    assert.equal(state().loginNotice, 'pending');
    assert.equal(state().accountStatus.loginId, '2');
    assert.equal(state().loginPolling, true);
  });
}

for (const [outcome, restart, failed, latest] of [
  ['cancelled', false, false, signedOut],
  ['restart', true, false, signedOut],
  ['network_error', true, true, signedOut],
  ['signed in', true, false, signedIn],
  ['replacement', true, false, { ...signedOut, loginPending: true, loginId: 'external' }],
  ['replacement on failure', true, true, { ...signedOut, loginPending: true, loginId: 'external' }],
] as const) {
  test(`OPEND-7633: cancellation after two refreshes (${outcome})`, async t => {
    const { store, apiUrl } = await storeFixture(t);
    const state = store.useAppStore.getState;
    const cancel = Promise.withResolvers<Response>();
    const pending = { ...signedOut, loginPending: true, loginId: '1' };
    let logins = 0;
    let checks = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === apiUrl('/account/login')) {
        return Response.json({ account: { ...pending, loginId: String(++logins) } });
      }
      if (url === apiUrl('/account/login/cancel')) return cancel.promise;
      if (url.startsWith(apiUrl('/account/status'))) return Response.json({ account: ++checks === 1 ? pending : latest });
      if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
      throw new Error('Unexpected request');
    });
    assert.equal(await state().loginOpenDesign(), true);
    const cancelling = state().cancelLogin(restart);
    assert.equal(state().loginPolling, false);
    await state().refreshAccount(true, { skipModels: true });
    assert.equal(state().loginPolling, true);
    assert.equal(state().loginNotice, 'pending');
    await state().refreshAccount(true, { skipModels: true });
    assert.equal(state().accountStatus.loginId, latest.loginId);
    if (failed) cancel.reject(new TypeError('offline'));
    else cancel.resolve(Response.json({}));
    await cancelling;
    if (failed) await new Promise(resolve => setImmediate(resolve));

    if (latest.loginPending || latest.signedIn) {
      assert.equal(logins, 1);
      assert.equal(checks, 2);
      assert.equal(state().accountStatus.loginId, latest.loginId);
      assert.equal(state().accountStatus.signedIn, latest.signedIn);
      assert.equal(state().loginNotice, latest.signedIn ? undefined : 'pending');
      assert.equal(state().loginPolling, !latest.signedIn);
      return;
    }
    if (!restart || failed) {
      assert.equal(state().loginNotice, failed ? 'network_error' : 'cancelled');
      assert.equal(state().loginPolling, false);
      assert.equal(loginInProgress(state()), false);
      assert.equal(logins, 1);
      assert.equal(await state().retryLogin(), true);
    }
    assert.equal(logins, 2);
    assert.equal(state().accountStatus.loginId, '2');
    assert.equal(state().loginNotice, 'pending');
    assert.equal(state().loginPolling, true);
  });
}

for (const outcome of ['cancelled', 'network_error'] as const) {
  test(`OPEND-7633: a restarted poll cannot outlive cancellation (${outcome})`, async t => {
    const { store, timers, apiUrl } = await storeFixture(t);
    const state = store.useAppStore.getState;
    const pending = { ...signedOut, loginPending: true, loginId: 'old', authUrl: 'https://open-design.ai/mock' };
    const cancel = Promise.withResolvers<Response>();
    const poll = Promise.withResolvers<Response>();
    const recovery = Promise.withResolvers<Response>();
    let checks = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === apiUrl('/account/login')) return Response.json({ account: pending });
      if (url === apiUrl('/account/login/cancel')) return cancel.promise;
      if (url.startsWith(apiUrl('/account/status'))) {
        if (++checks === 1) return Response.json({ account: pending });
        return checks === 2 ? poll.promise : recovery.promise;
      }
      if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
      throw new Error('Unexpected request');
    });
    assert.equal(await state().loginOpenDesign(), true);
    const cancelling = state().cancelLogin();
    assert.equal(state().loginPolling, false);
    await state().refreshAccount(true, { skipModels: true });
    assert.equal(state().loginPolling, true);
    const polling = timers.pop()!();
    assert.equal(checks, 2);

    if (outcome === 'cancelled') cancel.resolve(Response.json({}));
    else cancel.reject(new TypeError('offline'));
    await cancelling;
    assert.equal(state().loginNotice, outcome);
    assert.equal(state().loginPolling, false);
    if (outcome === 'network_error') {
      assert.equal(checks, 3);
      recovery.resolve(Response.json({ account: signedOut }));
      await new Promise(resolve => setImmediate(resolve));
    }
    poll.resolve(Response.json({ account: pending }));
    await polling;
    assert.equal(state().loginNotice, outcome);
    assert.equal(loginInProgress(state()), false);
    assert.equal(state().accountStatus.loginId, undefined);
    assert.equal(state().accountStatus.authUrl, undefined);
  });
}

test('OPEND-7633: a refresh superseding the sign-in snapshot releases the busy state', async t => {
  const { store, apiUrl, storage } = await storeFixture(t);
  const state = store.useAppStore.getState;
  let logins = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login')) {
      return Response.json({ account: ++logins === 1 ? signedIn : { ...signedOut, loginPending: true, loginId: 'retry' } });
    }
    if (url.startsWith(apiUrl('/account/status'))) return Response.json({ account: signedOut });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    throw new Error('Unexpected request');
  });
  // Schedule the refresh after login succeeds, at the await in snapshotFor.
  let refresh: Promise<unknown> | undefined;
  t.mock.method(storage, 'set', (key: string) => {
    if (key === store.ACCOUNT_CHANGE_KEY) {
      queueMicrotask(() => { refresh = state().refreshAccount(true, { skipModels: true }); });
    }
  });
  assert.equal(await state().loginOpenDesign(), true);
  assert.ok(refresh);
  await refresh;
  assert.equal(state().accountStatus.loginId, undefined);
  assert.equal(state().loginNotice, undefined);
  assert.equal(loginInProgress(state()), false);
  assert.equal(await state().loginOpenDesign(), true);
  assert.equal(logins, 2);
  assert.equal(state().loginNotice, 'pending');
});

test('web sign-in only opens a fallback once for the login started in this tab', async t => {
  const { store, timers, apiUrl } = await storeFixture(t);
  const opened: string[] = [];
  Object.assign(window, { open: (url: string) => opened.push(url) });
  const pending = { ...signedOut, loginPending: true, loginId: 'first', authUrl: 'https://open-design.ai/mock' };
  let account: AccountStatus = pending;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/login') || url === apiUrl('/account/status?refresh=true')) return Response.json({ account });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models: [] });
    throw new Error('Unexpected request');
  });

  const state = store.useAppStore.getState;
  await state().loginOpenDesign();
  account = { ...signedOut, loginError: 'timeout' };
  await timers.pop()!();
  assert.equal(state().loginNotice, 'timeout');
  account = { ...pending, loginId: 'other-tab', browserOpenFailed: true };
  await state().syncAccountOnReturn();
  assert.equal(state().accountStatus.loginId, 'other-tab');
  assert.deepEqual(opened, []);

  await state().loginOpenDesign();
  assert.equal(state().accountStatus.loginId, 'other-tab');
  account = { ...signedOut, loginError: 'cancelled' };
  await timers.pop()!();
  account = { ...pending, loginId: 'retry' };
  await state().loginOpenDesign();
  assert.deepEqual(opened, []);
  account = { ...account, browserOpenFailed: true };
  await timers.pop()!();
  assert.deepEqual(opened, [pending.authUrl]);
  await timers.pop()!();
  await state().loginOpenDesign();
  assert.deepEqual(opened, [pending.authUrl]);
});

test('standalone store uses the account, catalog, pricing and settings boundaries', async (t) => {
  const { store, storage, timers, apiUrl, BillingNotice } = await storeFixture(t);
  const initial = store.useAppStore.getState();
  assert.equal(apiUrl(), standaloneApiPrefix);
  const calls: string[] = [];
  let models = [byok, cloud];
  let login = signedIn;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === apiUrl('/settings')) return Response.json({ settings: JSON.parse(String(init.body)) });
    if (url.startsWith(apiUrl('/models'))) return Response.json({ models });
    if (url === apiUrl('/account/login')) return Response.json({ account: login });
    if (url === apiUrl('/agent/tasks')) return Response.json({ tasks: [] });
    if (url.startsWith(apiUrl('/account/'))) return Response.json({ account: url.endsWith('logout') ? signedOut : signedIn });
    throw new Error('Unexpected request');
  });
  const { useAppStore } = store;
  const state = useAppStore.getState;
  assert.deepEqual(state().models, CURATED_MODELS);
  await state().loginOpenDesign();
  assert.ok(storage.get(store.ACCOUNT_CHANGE_KEY));
  assert.equal(state().billing.plan, 'pro');
  assert.equal(store.planLabel(state()), 'Pro');
  assert.equal(state().models[1].id, cloud.id);
  await state().setDefaultModel(cloud);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  assert.equal(state().modelDefaults.text, modelKey(cloud));
  assert.equal(JSON.parse(storage.get('od.opentv.v1.defaultModel.text')!).providerId, cloud.providerId);
  await state().refreshAccount(true);
  models = [];
  await state().logoutOpenDesign();
  assert.equal(state().accountStatus.signedIn, false);
  assert.equal(state().billing.plan, undefined);
  assert.deepEqual(state().models, []);
  assert.equal(state().modelDefaults.text, undefined);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  state().openModal('pricing');
  assert.deepEqual(state().modal, { kind: 'pricing' });
  assert.deepEqual(calls, [
    apiUrl('/account/login'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true'), apiUrl('/settings'),
    apiUrl('/account/status?refresh=true'), apiUrl('/models?refresh=true'), apiUrl('/account/logout'), apiUrl('/agent/tasks'), apiUrl('/models'),
  ]);

  login = signedOut;
  models = [cloud];
  await state().loginOpenDesign();
  assert.equal(timers.length, 1);
  await timers.shift()!();
  assert.deepEqual(calls.slice(-3), [apiUrl('/account/status?refresh=true'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true')]);
  assert.equal(state().billing.plan, 'pro');
  assert.equal(state().models[0].id, cloud.id);

  await state().loginOpenDesign();
  assert.equal(state().loginNotice, 'pending');
  const logout = state().logoutOpenDesign();
  assert.equal(state().loginNotice, undefined);
  await logout;
  assert.equal(state().loginNotice, undefined);
  const count = calls.length;
  await timers.shift()!();
  assert.equal(calls.length, count);
  assert.equal(state().accountStatus.signedIn, false);

  useAppStore.setState({ locale: 'en-US' });
  initial.accountStatus = { ...signedIn, personalWithoutWorkspace: true };
  for (const [code, destination, expected, label] of [
    ['tier_limit_exceeded', 'https://go.open-design.ai/plans', 'https://go.open-design.ai/plans', /plan limit reached/],
    ['insufficient_balance', 'https://example.org/', 'https://open-design.ai/cloud/dashboard?billing=recharge', /Insufficient OpenDesign credits/],
  ] as const) {
    state().pushToast('request failed', 'error', { code, rechargeUrl: destination });
    const notice = renderToStaticMarkup(React.createElement(BillingNotice, { billing: state().toasts.at(-1).billing, zh: false }));
    assert.match(notice, label);
    assert.ok(notice.includes(`href="${expected}"`));
  }
  assert.equal(timers.length, 0, 'billing notices persist');
  const prior = storage.get('od.opentv.v1.defaultModel.text');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'fixture' }, { status: 400 }));
  assert.equal(await state().setDefaultModel(byok), false);
  assert.equal(storage.get('od.opentv.v1.defaultModel.text'), prior);
  assert.equal(state().userSettings.defaultModels.text, cloud.id);
  assert.equal(await state().loginOpenDesign(), false);
});

test('OPEND-7210: dashboard billing notices require the current verified workspace', async t => {
  const { store, BillingNotice, AttributedOutboundLink } = await storeFixture(t);
  // React server rendering reads the initial Zustand snapshot.
  const snapshot = store.useAppStore.getState();
  const notice = () => renderToStaticMarkup(React.createElement(BillingNotice, {
    billing: { code: 'insufficient_balance', rechargeUrl: 'https://open-design.ai/cloud/dashboard?billing=recharge&workspaceId=stale' },
    zh: false,
  }));
  const upgrade = (targetKind = 'billing_plan', billingUrl?: string) => renderToStaticMarkup(React.createElement(AttributedOutboundLink, {
    targetKind, billingUrl, hookId: 'export_first_upgrade', area: 'export_modal', element: 'export_first_upgrade',
  }, 'Upgrade'));
  snapshot.accountStatus = signedOut;
  for (const link of [upgrade(), upgrade('billing_recharge'), upgrade('billing_plan', 'https://open-design.ai/cloud/dashboard?billing=plan'), notice()]) {
    assert.match(link, /href="https:\/\/open-design\.ai\/(zh\/)?pricing\/"/);
  }
  snapshot.accountStatus = { ...signedOut, reauthRequired: true };
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = signedIn;
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = { ...signedIn, activeWorkspace: { workspaceId: 'current' } };
  assert.match(notice(), /workspaceId=current/);
  assert.doesNotMatch(notice(), /workspaceId=stale/);
  snapshot.accountStatus = { ...snapshot.accountStatus, workspaceConfirmationRequired: true };
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
  snapshot.accountStatus = { ...signedIn, personalWithoutWorkspace: true };
  assert.match(upgrade(), /href="https:\/\/open-design\.ai\/cloud\/dashboard\?billing=plan"/);
  assert.match(notice(), /href="https:\/\/open-design\.ai\/cloud\/dashboard\?billing=recharge"/);
  snapshot.sessionExpired = true;
  assert.doesNotMatch(upgrade(), /href=/);
  assert.doesNotMatch(notice(), /href=/);
});

test('OPEND-7358: explicit billing permission takes priority over workspace role and plan', async t => {
  const { store, vite } = await storeFixture(t);
  const { PricingModal } = await vite.ssrLoadModule('/src/components/modals/PricingModal.tsx');
  const snapshot = store.useAppStore.getState();
  snapshot.locale = 'en-US';
  const render = (workspace: object) => {
    const [activeWorkspace] = parseOpenDesignWorkspacesPayload({
      items: [{ workspaceId: 'current', workspaceType: 'team', ...workspace }],
    });
    snapshot.accountStatus = { ...signedIn, activeWorkspace };
    return renderToStaticMarkup(React.createElement(PricingModal));
  };
  for (const workspace of [
    { role: 'Member' },
    { role: 'owner', permissions: { canManageBilling: false } },
    { role: 'owner', canManageBilling: false },
    { role: 'member', canManageBilling: 'true' },
    {},
  ]) {
    const html = render(workspace);
    assert.match(html, /Contact the workspace owner/);
    assert.doesNotMatch(html, /before paying/);
    assert.doesNotMatch(html, /href=/);
  }
  for (const workspace of [
    { role: 'Owner' },
    { role: 'member', permissions: { canManageBilling: true } },
    { role: 'member', canManageBilling: true },
    { role: 'owner', permissions: { canManageBilling: 'false' } },
  ]) {
    const html = render(workspace);
    assert.match(html, /billing=plan.*workspaceId=current/);
    assert.match(html, /billing=recharge.*workspaceId=current/);
  }
});

test('OPEND-7211: a workspace failure refreshes the account without opening provider setup', async t => {
  const { store } = await storeFixture(t);
  const { useAppStore } = store;
  const node = { id: 'text', type: 'text', data: { nodeType: 'text', status: 'idle', prompt: 'hello' } };
  const canvas = { projectId: 'p', id: 'c', revision: 'r1', nodes: [node], edges: [] };
  const refreshes: boolean[] = [];
  useAppStore.setState({
    locale: 'en-US', activeProjectId: 'p', activeCanvasId: 'c', canvases: { 'p:c': canvas },
    accountStatus: signedIn, modelsLoaded: true, modelsStatus: 'ready', bootstrapped: true,
    saveActiveCanvas: async () => {},
    refreshAccount: async (force: boolean) => { refreshes.push(force); },
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'workspace_unavailable', error: 'Mock 409' }, { status: 409 }));
  for (const run of [() => useAppStore.getState().runNode('text'), () => useAppStore.getState().runWorkflow({ all: true })]) {
    await run();
    assert.notEqual(useAppStore.getState().modal?.kind, 'provider-setup');
    assert.match(useAppStore.getState().toasts.at(-1)?.message, useAppStore.getState().locale === 'en-US' ? /original workspace/ : /原工作区/);
    useAppStore.setState({ locale: 'zh-CN' });
  }
  assert.deepEqual(refreshes, [true, true]);
});

test('standalone account changes discard the previous cloud catalog even when the new request fails', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const { useAppStore } = store;
  useAppStore.setState({ accountStatus: signedIn, models: [cloud, byok], modelsLoaded: true });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === apiUrl('/account/status?refresh=true')) {
      return Response.json({ account: { ...signedIn, workspaceId: 'new', plan: 'Go' } });
    }
    return Response.json({ error: 'offline' }, { status: 503 });
  });
  await useAppStore.getState().syncAccountOnReturn(true);
  const state = useAppStore.getState();
  assert.equal(state.accountStatus.workspaceId, 'new');
  assert.equal(state.billing.plan, 'go');
  assert.deepEqual(state.models, [byok]);
  assert.equal(state.modelsLoaded, false);
  assert.equal(state.modelsStatus, 'error');
  assert.deepEqual(calls, [apiUrl('/account/status?refresh=true'), apiUrl('/agent/tasks'), apiUrl('/models?refresh=true')]);
});

test('OPEND-7354: the client never requests CLI credit for a non-default personal workspace', async t => {
  const { store, apiUrl } = await storeFixture(t);
  const calls: string[] = [];
  const member = {
    ...signedIn, plan: undefined, workspaceId: 'member', workspaceType: 'personal', accountScope: 'member',
    activeWorkspace: { workspaceId: 'member', workspaceType: 'personal', workspaceName: 'Member' },
    billingSyncWarning: 'Sync failed',
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account: member });
    if (url === apiUrl('/account/balance')) return Response.json({ availableUsd: 90 });
    return Response.json({ models: [], tasks: [] });
  });
  await store.useAppStore.getState().refreshAccount(true);
  const state = store.useAppStore.getState();
  assert.equal(state.accountStatus.billingSyncWarning, member.billingSyncWarning);
  assert.equal(state.billing.balance, null);
  assert.equal(calls.includes(apiUrl('/account/balance')), false);
});

test('account and catalog requests use the mounted product transport exactly once', async t => {
  const { store, mountApi } = await storeFixture(t);
  const calls: string[] = [];
  const dispose = mountApi({
    manifest: { name: 'opentv' },
    sdk: {
      session: { on: () => () => {} },
      fetch: async (url: string, init: RequestInit) => {
        calls.push(url);
        assert.equal(init.mode, 'same-origin');
        if (url.endsWith('/account/balance')) {
          assert.equal(new Headers(init.headers).get('X-OpenTV-Account-Scope'), 'personal');
          return Response.json({ availableUsd: 3 });
        }
        if (url.endsWith('/account/workspace')) {
          return Response.json({ account: { ...signedIn, workspaceId: 'team' } });
        }
        if (url.endsWith('/account/status?refresh=true')) return Response.json({ account: { ...signedIn, accountScope: 'personal' } });
        if (url.endsWith('/models?refresh=true')) return Response.json({ models: [byok] });
        if (url.endsWith('/agent/tasks')) return Response.json({ tasks: [] });
        throw new Error('Unexpected request');
      },
    },
  });
  t.after(dispose);
  const state = store.useAppStore.getState;
  await state().refreshAccount(true);
  assert.equal(state().accountStatus.signedIn, true);
  assert.equal(state().models[0].providerId, byok.providerId);
  assert.equal(state().billing.balance, '3');
  await state().selectOpenDesignWorkspace('team');
  assert.equal(state().accountStatus.workspaceId, 'team');
  assert.equal(state().billing.balance, null);
  assert.deepEqual(calls, [
    '/account/status?refresh=true', '/account/balance', '/agent/tasks', '/models?refresh=true',
    '/account/workspace', '/agent/tasks', '/models?refresh=true',
  ].map(path => hostedApiPrefix + path));
});

test('the agent hook resolves a restored session again when live providers replace presets', async (t) => {
  const { store, storage, useAgentTextModels } = await storeFixture(t);
  const { useAppStore } = store;
  // SSR normally reads Zustand's immutable initial state. Read the live snapshot as the client does.
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  function render(agentId: string, selected?: string, choice?: string) {
    let selection!: ReturnType<typeof agentSelection> & { canUseModel(): boolean };
    function Probe() {
      selection = useAgentTextModels(agentId, selected, choice);
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    return selection;
  }

  const preset = CURATED_MODELS.find((m) => m.modality === 'text')!;
  const local = { ...byok, id: preset.id };
  const response = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const pending = useAppStore.getState().refreshModels();
  const native = 'opentv-native';
  assert.equal(render(native, preset.id).selectedKey, modelKey(preset));
  response.resolve(Response.json({ models: [byok, local] }));
  await pending;
  assert.equal(render(native, preset.id).selectedKey, modelKey(local));
  assert.equal(render(native, preset.id).canUseModel(), true);
  assert.equal(render(native, byok.id).selectedKey, modelKey(byok));
  useAppStore.setState({ userSettings: { defaultModels: { text: local.id } } });
  assert.equal(render(native).selectedKey, modelKey(local));

  const other = { ...local, providerId: 'other' };
  useAppStore.setState({ models: [local, other] });
  assert.equal(render(native, local.id, modelKey(other)).canUseModel(), false);
  assert.equal(render('codex', local.id, modelKey(other)).canUseModel(), true);
  assert.equal(render('codex', local.id, modelKey(cloud)).canUseModel(), true);
  const options = textModelOptions([local, other, byok], 'agent');
  assert.match(options[0].label, /custom/);
  assert.match(options[1].label, /other/);
  assert.match(options[2].label, /custom/);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ settings: { defaultModels: { text: local.id } } }));
  await useAppStore.getState().setDefaultModel(local);
  storage.set('od.opentv.v1.defaultModel.text', JSON.stringify({ id: other.id, providerId: other.providerId }));
  assert.equal(render(native).selectedKey, modelKey(other));
});

test('injected capabilities handle missing catalogs, events, errors, guest upgrades and disposal', async (t) => {
  const { store, storage, BillingNotice, HostedBillingSummary } = await storeFixture(t);
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const { setCapabilities, useAppStore, showPricing, showAccountAction } = store;
  const state = useAppStore.getState;
  let accountChanged!: (value: SessionAccount) => void;
  let summaryChanged!: (value: BillingSummary) => void;
  let catalogChanged!: (value: null) => void;
  let disposed = 0;
  const off = () => { disposed++; };
  const modes: string[] = [];
  const hooks: string[] = [];
  const host: Capabilities = {
    session: {
      getAccount: async () => ({ ok: true, data: { state: 'signed-out' } }),
      on(name, cb) { assert.equal(name, 'accountChanged'); accountChanged = cb; return off; },
    },
    billing: {
      getSummary: async () => ({ ok: true, data: { available: false } }),
      openUpgrade: async ({ mode, hookId }) => {
        hooks.push(hookId);
        modes.push(mode);
        return mode === 'guest' ? { ok: true, data: { opened: false } }
          : { ok: false, error: { code: 'POLICY_DENIED', message: 'Denied' } };
      },
      on(name, cb) { assert.equal(name, 'summaryChanged'); summaryChanged = cb; return off; },
    },
    auth: { login: async () => ({ ok: true, data: { started: true } }) },
  };
  const disposeFirst = setCapabilities(host);
  await state().refreshAccount(true);
  assert.equal(showPricing(state()), false);
  state().openModal('pricing');
  assert.deepEqual(modes, []);
  summaryChanged({ available: true });
  state().openModal('pricing');
  await Promise.resolve();
  assert.equal(state().toasts.length, 1);
  assert.equal(await state().loginOpenDesign(), true);
  assert.equal(state().accountStatus.signedIn, false);
  accountChanged({
    state: 'signed-in', user: { id: 'fixture' },
    workspace: { id: 'studio', name: 'Studio Team', role: 'editor' },
  });
  summaryChanged({ available: true, balance: '7', plan: 'pro' });
  await Promise.resolve();
  assert.equal(state().billing.balance, '7');
  await state().syncAccountOnReturn(true);
  await state().syncAccountOnReturn();
  assert.equal(storage.has(store.ACCOUNT_CHANGE_KEY), false);
  assert.equal(state().accountStatus.workspaceId, 'studio');
  assert.equal(state().accountStatus.workspaceRole, 'editor');
  assert.equal(store.planLabel(state()), 'pro');
  const summary = renderToStaticMarkup(React.createElement(HostedBillingSummary, { balanceTestId: 'test' }));
  assert.match(summary, />Studio Team</);
  assert.match(summary, />Pro</);
  assert.match(summary, />7</);
  const notice = renderToStaticMarkup(React.createElement(BillingNotice, {
    billing: { code: 'insufficient_balance', rechargeUrl: 'https://go.open-design.ai/' }, zh: false,
  }));
  assert.match(notice, /<button/);
  assert.doesNotMatch(notice, /href=/);
  assert.equal(showAccountAction(state()), false);
  state().openModal('pricing', undefined, 'canvas_header_pricing');
  await Promise.resolve();
  assert.deepEqual(modes, ['guest', 'upgrade']);
  assert.deepEqual(hooks, ['opentv_pricing', 'canvas_header_pricing']);
  assert.equal(state().toasts.at(-1).message, 'Denied');
  const catalog: ModelCatalog = {
    status: 'ready', defaults: { text: 'studio:b' },
    models: ['a', 'b'].map((id) => ({
      id: 'studio:' + id, modelId: id, provider: 'studio', label: id, kind: 'text', enabled: true,
    })),
  };
  const dispose = setCapabilities({
    ...host,
    auth: { login: async () => ({ ok: false, error: { code: 'ABORTED', message: 'cancel' } }) },
    models: {
      async listModels(query) {
        assert.deepEqual(Object.keys(query ?? {}).sort(), ['kind', 'refresh']);
        return { ok: true, data: catalog };
      },
      on(name, cb) { assert.equal(name, 'catalogChanged'); catalogChanged = cb; return off; },
    },
  } satisfies Capabilities);
  disposeFirst();
  assert.equal(disposed, 2);
  assert.equal(await state().loginOpenDesign(), false);
  assert.equal(state().toasts.length, 2);
  catalogChanged(null);
  await Promise.resolve();
  assert.equal(state().models[1].id, 'b');
  assert.equal(state().models[1].providerId, 'studio');
  assert.equal(state().modelDefaults.text, 'studio:b');
  catalog.status = 'auth-required';
  catalog.models = [];
  await state().refreshModels();
  assert.equal(state().models.length, 2);
  assert.equal(storage.size, 0);
  dispose();
  assert.equal(disposed, 5);
  assert.equal(state().standalone, true);
});

test('OPEND-7238: checkout checks stop on fulfillment, scope change, supersession or timeout', async t => {
  const { store, timers, planCheckout } = await storeFixture(t);
  const { useAppStore } = store;
  const state = useAppStore.getState;
  const free = { ...signedIn, plan: 'free', workspaceId: 'personal', accountScope: 'a' };
  const plus: AccountStatus = { ...free, plan: 'plus', billing: { balanceUsd: 10, source: 'workspace_snapshot' } };
  let current: AccountStatus = free;
  let reads = 0;
  useAppStore.setState({
    accountStatus: free,
    pushToast() {},
    async refreshAccount(refresh: boolean) {
      assert.equal(refresh, true);
      reads++;
      useAppStore.setState({ accountStatus: current });
      return current;
    },
  });
  const visit = async (plan = true) => {
    state().markCheckoutOutbound(plan ? planCheckout : undefined);
    await state().syncAccountOnReturn();
  };
  await visit(false);
  assert.equal(timers.length, 0);
  await visit();
  for (let i = 0; i < 5; i++) await timers.shift()!();
  assert.equal(reads, 7);
  assert.equal(timers.length, 0);

  await visit();
  await visit();
  await timers.shift()!(); // A callback already queued before the new click.
  assert.equal(reads, 9);
  useAppStore.setState({ accountStatus: { ...free, workspaceId: 'team' } });
  await timers.shift()!();
  assert.equal(reads, 9);
  assert.equal(timers.length, 0);

  useAppStore.setState({ accountStatus: free });
  await visit();
  useAppStore.setState({ accountStatus: { ...free, accountScope: 'b', userId: 'other' } });
  await timers.shift()!();
  assert.equal(reads, 10);
  assert.equal(timers.length, 0);

  useAppStore.setState({ accountStatus: free });
  current = plus;
  await visit();
  assert.equal(timers.length, 0);
  useAppStore.setState({ accountStatus: free });
  current = { ...plus, billing: { balanceUsd: 0, source: 'workspace_snapshot' } };
  await visit();
  current = plus;
  await timers.shift()!();
  assert.equal(state().accountStatus.billing.balanceUsd, 10);
  assert.equal(timers.length, 0);

  // Existing recharge credits (and unrelated top-ups) are not a new plan grant.
  const prepaid = { balanceUsd: 2, subscriptionCreditsUsd: 0, source: 'workspace_snapshot' } as const;
  useAppStore.setState({ accountStatus: { ...free, billing: prepaid } });
  current = { ...plus, billing: prepaid };
  await visit();
  current = { ...plus, billing: { ...prepaid, balanceUsd: 3 } };
  await timers.shift()!();
  current = { ...plus, billing: { ...prepaid, balanceUsd: 13, subscriptionCreditsUsd: 10 } };
  await timers.shift()!();
  assert.equal(state().accountStatus.billing.balanceUsd, 13);
  assert.equal(timers.length, 0);
});

test('standalone distinguishes automatic, user and hidden catalog refreshes', async t => {
  const { store } = await storeFixture(t);
  const modes: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    modes.push(new Headers(init.headers).get('X-OpenTV-Catalog-Retry'));
    return Response.json({ models: [byok] });
  });
  const { refreshModels } = store.useAppStore.getState();
  await refreshModels({ refresh: true });
  await refreshModels({ refresh: true, manual: true });
  Object.defineProperty(document, 'hidden', { value: true });
  await refreshModels({ refresh: true });
  assert.deepEqual(modes, ['automatic', 'manual', 'background']);
});

test('a locked keychain keeps startup writing separate from guest and workspace drafts across reopening', async t => {
  const { store, apiUrl, vite } = await storeFixture(t);
  const { homePrompt, startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const { localPreferences } = await vite.ssrLoadModule('/src/store/preferences.ts');
  const locked: AccountStatus = { ...signedOut, credentialError: 'KEYCHAIN_UNAVAILABLE' };
  const workspace = { ...signedIn, workspaceId: 'one' };
  const pending = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/status')) {
      await pending.promise;
      return Response.json({ account: locked });
    }
    if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account: workspace });
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  const state = store.useAppStore.getState;
  const reopen = (account: AccountStatus) => homePrompt(localPreferences(), store.agentDraftScope(account), store.homeDraftKey(account));
  reopen(signedOut).write('saved-guest');
  reopen(workspace).write('private');
  const complete = state().bootstrap();
  await state().bootstrap('local');
  startupHomePrompt(state().preferences, state().startupHomePrompt).write('unassigned');
  pending.resolve();
  await complete;
  assert.equal(reopen(signedOut).read(), 'saved-guest');
  const draft = reopen(state().accountStatus);
  assert.equal(draft.read(), 'unassigned');
  draft.write('unassigned more');
  await state().refreshAccount(true);
  assert.equal(reopen(state().accountStatus).read(), 'private');
  assert.equal(reopen(signedOut).read(), 'saved-guest');
  assert.equal(reopen(locked).read(), 'unassigned more');
});

test('Home keeps staged files and mentions with locked writing across guest confirmation', async t => {
  const { store, vite } = await storeFixture(t);
  const { useHomeDraftScope } = await vite.ssrLoadModule('/src/components/home/useHomeDraftScope.ts');
  const { useHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  function render(accountStatus: AccountStatus) {
    store.useAppStore.setState({ accountStatus });
    let result!: { scope: string; prompt: string; setPrompt(value: string): void };
    function Probe() {
      const { drafts, scope, promptScope, storageKey, startup } = useHomeDraftScope();
      result = { scope, ...useHomePrompt(drafts, promptScope, storageKey, startup) };
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    return result;
  }

  const locked: AccountStatus = { ...signedOut, credentialError: 'KEYCHAIN_UNAVAILABLE' };
  store.useAppStore.getState().preferences.set('homeDraft', 'saved guest');
  const draft = render(locked);
  draft.setPrompt('locked text');
  // HomeView indexes both in-memory collections by the composer scope.
  const file = new File(['fixture'], 'reference.txt');
  const mention = { kind: 'model', id: 'fixture' };
  const files = { [draft.scope]: [file] };
  const references = { [draft.scope]: [mention] };
  const guest = render(signedOut);
  assert.equal(guest.prompt, 'saved guest');
  assert.equal(files[guest.scope], undefined);
  assert.equal(references[guest.scope], undefined);
  const restored = render(locked);
  assert.equal(restored.prompt, 'locked text');
  assert.equal(files[restored.scope][0], file);
  assert.equal(references[restored.scope][0], mention);
});

for (const scenario of ['locked', 'attachment only', 'workspace', 'guest']) test(`Home submits startup references with their resolved draft: ${scenario}`, async t => {
  const { store, vite } = await storeFixture(t);
  const { useHomeDraftScope } = await vite.ssrLoadModule('/src/components/home/useHomeDraftScope.ts');
  const { useHomePrompt, useStagedItems } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const state = store.useAppStore.getState;
  const locked = { ...signedOut, credentialError: 'KEYCHAIN_UNAVAILABLE' };
  const owner = scenario === 'workspace' ? signedIn : scenario === 'guest' ? signedOut : locked;
  const text = scenario === 'attachment only' ? '' : 'prompt @model';
  const file = new File(['fixture'], 'reference.txt');
  const mentions = text ? [{ kind: 'model', id: 'fixture' }] : [];
  const statuses = [null, owner, ...[locked, signedIn, signedOut].filter(status => status !== owner), owner];
  state().preferences.set('homeDraft', 'saved guest');
  const sent = t.mock.fn();
  store.useAppStore.setState({ loadSessions: async () => {}, refreshProjectAssets: async () => {}, startAgentTurn: sent });
  t.mock.method(api, 'createProject', async () => ({ project: { id: 'p' }, canvas: { id: 'c' } }));
  const asset = { id: 'uploaded' };
  let fail = !text;
  t.mock.method(api, 'uploadAsset', async (_id: string, uploaded: File) => {
    assert.equal(uploaded, file);
    if (fail) throw new Error('upload failed');
    return asset;
  });
  let failed: Promise<void> | undefined;
  let submit!: () => Promise<unknown>;
  let clearPending!: () => boolean;
  // Render-phase updates keep the same mounted composer through the handoff.
  function Probe() {
    const [step, advance] = React.useState(-1);
    const { drafts, scope, promptScope, storageKey, startup } = useHomeDraftScope();
    const { prompt, setPrompt, stage, captureSubmission } = useHomePrompt(drafts, promptScope, storageKey, startup);
    const [files, setFiles] = useStagedItems(scope, stage);
    const [references, setMentions] = useStagedItems(scope, stage);
    if (step === -1) {
      if (text) setPrompt(text);
      setFiles([file]);
      if (mentions.length) setMentions(mentions);
      advance(0);
      return null;
    }
    submit = () => state().createProject({
      name: 'fixture', launchAgent: true, agentPrompt: prompt, initialFiles: files[scope], mentions: references[scope],
    });
    if (!step) {
      clearPending = captureSubmission();
      if (fail) failed = assert.rejects(submit(), /upload failed/);
      if (owner.signedIn) startup.save?.(owner);
    } else if (statuses[step] === owner) {
      assert.equal(prompt, text);
      assert.deepEqual(files[scope], [file]);
      assert.deepEqual(references[scope] ?? [], mentions);
      if (step === 1 && !fail) {
        setFiles((prev: File[]) => [...prev, new File(['second'], 'second.txt')]);
        assert.equal(clearPending(), false, 'an older submission cannot clear a later attachment');
        setFiles([file]);
      }
    } else {
      assert.equal(prompt, statuses[step] === signedOut ? 'saved guest' : '');
      assert.equal(files[scope], undefined);
      assert.equal(references[scope], undefined);
    }
    if (step + 1 < statuses.length) {
      store.useAppStore.setState({ accountStatus: statuses[step + 1], startupHomePrompt: {} });
      advance(step + 1);
    }
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  await failed;
  fail = false;
  await submit();
  assert.equal(sent.mock.callCount(), 1);
  const payload = sent.mock.calls[0].arguments[2];
  assert.equal(payload.content, text);
  assert.deepEqual(payload.attachments, [asset]);
  assert.deepEqual(payload.mentions, text ? mentions : undefined);
});

test('another locked startup preserves unseen writing and isolates failed writes from guests', async t => {
  const { store, vite } = await storeFixture(t);
  const { homePrompt, startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const locked: AccountStatus = { ...signedOut, credentialError: 'KEYCHAIN_UNAVAILABLE' };
  const { preferences } = store.useAppStore.getState();
  const recovery = homePrompt(preferences, 'local', store.homeDraftKey(locked));
  const guest = homePrompt(preferences, 'local', store.homeDraftKey(signedOut));
  guest.write('guest');
  recovery.write('previous');
  for (const value of ['', 'next']) {
    const startup: { save?: (owner: AccountStatus) => void } = {};
    startupHomePrompt(preferences, startup).write(value);
    startup.save?.(locked);
    assert.equal(recovery.read(), value ? 'previous\n\nnext' : 'previous');
  }
  t.mock.method(preferences, 'set', () => { throw new Error('storage full'); });
  recovery.write('in memory');
  assert.equal(recovery.read(), 'in memory');
  assert.equal(guest.read(), 'guest');
});

test('retry after failed startup saves the latest signed-out Home edit, including a clear', async t => {
  const { store, apiUrl, vite } = await storeFixture(t);
  const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const retry = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/status')) return new Response(null, { status: 503 });
    if (url === apiUrl('/account/status?refresh=true')) {
      await retry.promise;
      return Response.json({ account: signedOut });
    }
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  const state = store.useAppStore.getState;
  const { preferences, startupHomePrompt: startup } = state();
  preferences.set(store.homeDraftKey(signedOut), 'previous');
  await state().bootstrap();
  assert.equal(state().accountStatus, null);
  const draft = startupHomePrompt(preferences, startup);
  draft.write('replacement');
  const complete = state().syncAccountOnReturn();
  draft.write('');
  retry.resolve();
  await complete;
  assert.equal(state().accountStatus.signedIn, false);
  assert.equal(preferences.get(store.homeDraftKey(signedOut)), '');
});

test('late startup cannot replace a newer edit after focus resolves the local draft', async t => {
  const { store, apiUrl, vite } = await storeFixture(t);
  const { homePrompt, startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const pending = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/status')) {
      await pending.promise;
      return Response.json({ account: signedIn });
    }
    if (url === apiUrl('/account/status?refresh=true')) return Response.json({ account: signedOut });
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  const state = store.useAppStore.getState;
  const { preferences, startupHomePrompt: startup } = state();
  const local = homePrompt(preferences, store.agentDraftScope(signedOut), store.homeDraftKey(signedOut));
  local.write('previous');
  preferences.set(store.homeDraftKey(signedIn), 'private');
  const complete = state().bootstrap();
  await state().bootstrap('local');
  startupHomePrompt(preferences, startup).write('replacement');
  await state().syncAccountOnReturn();
  assert.equal(local.read(), 'replacement');
  local.write('newer');
  pending.resolve();
  await complete;
  assert.equal(state().accountStatus.signedIn, false);
  assert.equal(local.read(), 'newer');
  assert.equal(preferences.get(store.homeDraftKey(signedIn)), 'private');
});

test('a superseded startup lookup cannot assign a Home edit to either workspace', async t => {
  const { store, apiUrl, vite } = await storeFixture(t);
  const { startupHomePrompt } = await vite.ssrLoadModule('/src/components/home/homePrompt.ts');
  const original = { ...signedIn, workspaceId: 'one' };
  const current = { ...signedIn, workspaceId: 'two' };
  const peer = Promise.withResolvers<void>();
  let retryProjects = false;
  const pending = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === apiUrl('/account/status')) {
      await pending.promise;
      return Response.json({ account: original });
    }
    if (url === apiUrl('/account/status?refresh=true')) {
      await peer.promise;
      return Response.json({ account: current });
    }
    if (url.startsWith(apiUrl('/projects'))) {
      return retryProjects
        ? Response.json({ projects: [], draftScope: store.agentDraftScope(current) })
        : new Response(null, { status: 503 });
    }
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  const state = store.useAppStore.getState;
  const { preferences } = state();
  preferences.set(store.homeDraftKey(signedOut), 'guest');
  preferences.set(store.homeDraftKey(original), 'original');
  preferences.set(store.homeDraftKey(current), 'current');
  const complete = state().bootstrap();
  await state().bootstrap('local');
  startupHomePrompt(preferences, state().startupHomePrompt).write('unassigned');
  const refresh = state().refreshAccount(true, { skipModels: true, fromOtherTab: true });
  retryProjects = true;
  await state().refreshProjects();
  assert.equal(state().startupDraftScope, store.agentDraftScope(current));
  peer.resolve();
  await refresh;
  pending.resolve();
  await complete;
  assert.equal(state().accountStatus.workspaceId, 'two');
  assert.equal(preferences.get(store.homeDraftKey(original)), 'original');
  assert.equal(preferences.get(store.homeDraftKey(current)), 'current');
  assert.equal(preferences.get(store.homeDraftKey(signedOut)), 'guest');
});

test('late account bootstrap cannot restore telemetry after a local opt-out', async t => {
  const { vite, store, apiUrl } = await storeFixture(t);
  const tracking = await vite.ssrLoadModule('/src/tracking/tracert.ts');
  const textContent = JSON.stringify({
    enabled: true, tracert: { spmA: 99, environment: 'test', endpoint: 'http://127.0.0.1:9/events' },
  });
  Object.assign(document, { getElementById: () => ({ textContent }) });
  tracking.registerTrackingLoader(async () => { throw new Error('SDK disabled in this fixture'); });
  const pending = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith(apiUrl('/account/status'))) {
      await pending.promise;
      return Response.json({ account: signedOut });
    }
    if (url === apiUrl('/settings')) return Response.json({ settings: { telemetryEnabled: init.method !== 'PATCH' } });
    return Response.json({ providers: [], projects: [], agents: [], tasks: [], templates: [], models: [] });
  });
  const state = store.useAppStore.getState;
  const complete = state().bootstrap();
  await state().bootstrap('local');
  assert.equal(state().userSettings.telemetryEnabled, true);
  assert.ok(await state().updateUserSettings({ telemetryEnabled: false }));
  assert.equal(state().userSettings.telemetryEnabled, false);
  pending.resolve();
  await complete;
  assert.equal(tracking.getTrackingRuntimeStatus().configured, true);
  assert.equal(tracking.getTrackingRuntimeStatus().active, false);
});

test('cold CLI sessions retain their own model when automatic discovery is disabled', async t => {
  const { store, useAgentTextModels } = await storeFixture(t);
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  store.useAppStore.setState({
    runtimeConfig: { ...store.useAppStore.getState().runtimeConfig, killSwitches: { localAgentsAutoDetect: false } },
    localAgents: [], userSettings: { defaultAgent: { agentId: 'codex', modelId: 'saved' } },
  });
  function model(agentId: string, selected?: string) {
    function Probe() {
      return useAgentTextModels(agentId, selected, undefined, 'session').selectedModelId;
    }
    return renderToStaticMarkup(React.createElement(Probe));
  }
  assert.equal(model('claude', 'bound-claude'), 'bound-claude');
  assert.equal(model('codex', 'bound-codex'), 'bound-codex');
  assert.equal(model('codex', 'default'), 'saved');
  assert.equal(model('claude'), '');
});
