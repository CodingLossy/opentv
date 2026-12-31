import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

test('Fal hints wait for the latest media check without losing run diagnostics', async t => {
  const { store, api, vite } = await loadUi(t);
  const { FalReferenceHint } = await vite.ssrLoadModule('/src/components/canvas/FalReferenceHint.tsx');
  t.mock.method(React, 'useSyncExternalStore', (_subscribe: unknown, read: () => unknown) => read());
  const model = { id: 'fal:fixture/flux', providerId: 'fal', providerKind: 'fal', modality: 'image', categories: ['IMAGE-TO-IMAGE'] };
  const assets = ['Ada', 'Bo', 'Style'].map(name => ({
    id: name, projectId: 'p', name, kind: 'image', relativePath: 'assets/' + name + '.png',
  }));
  const entities = assets.slice(0, 2).map(({ name, relativePath }) => ({
    id: name, name, kind: 'character', refAssetPath: relativePath,
  }));
  const shot = { id: 'shot', type: 'image', position: { x: 300, y: 0 },
    data: { label: 'Shot', nodeType: 'image', status: 'idle', model: model.id, providerId: 'fal', mode: 'text-to-image' } };
  const style = { ...shot, id: 'style', data: { ...shot.data, status: 'completed', outputAssets: [assets[2]] } };
  const previous = { 'image:assets/other.png': { kind: 'image', relativePath: 'assets/other.png', reason: 'missing' } };
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', projects: [{ id: 'p', entities }], projectAssets: { p: assets },
    canvases: { 'p:a': { ...canvasFixture(), nodes: [shot, style] } }, canvasMediaHealth: { 'p:a': previous },
    providers: [{ id: 'fal', kind: 'fal', enabled: true, hasApiKey: true }], models: [model], modelsLoaded: true,
    modelsStatus: 'ready', locale: 'en-US', saveActiveCanvas: async () => {},
  });
  const state = store.getState;
  const hint = () => renderToStaticMarkup(React.createElement(FalReferenceHint, {
    node: state().getActiveCanvas().nodes[0], model,
  }));
  const lock = Promise.withResolvers<object>();
  const added = Promise.withResolvers<object>();
  api.checkCanvasMediaHealth = () => lock.promise;
  await state().updateCanvasConsistencyLock({ locked: true, characterIds: ['Ada', 'Bo'] });
  assert.equal(hint(), '');
  state().connectNodes('style', 'shot', 'out_image', 'ref_image');
  assert.equal(state().getActiveCanvas().edges.length, 1);
  assert.equal(hint(), '');
  api.checkCanvasMediaHealth = () => added.promise;
  state().updateNode('shot', { inputAssets: [assets[1]] });
  added.reject(new Error('offline'));
  await new Promise<void>(resolve => setImmediate(resolve));
  lock.resolve({ mediaHealth: {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(hint(), '');
  assert.equal(state().canvasMediaHealth['p:a'], previous);

  api.checkCanvasMediaHealth = async () => ({ mediaHealth: {} });
  await state().refreshCanvasMediaHealth('p', 'a');
  assert.match(hint(), /Style.*Bo.*Ada/);
  api.checkCanvasMediaHealth = async () => { throw new Error('offline'); };
  state().updateNode('shot', { inputAssets: [] });
  assert.equal(hint(), '');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(hint(), '');
});
