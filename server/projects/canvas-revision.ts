import { createHash } from 'node:crypto';
import type { CanvasDocument } from '../../shared/types.ts';

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeValue(v);
      }
    }
    return out;
  }
  return value;
}

export function computeCanvasRevision(
  canvas: Pick<CanvasDocument, 'id' | 'projectId' | 'name' | 'nodes' | 'edges' | 'groups' | 'consistencyLock'>,
): string {
  const payload = canonicalizeValue({
    id: canvas.id,
    projectId: canvas.projectId,
    name: canvas.name,
    nodes: canvas.nodes,
    edges: canvas.edges,
    ...(canvas.groups?.length && { groups: canvas.groups }),
    consistencyLock: canvas.consistencyLock ?? null,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
