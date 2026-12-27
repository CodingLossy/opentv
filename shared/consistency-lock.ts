import type { CanvasDocument, StoryEntity } from './types.ts';

type ConsistencyGraph = Pick<CanvasDocument, 'nodes' | 'consistencyLock'>;
type ConsistencyEdgeGraph = Pick<CanvasDocument, 'nodes' | 'edges' | 'consistencyLock'>;

export function lockedReferenceSourceIds(
  canvas: ConsistencyGraph | undefined,
  entities?: readonly StoryEntity[],
): Set<string> {
  const lock = canvas?.consistencyLock;
  if (!canvas || !lock?.locked || !entities?.length) return new Set();
  const lockedIds = new Set(lock.characterIds ?? []);
  if (!lockedIds.size) return new Set();
  const refNodeIds = new Set<string>();
  for (const entity of entities) {
    if (lockedIds.has(entity.id) && entity.refNodeId) {
      refNodeIds.add(entity.refNodeId);
    }
  }
  if (!refNodeIds.size) return new Set();
  const sourceIds = new Set<string>();
  for (const node of canvas.nodes) {
    if (node.type === 'image' && refNodeIds.has(node.id)) {
      sourceIds.add(node.id);
    }
  }
  return sourceIds;
}

// Any locked character sheet node and its explicit upstream ancestors must never
// receive implicit consistency-lock edges, preventing direct, mutual, and multi-hop cycles.
export function lockedReferenceAncestors(
  canvas: Pick<ConsistencyEdgeGraph, 'edges'> | undefined,
  sourceIds: ReadonlySet<string>,
): Set<string> {
  const excluded = new Set<string>(sourceIds);
  if (!canvas?.edges?.length || !sourceIds.size) return excluded;

  const incoming = new Map<string, string[]>();
  for (const edge of canvas.edges) {
    const list = incoming.get(edge.target);
    if (list) list.push(edge.source);
    else incoming.set(edge.target, [edge.source]);
  }

  const queue = [...sourceIds];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    for (const prev of incoming.get(current) ?? []) {
      if (!excluded.has(prev)) {
        excluded.add(prev);
        queue.push(prev);
      }
    }
  }
  return excluded;
}

export function lockedReferenceExcludedTargets(
  canvas: ConsistencyEdgeGraph | undefined,
  entities?: readonly StoryEntity[],
): Set<string> {
  const sourceIds = lockedReferenceSourceIds(canvas, entities);
  return lockedReferenceAncestors(canvas, sourceIds);
}

export function isConsistencyLockExcludedTarget(
  canvas: ConsistencyEdgeGraph | undefined,
  nodeId: string,
  entities?: readonly StoryEntity[],
): boolean {
  return lockedReferenceExcludedTargets(canvas, entities).has(nodeId);
}
