import { sameJson } from './sameJson';
import { splitEntry } from './gridSplitEdit';
import type { StoreApi } from 'zustand';
import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasNode } from '@shared/types';
import type { AppState, CanvasHistorySnapshot } from './useAppStore';

export function recordGridSplit(store: StoreApi<AppState>, key: string, created: CanvasNode[]) {
  const state = store.getState();
  const canvas = state.canvases[key];
  const ids = new Set(created.map(node => node.id));
  if (!canvas || !canvas.nodes.some(node => ids.has(node.id))) return;

  // A drag snapshot already containing tiles was taken after SSE exposed
  // the split. Its undo must run before the split's own undo.
  const past = state.historyPast[key] ?? [];
  const history: CanvasHistorySnapshot[] = [];
  let inserted = false;
  for (const [index, entry] of past.entries()) {
    if (!entry.nodes.some(n => ids.has(n.id))) {
      history.push(entry);
      continue;
    }
    // Conflict recovery can include server tiles even when the local drag
    // happened before the server processed the split.
    if (!inserted && entry.fields) {
      const nodes = entry.nodes.filter(n => !ids.has(n.id));
      const edges = entry.edges.filter(e => !ids.has(e.source) && !ids.has(e.target));
      history.push({ ...entry, nodes, edges, groups: normalizeGroups(entry.groups, nodes) });
      continue;
    }
    if (!inserted) history.push(splitEntry([...ids]));
    inserted = true;
    const next = past[index + 1] ?? canvas;
    if (entry.fields || entry.groupEdit || entry.gridSplit || !sameGraph(entry, next)) history.push(entry);
  }
  if (!inserted) history.push(splitEntry([...ids]));
  store.setState({
    historyPast: { ...state.historyPast, [key]: history.slice(-50) },
    historyFuture: { ...state.historyFuture, [key]: [] },
    canUndo: true, canRedo: false,
  });
}

function sameGraph(a: CanvasHistorySnapshot, b: CanvasHistorySnapshot) {
  return sameJson(a.nodes, b.nodes) && sameJson(a.edges, b.edges) && sameJson(a.groups ?? [], b.groups ?? []);
}
