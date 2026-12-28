import type { StoreApi } from 'zustand';
import { normalizeGroups } from '@shared/canvas-groups';
import type { CanvasDocument, CanvasNode } from '@shared/types';
import type { AppState, CanvasHistorySnapshot } from './useAppStore';

export function recordGridSplit(store: StoreApi<AppState>, key: string, created: CanvasNode[]) {
  const state = store.getState();
  const canvas = state.canvases[key];
  const ids = new Set(created.map(node => node.id));
  if (!canvas || !canvas.nodes.some(node => ids.has(node.id))) return;

  // SSE may expose the tiles before the POST resolves. A drag snapshot or
  // conflict recovery entry taken in that interval must not resurrect them.
  function withoutTiles(snapshot: CanvasHistorySnapshot): CanvasHistorySnapshot {
    if (!snapshot.nodes.some(node => ids.has(node.id))) return snapshot;
    const nodes = snapshot.nodes.filter(node => !ids.has(node.id));
    const edges = snapshot.edges.filter(edge => !ids.has(edge.source) && !ids.has(edge.target));
    return { ...snapshot, nodes, edges, groups: normalizeGroups(snapshot.groups, nodes) };
  }

  const past = state.historyPast[key] ?? [];
  const previous = splitEntry([...ids]);
  store.setState({
    historyPast: { ...state.historyPast, [key]: [...past.slice(-49).map(withoutTiles), previous] },
    historyFuture: { ...state.historyFuture, [key]: [] },
    canUndo: true, canRedo: false,
  });
}

function splitEntry(gridSplit: string[]): CanvasHistorySnapshot {
  return { gridSplit, nodes: [], edges: [] };
}

// Undo owns only these tiles. Capture their live state so redo can replay
// exactly what was removed without rewinding another editor's changes.
export function restoreGridSplit(current: CanvasDocument, entry: CanvasHistorySnapshot, ids: string[], undo: boolean) {
  const tiles = new Set(ids);
  if (undo) {
    const nodes = current.nodes.filter(n => !tiles.has(n.id));
    const touchesTile = (e: CanvasDocument['edges'][number]) => tiles.has(e.source) || tiles.has(e.target);
    const target: CanvasHistorySnapshot = {
      nodes, edges: current.edges.filter(e => !touchesTile(e)), groups: normalizeGroups(current.groups, nodes),
    };
    const inverse = structuredClone({
      gridSplit: ids, nodes: current.nodes.filter(n => tiles.has(n.id)), edges: current.edges.filter(touchesTile),
      groups: current.groups?.filter(g => g.nodeIds.some(id => tiles.has(id))),
    });
    return { target, inverse };
  }

  const live = new Set(current.nodes.map(n => n.id));
  const added = entry.nodes.filter(n => !live.has(n.id));
  const restored = new Set(added.map(n => n.id));
  const available = (id: string) => tiles.has(id) ? restored.has(id) : live.has(id);
  const existing = new Set(current.edges.map(e => e.id));
  const edges = entry.edges.filter(e => !existing.has(e.id) && available(e.source) && available(e.target));
  const groups = new Map(current.groups?.map(g => [g.id, g]));
  for (const group of entry.groups ?? []) {
    const saved = groups.get(group.id);
    const members = group.nodeIds.filter(id => restored.has(id));
    if (saved) groups.set(group.id, { ...saved, nodeIds: [...saved.nodeIds, ...members] });
    // Only recreate groups that disappeared because undo emptied them.
    else if (group.nodeIds.every(id => tiles.has(id))) groups.set(group.id, { ...group, nodeIds: members });
  }
  const nodes = [...current.nodes, ...added];
  const target: CanvasHistorySnapshot = {
    nodes, edges: [...current.edges, ...edges], groups: normalizeGroups([...groups.values()], nodes),
  };
  return { target, inverse: splitEntry([...restored]) };
}
