import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './canvasHistory';

export function splitEntry(ids: string[]): CanvasHistorySnapshot {
  return { gridSplit: { ids, action: 'remove' }, nodes: [], edges: [] };
}

type Split = NonNullable<CanvasHistorySnapshot['gridSplit']>;

// A subsequent edit creates a different document and must keep normal recovery.
export const gridSplitWrites = new WeakMap<CanvasDocument, Split>();

export function markGridSplit(document: CanvasDocument, split: Split) {
  gridSplitWrites.set(document, split);
}

export function restoreEntry(current: CanvasDocument, tiles: Set<string>): CanvasHistorySnapshot {
  return structuredClone({
    gridSplit: { ids: [...tiles], action: 'restore' },
    nodes: current.nodes.filter(n => tiles.has(n.id)),
    edges: current.edges.filter(e => tiles.has(e.source) || tiles.has(e.target)),
    groups: current.groups?.filter(g => g.nodeIds.some(id => tiles.has(id))),
  });
}

// Capture live tiles so the inverse can replay
// exactly what was removed without rewinding another editor's changes.
export function restoreGridSplit(current: CanvasDocument, entry: CanvasHistorySnapshot, { ids, action }: Split) {
  const tiles = new Set(ids);
  if (action === 'remove') {
    const nodes = current.nodes.filter(n => !tiles.has(n.id));
    const touchesTile = (e: CanvasDocument['edges'][number]) => tiles.has(e.source) || tiles.has(e.target);
    const target: CanvasHistorySnapshot = {
      nodes, edges: current.edges.filter(e => !touchesTile(e)), groups: normalizeGroups(current.groups, nodes),
    };
    return { target, inverse: restoreEntry(current, tiles) };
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
