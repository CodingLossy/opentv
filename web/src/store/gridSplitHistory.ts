import type { StoreApi } from 'zustand';
import { normalizeGroups } from '@shared/canvas-groups';
import type { CanvasNode } from '@shared/types';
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
  const { nodes, edges, groups } = canvas;
  const previous = structuredClone(withoutTiles({ nodes, edges, groups }));
  store.setState({
    historyPast: { ...state.historyPast, [key]: [...past.slice(-49).map(withoutTiles), previous] },
    historyFuture: { ...state.historyFuture, [key]: [] },
    canUndo: true, canRedo: false,
  });
}
