import type { AccountStatus, CanvasDocument } from './types.ts';

// The sidecar issues a new accountScope on restart. Only use that transient
// identifier if the provider has no stable identity.
export function draftScope(account: Pick<AccountStatus, 'signedIn' | 'userId' | 'email' | 'accountScope' | 'workspaceId'> | null) {
  if (!account) return;
  if (!account.signedIn) return 'local';
  const user = account.userId || account.email || account.accountScope;
  if (user) return JSON.stringify([user, account.workspaceId]);
}

export type DraftKey = [scope: string, root: string, project: string, canvas: string, writer: string];

export const maxDraftBytes = 8 * 1024 * 1024;
export const draftRetention = 7 * 24 * 60 * 60 * 1000;
export const maxDrafts = 12;

export type DraftRequest =
  | { action: 'list'; scope: string }
  | { action: 'read' | 'remove'; key: DraftKey }
  | { action: 'claim'; key: DraftKey; writer: string }
  | { action: 'put'; key: DraftKey; payload: string; writeId: string };

export interface DraftResponse {
  keys?: DraftKey[];
  payload?: string;
  writeId?: string;
}

export type DesktopDrafts = (request: DraftRequest) => Promise<DraftResponse>;

export const historyDepth = 5;
type CanvasHistorySnapshot = Pick<CanvasDocument, 'nodes' | 'edges'> & {
  fields?: Pick<CanvasDocument, 'name' | 'viewport' | 'consistencyLock'>;
};

export interface CanvasDraft {
  canvas: CanvasDocument;
  base?: CanvasDocument;
  past: CanvasHistorySnapshot[];
  future: CanvasHistorySnapshot[];
}

export function draftMatches(key: DraftKey, scope: string | undefined, root: string | undefined, doc: CanvasDocument) {
  return key[0] === scope && key[1] === root && key[2] === doc.projectId && key[3] === doc.id;
}

export function validGraph(graph: CanvasHistorySnapshot) {
  return Array.isArray(graph?.nodes) && Array.isArray(graph.edges) &&
    graph.nodes.every(n => typeof n?.id === 'string' && typeof n.type === 'string' &&
      n.data && typeof n.data === 'object' && Number.isFinite(n.position?.x) && Number.isFinite(n.position?.y)) &&
    graph.edges.every(e => typeof e?.id === 'string' && typeof e.source === 'string' && typeof e.target === 'string');
}

export function decodeDraft(key: DraftKey, payload: string): CanvasDraft | undefined {
  if (typeof payload !== 'string' || new Blob([payload]).size > maxDraftBytes) return;
  try {
    const draft: CanvasDraft = JSON.parse(payload);
    const valid = (doc: CanvasDocument) => validGraph(doc) && draftMatches(key, key[0], key[1], doc) && typeof doc.name === 'string';
    if (valid(draft.canvas) && (!draft.base || (valid(draft.base) && draft.base.revision === draft.canvas.revision)) &&
        [draft.past, draft.future].every(items => Array.isArray(items) && items.length <= historyDepth && items.every(validGraph))) {
      return draft;
    }
  } catch {
    // fail-open: damaged local data must never block opening the saved canvas.
    return undefined;
  }
}
