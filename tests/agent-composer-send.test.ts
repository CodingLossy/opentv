import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import React from 'react';
import { Button } from 'open-design-ui/button';
import { canvasFixture, loadUi, sessionFixture } from './helpers/agent-context-fixture.ts';

type Choice = { agentId: string; modelId: string; reasoning?: string };
const claude = { agentId: 'claude', modelId: 'sonnet', reasoning: 'high' };

async function composer(t: TestContext) {
  const { store, api, vite } = await loadUi(t);
  const { renderAgentPanel } = await vite.ssrLoadModule('/../tests/fixtures/agent-panel.tsx');
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const buttons = t.mock.method(Button as unknown as {
    render(props: { 'data-testid': string; onClick(): void; disabled: boolean }): unknown;
  }, 'render');
  window.requestAnimationFrame = () => 1;
  const localAgents = [
    { id: 'claude', label: 'Claude', installed: true, models: ['sonnet'] },
    { id: 'codex', label: 'Codex', installed: true, auth: 'missing', models: ['next', 'other'] },
  ];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvasFixture() },
    locale: 'en-US', modelsLoaded: true, modelsStatus: 'ready', localAgents,
    allLocalAgents: [...localAgents,
      { id: 'opencode', label: 'OpenCode', installed: true, auth: 'ready', models: ['one', 'default'] },
      { id: 'pi', label: 'Pi', installed: true, auth: 'ready', models: ['one'] },
    ],
    lastAgentSelection: claude, userSettings: { defaultAgent: claude },
    refreshProjectAssets: async () => {}, pushToast: () => {},
    // Seed the input through the composer’s restored draft.
    modal: { kind: 'provider-setup', pendingAction: {
      kind: 'agent-message', delivery: 'turn', projectId: 'p', canvasId: 'a', draft: { content: 'test' },
    } },
  });
  const created: Choice[] = [];
  const sent: Choice[] = [];
  api.createAgentSession = async (_: string, opts: Choice) => {
    created.push(opts);
    return { ...sessionFixture(), ...opts };
  };
  api.startAgentTurn = async (_: string, _id: string, body: Choice) => {
    sent.push(body);
    return {};
  };
  const start = t.mock.method(store.getState(), 'startAgentTurn');
  async function clickSend() {
    const html: string = renderAgentPanel();
    const picker = html.match(/<button[^>]+data-testid="agent-composer-model-picker"[^>]*>/)?.[0];
    assert.ok(picker);
    const send = buttons.mock.calls.findLast(call => call.arguments[0]['data-testid'] === 'agent-composer-send-btn');
    assert.ok(send);
    const [props] = send.arguments;
    assert.equal(props.disabled, false);
    props.onClick();
    await start.mock.calls.at(-1)!.result;
    return [picker.match(/data-agent="([^"]+)"/)?.[1], picker.match(/data-value="([^"]+)"/)?.[1]];
  }
  return { store, api, created, sent, clickSend, renderAgentPanel };
}

for (const first of ['Home', 'Settings']) {
  test(`failed Settings save keeps the Home destination when ${first} responds first`, async t => {
    const { store, api, created, sent, clickSend } = await composer(t);
    const home = Promise.withResolvers<void>();
    const settings = Promise.withResolvers<void>();
    api.updateSettings = async ({ defaultAgent }: { defaultAgent: Choice }) => {
      if (defaultAgent.modelId === 'next') {
        await home.promise;
        return { defaultAgent };
      }
      await settings.promise;
      throw new Error('save failed');
    };
    const choice = { agentId: 'codex', modelId: 'next' };
    const saving = store.getState().rememberAgentSelection(choice);
    const failing = store.getState().setDefaultAgent('codex', 'other');
    if (first === 'Home') {
      home.resolve();
      await saving;
    }
    settings.resolve();
    await failing;
    home.resolve();
    await saving;
    const screen = await clickSend();
    const request = ({ agentId, modelId }: Choice) => [agentId, modelId];
    assert.deepEqual({ screen, created: created.map(request), sent: sent.map(request) }, {
      screen: ['codex', 'next'], created: [screen], sent: [screen],
    });
    assert.deepEqual(store.getState().userSettings.defaultAgent, choice);
  });
}

test('Send uses the visible Home choice while its save is pending', async t => {
  const { store, api, created, sent, clickSend } = await composer(t);
  const home = Promise.withResolvers<void>();
  const choice = { agentId: 'codex', modelId: 'next' };
  api.updateSettings = async () => {
    await home.promise;
    return { defaultAgent: choice };
  };
  const saving = store.getState().rememberAgentSelection(choice);
  const screen = await clickSend();
  home.resolve();
  await saving;
  assert.deepEqual(screen, ['codex', 'next']);
  assert.deepEqual([...created, ...sent].map(r => [r.agentId, r.modelId]), [screen, screen]);
});

for (const agentId of ['opencode', 'pi']) {
  test(`${agentId} does not inherit Claude reasoning on launch or follow-up`, async t => {
    const { store, created, sent, clickSend } = await composer(t);
    await store.getState().startAgentTurn('p', undefined, { canvasId: 'a', content: 'first' },
      { launchAgentId: agentId, implicitModelId: 'one' });
    await clickSend();
    assert.deepEqual([...created, ...sent].map(r => [r.agentId, r.reasoning]),
      Array(3).fill([agentId, undefined]));
  });
}

test('OpenCode keeps Default for the second message', async t => {
  const { store, sent, clickSend } = await composer(t);
  await store.getState().startAgentTurn('p', undefined, { canvasId: 'a', content: 'first' },
    { launchAgentId: 'opencode', implicitModelId: 'default' });
  const screen = await clickSend();
  assert.deepEqual({ screen, models: sent.map(r => r.modelId) },
    { screen: ['opencode', 'default'], models: ['default', 'default'] });
});

test('Claude authentication recovery offers ready chat Agents', async t => {
  const { store, renderAgentPanel } = await composer(t);
  store.setState({ sessions: { p: [{
    ...sessionFixture(), ...claude, error: 'Sign in', errorCode: 'AUTH_ERROR',
    messages: [{ id: 'm', role: 'user', content: 'test' }],
  }] } });
  const html: string = renderAgentPanel();
  assert.ok(html.includes('Use OpenCode'));
  assert.ok(!html.includes('Use Codex'));
});

test('an empty refreshed CLI catalog clears the picker and blocks the stale turn', async t => {
  const { store, sent, renderAgentPanel } = await composer(t);
  store.setState({
    allLocalAgents: [{ id: 'codex', label: 'Codex', installed: true, models: [] }],
    sessions: { p: [sessionFixture('s', 'a', 'quick')] },
  });
  const html: string = renderAgentPanel();
  const picker = html.match(/<button[^>]+data-testid="agent-composer-model-picker"[^>]*>/)?.[0];
  assert.ok(picker?.includes('data-value=""'));
  await store.getState().startAgentTurn('p', 's', { canvasId: 'a', content: 'test' });
  assert.deepEqual(sent, []);
});

test('a cold CLI session resolves Default to the saved model for display and send', async t => {
  const { store, sent, clickSend } = await composer(t);
  store.setState({
    allLocalAgents: [], localAgents: [],
    runtimeConfig: { ...store.getState().runtimeConfig, killSwitches: { localAgentsAutoDetect: false } },
    sessions: { p: [{ ...sessionFixture(), agentId: 'claude', modelId: 'default' }] },
  });
  assert.deepEqual(await clickSend(), ['claude', 'sonnet']);
  assert.deepEqual(sent.map(turn => turn.modelId), ['sonnet']);
});

for (const fallback of ['saved', 'first listed']) {
  test(`a refreshed CLI catalog cannot replace the chat model with the ${fallback} model`, async t => {
    const { store, created, sent, clickSend } = await composer(t);
    store.setState({
      lastAgentSelection: fallback === 'saved' ? { agentId: 'codex', modelId: 'other' } : claude,
      sessions: { p: [sessionFixture('s', 'a', 'quick')] },
    });
    const screen = await clickSend();
    assert.deepEqual({ screen, created, sent: sent.map(r => [r.agentId, r.modelId]) }, {
      screen: ['codex', 'quick'], created: [], sent: [['codex', 'quick']],
    });
  });
}

test('a new chat does not treat a stale saved model as a session binding', async t => {
  const { store, created, sent, clickSend } = await composer(t);
  store.setState({ lastAgentSelection: { agentId: 'codex', modelId: 'quick' } });
  const screen = await clickSend();
  assert.deepEqual(screen, ['codex', 'next']);
  assert.deepEqual([...created, ...sent].map(r => [r.agentId, r.modelId]), [screen, screen]);
});
