import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasDocument } from '@shared/types';
import { sameJson } from './sameJson';
import { gridSplitWrites, restoreEntry, splitEntry } from './gridSplitEdit';

export function carryGridSplit(current: CanvasDocument, next: CanvasDocument) {
  const split = gridSplitWrites.get(current);
  if (split) gridSplitWrites.set(next, split);
}

function withoutTileGraph(doc: CanvasDocument, tiles: Set<string>) {
  const nodes = doc.nodes.filter(n => !tiles.has(n.id));
  const edges = doc.edges.filter(e => !tiles.has(e.source) && !tiles.has(e.target));
  return {
    name: doc.name,
    viewport: doc.viewport,
    consistencyLock: doc.consistencyLock,
    nodes,
    edges,
    groups: normalizeGroups(doc.groups, nodes),
  };
}

function isPureGridSplit(base: CanvasDocument | undefined, current: CanvasDocument, tiles: Set<string>) {
  return Boolean(base) && sameJson(withoutTileGraph(base!, tiles), withoutTileGraph(current, tiles));
}

// Conflict recovery always pushes to the past, even when the failed write
// was itself an undo. Invert only the tile changes that survived the merge.
export function gridSplitRecovery(
  current: CanvasDocument,
  base: CanvasDocument | undefined,
  latest: CanvasDocument,
  merged: CanvasDocument,
  hadUnconfirmed = false,
) {
  const split = gridSplitWrites.get(current);
  if (!split) return;
  const tileSet = new Set(split.ids);
  if (!isPureGridSplit(base, current, tileSet)) return;
  const before = new Set(latest.nodes.map(n => n.id));
  const after = new Set(merged.nodes.map(n => n.id));
  const orig = new Set(base!.nodes.map(n => n.id));
  if (split.action === 'restore') {
    return splitEntry(split.ids.filter(id => (hadUnconfirmed ? !orig.has(id) : !before.has(id)) && after.has(id)));
  }
  const ids = split.ids.filter(id => (hadUnconfirmed ? orig.has(id) : before.has(id)) && !after.has(id));
  const source = hadUnconfirmed && ids.some(id => !before.has(id)) ? base! : latest;
  return restoreEntry(source, new Set(ids));
}
