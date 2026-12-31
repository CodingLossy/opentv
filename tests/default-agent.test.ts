import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import type { UserSettingsConfig } from '../shared/types.ts';
import { normalizeDefaultAgent } from '../server/providers/user-settings.ts';
import { storeFixture } from './fixtures/account-store.ts';
import { canvasFixture, loadUi, sessionFixture } from './helpers/agent-context-fixture.ts';

const key = 'opentv.agent.lastSelection.v1';

test('Settings waits for confirmation and remembers the server fallback without claiming success', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const { setDefaultAgent } = useAppStore.getState();
  const pending = Promise.withResolvers<void>();
  api.updateSettings = async ({ defaultAgent }: UserSettingsConfig) => {
    await pending.promise;
    return { defaultAgent: normalizeDefaultAgent(defaultAgent) };
  };
  const saving = setDefaultAgent('opencode', 'other', 'high');
  assert.equal(storage.has(key), false);
  assert.equal(useAppStore.getState().lastAgentSelection, null);
  pending.resolve();
  assert.equal(await saving, false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, { agentId: 'opentv-native' });
  assert.deepEqual(JSON.parse(storage.get(key)!), { agentId: 'opentv-native' });
});

test('Settings accepts canonical aliases and keeps the last confirmed choice on failure', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const { setDefaultAgent } = useAppStore.getState();
  api.updateSettings = async ({ defaultAgent }: UserSettingsConfig) => ({ defaultAgent: normalizeDefaultAgent(defaultAgent) });
  assert.equal(await setDefaultAgent('deepseek-harness', 'model', 'high'), true);
  const confirmed = { agentId: 'dsh', modelId: 'model', reasoning: 'high' };
  api.updateSettings = async () => { throw new Error('save failed'); };
  assert.equal(await setDefaultAgent('codex'), false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, confirmed);
  assert.deepEqual(JSON.parse(storage.get(key)!), confirmed);
});

test('old local selections cannot override chat defaults with unsupported Agents', async t => {
  const { vite } = await storeFixture(t);
  const { normalizeRememberedSelection } = await vite.ssrLoadModule('/src/utils/agentSelectionMemory.ts');
  assert.equal(normalizeRememberedSelection({ agentId: 'opencode', modelId: 'obsolete' }), null);
  assert.deepEqual(normalizeRememberedSelection({ agentId: 'antigravity', modelId: 'ok' }),
    { agentId: 'agy', modelId: 'ok' });
});

test('Settings remembers a server-adjusted model without confirming the requested one', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const confirmed = { agentId: 'codex', modelId: 'available' };
  api.updateSettings = async () => ({ defaultAgent: confirmed });
  assert.equal(await useAppStore.getState().setDefaultAgent('codex', 'unavailable', 'high'), false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, confirmed);
  assert.deepEqual(JSON.parse(storage.get(key)!), confirmed);
});

test('a late Settings response cannot confirm or replace a newer home selection', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const pending = Promise.withResolvers<void>();
  api.updateSettings = async ({ defaultAgent }: UserSettingsConfig) => {
    if (defaultAgent?.agentId === 'codex') await pending.promise;
    return { defaultAgent };
  };
  const { setDefaultAgent, rememberAgentSelection } = useAppStore.getState();
  const saving = setDefaultAgent('codex');
  const newer = { agentId: 'agy', modelId: 'new' };
  await rememberAgentSelection(newer);
  pending.resolve();
  const confirmed = await saving;
  assert.deepEqual(useAppStore.getState().userSettings.defaultAgent, newer);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, newer);
  assert.deepEqual(JSON.parse(storage.get(key)!), newer);
  assert.equal(confirmed, false);
});

test('the restored chat picker matches the next turn before and after an explicit switch', async t => {
  const { store, api, vite } = await loadUi(t);
  const { renderAgentPanel } = await vite.ssrLoadModule('/../tests/fixtures/agent-panel.tsx');
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const { AgentModelPicker } = await vite.ssrLoadModule('/src/components/agent/AgentModelPicker.tsx');
  const pickerRender = t.mock.method(AgentModelPicker, 'type');
  const codex = { id: 'codex', label: 'Codex', installed: true, models: ['next'] };
  store.setState({
    locale: 'en-US', modelsLoaded: true, modelsStatus: 'ready', activeProjectId: 'p', activeCanvasId: 'a', localAgents: [codex],
    canvases: { 'p:a': canvasFixture() }, refreshProjectAssets: async () => {},
  });
  api.updateAgentSession = async (_: string, _sid: string, patch: object) => ({ ...sessionFixture(), ...patch });
  async function check(agent: { id: string; label: string }, modelId: string) {
    const html: string = renderAgentPanel();
    const picker = html.match(/<button[^>]+data-testid="agent-composer-model-picker"[^>]*>/)?.[0];
    assert.ok(picker);
    let sent: { agentId: string; modelId: string } | undefined;
    api.startAgentTurn = async (_: string, _sid: string, body: { agentId: string; modelId: string }) => {
      sent = { agentId: body.agentId, modelId: body.modelId };
      return {};
    };
    await store.getState().startAgentTurn('p', 's', { canvasId: 'a', content: 'test' });
    assert.deepEqual(sent, { agentId: agent.id, modelId });
    assert.ok(picker.includes(`data-agent="${agent.id}"`));
    assert.ok(picker.includes(`data-value="${modelId}"`));
    const notice = agent.id === 'custom-offline' ? ' · This Agent can no longer be selected' : '';
    assert.equal(picker.match(/title="([^"]+)"/)?.[1], agent.label + ' · ' + modelId + notice);
  }
  for (const [id, label] of [['opencode', 'OpenCode'], ['pi', 'Pi'], ['trae-cli', 'Trae CLI'], ['custom-test', 'Custom']]) {
    await t.test(label, async () => {
      const agent = { id, label, installed: true, isCustom: id === 'custom-test', models: ['saved'] };
      store.setState({
        allLocalAgents: [codex, agent], sessions: { p: [{ ...sessionFixture(), agentId: id, modelId: 'saved' }] },
      });
      assert.deepEqual(normalizeDefaultAgent({ agentId: id, modelId: 'saved' }), { agentId: 'opentv-native' });
      await check(agent, 'saved');
      await store.getState().updateAgentSession('p', 's', { agentId: 'codex', modelId: 'next' });
      await check(codex, 'next');
      const [props] = pickerRender.mock.calls.at(-1)!.arguments;
      await props.onSelect({ agentId: id, modelId: 'saved' });
      await check(agent, 'saved');
      assert.equal(store.getState().lastAgentSelection, null);
    });
  }
  await t.test('missing discovery record', async () => {
    const id = 'custom-offline';
    store.setState({
      allLocalAgents: [], sessions: { p: [{ ...sessionFixture(), agentId: id, modelId: 'saved' }] },
    });
    await check({ id, label: id }, 'saved');
  });
});

test('Home can launch a discovered Agent without replacing the saved default', async t => {
  const { store, api } = await loadUi(t);
  const choice = { agentId: 'opencode', modelId: 'local/model', reasoning: 'high' };
  const saved = { agentId: 'codex', modelId: 'other' };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    allLocalAgents: [{ id: choice.agentId, installed: true, models: [choice.modelId] }],
    lastAgentSelection: saved, userSettings: { defaultAgent: saved },
    refreshProjectAssets: async () => {},
  });
  api.createAgentSession = async (_: string, opts: object) => ({ ...sessionFixture(), ...opts });
  let sent;
  api.startAgentTurn = async (_: string, _sid: string, { agentId, modelId, reasoning }: typeof choice) => {
    sent = { agentId, modelId, reasoning };
    return {};
  };
  await store.getState().startAgentTurn('p', undefined, {
    ...choice, canvasId: 'a', content: 'test',
  }, { launchAgentId: choice.agentId, implicitModelId: choice.modelId });
  assert.deepEqual(sent, choice);
  assert.deepEqual(store.getState().userSettings.defaultAgent, saved);
  assert.deepEqual(store.getState().lastAgentSelection, saved);
});
