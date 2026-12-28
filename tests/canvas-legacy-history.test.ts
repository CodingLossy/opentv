import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCanvasStore } from './helpers/canvas-store.ts';
import { decodeDraft, type DraftKey } from '../shared/canvas-drafts.ts';
import type { CanvasDocument } from '../shared/types.ts';

const key: DraftKey = ['local', '/films', 'p', 'a', 'writer'];
const node = (id: string, x = 0) => ({ id, type: 'text', data: {}, position: { x, y: 0 } });
const saved = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [node('move'), node('delete')], edges: [] };
const edited = { ...saved, name: 'Edited', nodes: [...saved.nodes, node('local')] };
const snapshot = ({ name, nodes, edges }: typeof saved) => ({ fields: { name }, nodes, edges });

for (const undo of [true, false]) for (const ambiguous of [false, true]) {
  test(`legacy recovery ${undo ? 'Undo' : 'Redo'} ${ambiguous ? 'behind a graph edit ' : ''}keeps newer saved changes after reopening`, async t => {
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const canvas = undo ? edited : saved;
    const target = undo ? saved : edited;
    const steps = ambiguous ? [{ nodes: target.nodes, edges: [] }, snapshot({ ...saved, name: 'Unknown' })] : [snapshot(target)];
    const draft = decodeDraft(key, JSON.stringify({
      base: target, canvas, past: undo ? steps.reverse() : [], future: undo ? [] : steps,
    }));
    assert.ok(draft);
    useAppStore.setState({
      activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': target },
      accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
      refreshCanvasMediaHealth: async () => {}, loadSessions: async () => {},
    });
    const state = useAppStore.getState();
    let disk = target;
    api.saveCanvas = async (_: string, doc: CanvasDocument) => (disk = JSON.parse(JSON.stringify(doc)));
    api.getCanvas = async () => structuredClone(disk);
    api.updateProject = async () => {};
    assert.ok(state.restoreCanvasDraft(key, draft, target));
    assert.ok(await canvasSaves.flushAll());
    assert.deepEqual(disk.nodes, canvas.nodes);
    assert.equal(disk.name, canvas.name);
    for (const reverse of [undo, !undo]) {
      const remote = [node('move', reverse === undo ? 90 : 100), node('added')];
      disk = { ...disk, revision: reverse === undo ? 'two' : 'three', nodes: [...remote, ...disk.nodes.filter(n => n.id === 'local')] };
      assert.ok((await state.openCanvas('p', 'a')).ok);
      if (reverse) state.undo();
      else state.redo();
      assert.ok(await canvasSaves.flushAll());
      assert.ok((await state.openCanvas('p', 'a')).ok);
      const live = state.getActiveCanvas();
      assert.deepEqual(live.nodes, reverse ? remote : [...remote, node('local')]);
      assert.equal(live.name, ambiguous ? canvas.name : reverse ? saved.name : edited.name);
      if (reverse === undo) assert.equal(undo ? useAppStore.getState().canUndo : useAppStore.getState().canRedo, false);
    }
  });
}

test('a recorded recovery base takes precedence over the draft and damaged comparisons stop replay', async t => {
  const { server } = await loadCanvasStore(t);
  const { replayHistory } = await server.ssrLoadModule('/src/store/reconcileCanvas.ts');
  const { recoverDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const canvas = { ...edited, nodes: [...edited.nodes, node('new')] };
  const entry = { ...snapshot(saved), recoveryBase: snapshot(edited) };
  const damaged = { ...entry, recoveryBase: { nodes: null } };
  const result = recoverDraft({ canvas, past: [damaged, entry], future: [damaged] }, saved);
  assert.deepEqual(result.canvas, canvas);
  assert.deepEqual(result.past, [entry]);
  assert.deepEqual(result.future, []);
  assert.deepEqual(replayHistory(canvas, result.past[0]).edit.nodes, [...saved.nodes, node('new')]);
});
