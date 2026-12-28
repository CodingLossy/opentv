import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

function node(id: string, x = 0): CanvasNode {
  return { id, type: 'image', position: { x, y: 0 }, data: { nodeType: 'image', label: id, status: 'idle' } };
}

for (const source of ['save', 'draft']) for (const action of ['undo', 'redo'] as const) {
  test(`${source} conflict recovery ${action} preserves later remote edits through save and reopen`, async t => {
    const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
    const base: CanvasDocument = {
      projectId: 'p', id: 'a', name: 'Scene', revision: 'one', createdAt: '', updatedAt: '',
      nodes: [node('local'), node('moved'), node('deleted')], edges: [],
    };
    const current = { ...base, revision: 'two', name: 'Renamed', nodes: [...base.nodes, node('existing')] };
    let disk = structuredClone(current);
    let writes = 0;
    api.getCanvas = async () => structuredClone(disk);
    api.updateProject = async () => {};
    api.saveCanvas = async (_: string, doc: CanvasDocument) => {
      if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
      disk = { ...structuredClone(doc), revision: String(++writes) };
      return structuredClone(disk);
    };
    useAppStore.setState({
      activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': source === 'draft' ? current : base },
      accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
      loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
    });
    const state = useAppStore.getState();
    const nodes = [node('local', 10), ...base.nodes.slice(1)];
    if (source === 'draft') {
      const draft = { base, canvas: { ...base, nodes }, past: [base], future: [] };
      assert.ok(state.restoreCanvasDraft(['local', '/films', 'p', 'a', 'writer'], draft, current));
    } else {
      state.setNodes(nodes, true, true);
    }
    assert.ok(await canvasSaves.flushAll());
    assert.equal(disk.name, 'Renamed');
    assert.deepEqual(disk.nodes, [...nodes, node('existing')]);
    if (action === 'redo') {
      state.undo();
      assert.ok(await canvasSaves.flushAll());
      assert.deepEqual(disk.nodes, current.nodes);
    }

    const remote = [node('moved', 20), node('existing', 30), node('added')];
    disk = {
      ...disk, revision: 'remote', name: 'Latest', nodes: [disk.nodes[0], ...remote],
      edges: [{ id: 'link', source: 'moved', target: 'added' }],
      groups: [{ id: 'frame', name: 'Frame', color: '#112233', nodeIds: ['moved', 'added'] }],
    };
    state.handleAppEvent({ type: 'canvas:updated', projectId: 'p', canvasId: 'a', payload: { canvas: structuredClone(disk) } });
    assert.deepEqual(state.getActiveCanvas(), disk);
    const expected = { ...disk, nodes: [node('local', action === 'undo' ? 0 : 10), ...remote] };
    function check(doc: CanvasDocument) {
      assert.deepEqual(doc.nodes, expected.nodes);
      assert.deepEqual(doc.edges, expected.edges);
      assert.deepEqual(doc.groups, expected.groups);
      assert.equal(doc.name, expected.name);
    }
    state[action]();
    assert.ok(await canvasSaves.flushAll());
    assert.notEqual(disk.revision, 'remote');
    check(disk);
    assert.ok((await state.openCanvas('p', 'a')).ok);
    check(state.getActiveCanvas());
  });
}

test('queued Undo preserves remote notes across a delayed save and repeated conflicts', async t => {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  let disk: CanvasDocument = {
    projectId: 'p', id: 'a', name: 'Scene', revision: 'one', createdAt: '', updatedAt: '',
    nodes: [node('local')], edges: [],
  };
  const response = Promise.withResolvers<void>();
  let delay = false;
  let writes = 0;
  api.getCanvas = async () => structuredClone(disk);
  api.updateProject = async () => {};
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
    disk = { ...structuredClone(doc), revision: String(++writes) };
    const saved = structuredClone(disk);
    if (delay) await response.promise;
    return saved;
  };
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': disk },
    loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
  });
  const state = useAppStore.getState();
  for (const x of [10, 20]) {
    state.setNodes([node('local', x)], true, true);
    assert.ok(await canvasSaves.flushAll());
  }
  const notes = ['first', 'second'].map((id): CanvasNode => ({
    ...node(id), type: 'text', data: { nodeType: 'text', label: id, status: 'idle' },
  }));
  delay = true;
  state.undo();
  const saving = canvasSaves.flushAll();
  assert.deepEqual(disk.nodes, [node('local', 10)]);
  state.undo();
  disk = { ...disk, revision: 'remote1', nodes: [...disk.nodes, notes[0]] };
  response.resolve();
  assert.ok(await saving);
  assert.deepEqual(disk.nodes, [node('local'), notes[0]]);

  disk = { ...disk, revision: 'remote2', nodes: [...disk.nodes, notes[1]] };
  state.handleAppEvent({ type: 'canvas:updated', projectId: 'p', canvasId: 'a', payload: { canvas: structuredClone(disk) } });
  assert.deepEqual(state.getActiveCanvas(), disk);
  for (const name of ['Third', 'Fourth']) {
    state.undo();
    assert.ok(await canvasSaves.flushAll());
    assert.deepEqual(disk.nodes, [node('local', 10), ...notes]);
    state.redo();
    disk = { ...disk, revision: name, name };
    assert.ok(await canvasSaves.flushAll());
    assert.equal(disk.name, name);
    assert.deepEqual(disk.nodes, [node('local'), ...notes]);
  }
  assert.ok((await state.openCanvas('p', 'a')).ok);
  assert.deepEqual(state.getActiveCanvas().nodes, [node('local'), ...notes]);
});
