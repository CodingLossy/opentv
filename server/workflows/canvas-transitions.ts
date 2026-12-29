import type { CanvasDocument } from '../../shared/types.ts';
import { CanvasRevisionConflictError } from '../projects/store.ts';
import type { ExecutionRevision } from './execution-guard.ts';

export type CanvasTransitionKind = 'transient' | 'reconcile' | 'node_output' | 'graph_mutation';

interface CanvasTransition {
  toRevision: string;
  kind: CanvasTransitionKind;
  touchedNodeIds: ReadonlySet<string>;
  runId?: string;
}

export interface CanvasRevisionScope {
  runId: string;
  targetNodeIds: ReadonlySet<string>;
  protectedNodeIds: ReadonlySet<string>;
  transientOnly?: boolean;
}

export function computeProtectedNodeIds(canvas: CanvasDocument, targetNodeIds: Iterable<string>): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const edge of canvas.edges) {
    const list = incoming.get(edge.target) ?? [];
    list.push(edge.source);
    incoming.set(edge.target, list);
  }
  const protectedIds = new Set<string>(targetNodeIds);
  const stack = [...protectedIds];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const source of incoming.get(current) ?? []) {
      if (!protectedIds.has(source)) {
        protectedIds.add(source);
        stack.push(source);
      }
    }
  }
  return protectedIds;
}

// Tracks executor-authored canvas transitions and serializes per-canvas write
// queues so concurrent runs on disjoint nodes never observe a committed canvas
// revision before its transition hop is recorded.
export class CanvasTransitionLedger {
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly transitions = new Map<string, Map<string, CanvasTransition>>();

  private scopeKey(projectId: string, canvasId: string): string {
    return `${projectId}:${canvasId}`;
  }

  withWriteQueue<T>(projectId: string, canvasId: string, fn: () => Promise<T>): Promise<T> {
    const key = this.scopeKey(projectId, canvasId);
    const prev = this.writeQueues.get(key) ?? Promise.resolve();
    const next = prev.then(fn);
    let tail: Promise<void>;
    const release = () => {
      if (this.writeQueues.get(key) === tail) {
        this.writeQueues.delete(key);
      }
    };
    // fail-open: keep subsequent queued writes running even if an earlier write rejects.
    tail = next.then(release, release);
    this.writeQueues.set(key, tail);
    return next;
  }

  async drainWrites(): Promise<void> {
    while (this.writeQueues.size > 0) {
      await Promise.all(this.writeQueues.values());
    }
  }

  record(
    projectId: string,
    canvasId: string,
    fromRevision: string | undefined,
    toRevision: string | undefined,
    kind: CanvasTransitionKind,
    touchedNodeIds: Iterable<string>,
    runId?: string,
  ): void {
    if (!fromRevision || !toRevision || fromRevision === toRevision) return;
    const key = this.scopeKey(projectId, canvasId);
    let ledger = this.transitions.get(key);
    if (!ledger) {
      ledger = new Map();
      this.transitions.set(key, ledger);
    }
    ledger.delete(fromRevision);
    ledger.set(fromRevision, {
      toRevision,
      kind,
      touchedNodeIds: new Set(touchedNodeIds),
      runId,
    });
    while (ledger.size > 64) {
      const oldest = ledger.keys().next().value;
      if (oldest === undefined) break;
      ledger.delete(oldest);
    }
  }

  canFastForward(
    projectId: string,
    canvasId: string,
    fromRevision: string,
    toRevision: string,
    scope: CanvasRevisionScope,
  ): boolean {
    if (fromRevision === toRevision) return true;
    const ledger = this.transitions.get(this.scopeKey(projectId, canvasId));
    if (!ledger) return false;
    let current = fromRevision;
    const visited = new Set<string>([current]);
    for (let steps = 0; steps < 64; steps++) {
      const hop = ledger.get(current);
      if (!hop) return false;
      if (hop.kind === 'graph_mutation') return false;
      if (hop.kind === 'reconcile') {
        current = hop.toRevision;
        if (current === toRevision) return true;
        if (visited.has(current)) return false;
        visited.add(current);
        continue;
      }
      if (scope.transientOnly && hop.kind !== 'transient') return false;
      if (hop.kind === 'node_output' && hop.runId !== scope.runId) {
        for (const id of hop.touchedNodeIds) {
          if (scope.protectedNodeIds.has(id)) return false;
        }
      }
      if (hop.kind === 'transient' && hop.runId !== scope.runId) {
        for (const id of hop.touchedNodeIds) {
          if (scope.targetNodeIds.has(id)) return false;
        }
      }
      current = hop.toRevision;
      if (current === toRevision) return true;
      if (visited.has(current)) return false;
      visited.add(current);
    }
    return false;
  }

  async checkRevision(
    projectId: string,
    canvasId: string,
    revision: ExecutionRevision,
    getCanvas: () => Promise<CanvasDocument>,
  ): Promise<CanvasDocument | undefined> {
    let latest: CanvasDocument | undefined;
    const read = async () => {
      latest = await getCanvas();
      return latest;
    };
    try {
      await revision.check(read);
      return latest;
    } catch (error) {
      if (
        !(error instanceof CanvasRevisionConflictError) ||
        !this.writeQueues.has(this.scopeKey(projectId, canvasId))
      ) {
        throw error;
      }
      await this.withWriteQueue(projectId, canvasId, () => revision.check(read));
      return latest;
    }
  }

  async resolveLaunchRevision(
    projectId: string,
    canvas: CanvasDocument,
    expectedRevision: string | undefined,
    scope: Omit<CanvasRevisionScope, 'transientOnly'>,
    hasActiveJobs: () => boolean,
    getCanvas: () => Promise<CanvasDocument>,
  ): Promise<{ canvas: CanvasDocument; expectedRevision: string | undefined }> {
    if (expectedRevision === undefined || expectedRevision === canvas.revision) {
      return { canvas, expectedRevision };
    }
    const canAdvance = (current: CanvasDocument) =>
      Boolean(
        current.revision &&
        this.canFastForward(projectId, current.id, expectedRevision, current.revision, {
          ...scope,
          transientOnly: !hasActiveJobs(),
        }),
      );
    if (canAdvance(canvas)) {
      return { canvas, expectedRevision: canvas.revision };
    }
    if (this.writeQueues.has(this.scopeKey(projectId, canvas.id))) {
      return this.withWriteQueue(projectId, canvas.id, async () => {
        const latest = await getCanvas();
        if (expectedRevision === latest.revision || canAdvance(latest)) {
          return { canvas: latest, expectedRevision: latest.revision };
        }
        throw new CanvasRevisionConflictError(expectedRevision, latest.revision ?? '');
      });
    }
    throw new CanvasRevisionConflictError(expectedRevision, canvas.revision ?? '');
  }
}
