import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

test('coalesced 1K -> 2K -> 1K image resolution revert before autosave stays current after reopen and Run Stale Nodes', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { nodes } = await read();
  nodes[0].data.resolution = '1K';
  await f.store.updateCanvas(projectId, canvasId, { nodes });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const original = await read();
  assert.equal(f.keys().length, 1);
  assert.equal(original.nodes[0].data.resolution, '1K');
  assert.equal(original.nodes[0].data.status, 'completed');
  assert.equal(original.nodes[0].data.takeHistory?.length, 1);
  assert.ok(original.nodes[0].data.takeHistory?.[0].inputFingerprint);

  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const headers = { 'content-type': 'application/json' };
  const send = globalThis.fetch;
  let putCount = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input !== url) return send(input, init);
    if (init?.method === 'PUT') putCount += 1;
    return f.app.request(url, init);
  });

  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId,
    activeCanvasId: canvasId,
    canvases: { [key]: original },
    pushToast: () => {},
    runWorkflow: async (scope: { nodeIds: string[] }) => {
      const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
      assert.equal(result.status, 200, await result.text());
    },
  });

  const state = useAppStore.getState();
  // Both edits coalesce into a single autosave PUT before flush.
  state.updateNode(nodeId, { resolution: '2K' }, true, true);
  state.updateNode(nodeId, { resolution: '1K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  assert.equal(putCount, 1);

  // Reopen the canvas from the server and run stale nodes.
  const reopenedResponse = await f.app.request(url);
  assert.equal(reopenedResponse.status, 200);
  const { canvas: reopened } = await reopenedResponse.json();
  assert.equal(reopened.nodes[0].data.resolution, '1K');
  assert.equal(reopened.nodes[0].data.stale, false);
  assert.equal(reopened.nodes[0].data.staleReason, undefined);
  assert.equal(reopened.nodes[0].data.staleSince, undefined);

  useAppStore.setState({ canvases: { [key]: reopened } });
  await useAppStore.getState().runStaleNodes();

  const afterRun = await read();
  assert.equal(f.keys().length, 1);
  assert.equal(afterRun.nodes[0].data.takeHistory?.length, 1);
});

test('leaving resolution at 2K or editing an upstream input keeps the image stale for Run Stale Nodes', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { nodes } = await read();
  nodes[0].data.resolution = '1K';
  nodes.push({
    id: 'text',
    type: 'text',
    position: { x: 0, y: 0 },
    data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes,
    edges: [{ id: 'link', source: 'text', target: nodeId }],
  });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const original = await read();
  assert.equal(f.keys().length, 1);

  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const headers = { 'content-type': 'application/json' };
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) =>
    input === url ? f.app.request(url, init) : send(input, init));

  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId,
    activeCanvasId: canvasId,
    canvases: { [key]: original },
    pushToast: () => {},
    runWorkflow: async (scope: { nodeIds: string[] }) => {
      const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
      assert.equal(result.status, 200, await result.text());
    },
  });

  const state = useAppStore.getState();
  // Leaving resolution at 2K must stay stale and regenerate on Run Stale Nodes.
  state.updateNode(nodeId, { resolution: '2K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const leftAt2K = await read();
  assert.equal(leftAt2K.nodes[0].data.resolution, '2K');
  assert.equal(leftAt2K.nodes[0].data.stale, true);

  // Reverting resolution after a prior save also clears stale when inputs match.
  state.updateNode(nodeId, { resolution: '1K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const revertedAfterSave = await read();
  assert.equal(revertedAfterSave.nodes[0].data.stale, false);

  // Editing an upstream input must keep the image stale even when resolution is 1K.
  state.updateNode('text', { prompt: 'upstream changed' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const upstreamEdited = await read();
  assert.equal(upstreamEdited.nodes[0].data.stale, true);

  useAppStore.setState({ canvases: { [key]: upstreamEdited } });
  await useAppStore.getState().runStaleNodes();
  assert.equal(f.keys().length, 2);
  assert.equal((await read()).nodes[0].data.takeHistory?.length, 2);
});

test('reverting multiple edits in a different order clears stale only once all edits match', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { nodes } = await read();
  nodes[0].data.resolution = '1K';
  await f.store.updateCanvas(projectId, canvasId, { nodes });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const original = await read();

  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) =>
    input === url ? f.app.request(url, init) : send(input, init));

  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId,
    activeCanvasId: canvasId,
    canvases: { [key]: original },
    pushToast: () => {},
  });

  const state = useAppStore.getState();
  state.updateNode(nodeId, { prompt: 'edited', resolution: '2K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  assert.equal((await read()).nodes[0].data.stale, true);

  // Revert resolution first; prompt is still edited so node must stay stale.
  state.updateNode(nodeId, { resolution: '1K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  assert.equal((await read()).nodes[0].data.stale, true);

  // Revert prompt last; all inputs now match the selected take so stale clears.
  state.updateNode(nodeId, { prompt: 'original' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const restored = await read();
  assert.equal(restored.nodes[0].data.stale, false);
  assert.equal(restored.nodes[0].data.staleReason, undefined);
  assert.equal(restored.nodes[0].data.staleSince, undefined);
});

test('downstream completed video stays stale while upstream image is at 2K and clears when upstream reverts to 1K', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { nodes } = await read();
  nodes[0].data.resolution = '1K';
  nodes.push({
    id: 'downstream',
    type: 'video',
    position: { x: 400, y: 0 },
    data: {
      label: 'Downstream',
      status: 'idle',
      nodeType: 'video',
      model: 'opendesign:magi-2',
      providerId: 'opendesign-account',
      prompt: 'downstream',
      mode: 'image-to-video',
      durationSec: 5,
      resolution: '720p',
      batchCount: 1,
    },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes,
    edges: [{ id: 'img-link', source: nodeId, target: 'downstream' }],
  });

  // Generate upstream then downstream so both have completed takes with matching fingerprints.
  const upRun = await f.submit();
  assert.equal(upRun.status, 200, await upRun.text());
  const downRun = await f.app.request(url + '/nodes/downstream/run?wait=1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(downRun.status, 200, await downRun.text());
  const original = await read();
  assert.equal(original.nodes[0].data.status, 'completed');
  assert.equal(original.nodes[1].data.status, 'completed');

  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) =>
    input === url ? f.app.request(url, init) : send(input, init));

  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId,
    activeCanvasId: canvasId,
    canvases: { [key]: original },
    pushToast: () => {},
  });

  const state = useAppStore.getState();
  // Leaving upstream at 2K must keep BOTH upstream and downstream stale even though upstream outputAssets did not change yet.
  state.updateNode(nodeId, { resolution: '2K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const at2K = await read();
  assert.equal(at2K.nodes[0].data.stale, true);
  assert.equal(at2K.nodes[1].data.stale, true);

  // Reverting upstream back to 1K clears both upstream and downstream.
  state.updateNode(nodeId, { resolution: '1K' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const reverted = await read();
  assert.equal(reverted.nodes[0].data.stale, false);
  assert.equal(reverted.nodes[1].data.stale, false);
});

test('upstream text change through an idle manual storyboard preserves stale after reopen and generates BLUE on Run Stale Nodes', async t => {
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const { nodes } = await read();
  nodes.push(
    {
      id: 'text',
      type: 'text',
      position: { x: 0, y: 0 },
      data: { nodeType: 'text', label: 'Color', status: 'idle', prompt: 'RED' },
    },
    {
      id: 'storyboard',
      type: 'script',
      position: { x: 200, y: 0 },
      data: {
        nodeType: 'script',
        label: 'Storyboard',
        status: 'idle',
        mode: 'manual',
        storyIdea: '',
        scriptShots: [{ id: 's1', index: 1, title: 'Shot 1', durationSec: 5, scene: 'Scene', visualPrompt: 'Scene', dialogue: '' }],
      },
    },
  );
  await f.store.updateCanvas(projectId, canvasId, {
    nodes,
    edges: [
      { id: 'text-to-sb', source: 'text', target: 'storyboard' },
      { id: 'sb-to-img', source: 'storyboard', target: nodeId },
    ],
  });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const original = await read();
  assert.equal(f.keys().length, 1);
  assert.match(original.nodes[0].data.takeHistory?.[0].prompt ?? '', /\bRED\b/);

  const { useAppStore, canvasSaves } = await loadCanvasStore(t);
  const headers = { 'content-type': 'application/json' };
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) =>
    input === url ? f.app.request(url, init) : send(input, init));

  const key = projectId + ':' + canvasId;
  useAppStore.setState({
    activeProjectId: projectId,
    activeCanvasId: canvasId,
    canvases: { [key]: original },
    pushToast: () => {},
    runWorkflow: async (scope: { nodeIds: string[] }) => {
      const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
      assert.equal(result.status, 200, await result.text());
    },
  });

  const state = useAppStore.getState();
  state.updateNode('text', { prompt: 'BLUE' }, true, true);
  assert.ok(await canvasSaves.flushAll());

  const reopenedResponse = await f.app.request(url);
  assert.equal(reopenedResponse.status, 200);
  const { canvas: reopened } = await reopenedResponse.json();
  assert.equal(reopened.nodes[0].data.stale, true);

  useAppStore.setState({ canvases: { [key]: reopened } });
  await useAppStore.getState().runStaleNodes();

  const afterRun = await read();
  assert.equal(f.keys().length, 2);
  assert.equal(afterRun.nodes[0].data.takeHistory?.length, 2);
  assert.match(afterRun.nodes[0].data.takeHistory?.[1].prompt ?? '', /\bBLUE\b/);
  assert.equal(afterRun.nodes[0].data.stale, false);

  // Reverting an unrun edit back to BLUE before save clears stale without generating a third take.
  useAppStore.setState({ canvases: { [key]: afterRun } });
  useAppStore.getState().updateNode('text', { prompt: 'GREEN' }, true, true);
  useAppStore.getState().updateNode('text', { prompt: 'BLUE' }, true, true);
  assert.ok(await canvasSaves.flushAll());
  const reverted = await read();
  assert.equal(reverted.nodes[0].data.stale, false);
  useAppStore.setState({ canvases: { [key]: reverted } });
  await useAppStore.getState().runStaleNodes();
  assert.equal(f.keys().length, 2);
});
