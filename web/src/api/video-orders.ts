import type { CanvasDocument } from '../../../shared/types.ts';
import type { FalDelivery } from '../../../shared/video-order-inputs.ts';

export interface RecoveryResult {
  status: string;
  delivery?: FalDelivery;
  code?: 'input_image_rejected';
  waitTimedOut?: boolean | 'needs_reconciliation';
  canvas?: CanvasDocument;
}

export function videoOrderApi(request: <T>(path: string, init?: RequestInit) => Promise<T>) {
  const path = (project: string, order: string) =>
    `/projects/${encodeURIComponent(project)}/video-orders/${encodeURIComponent(order)}`;
  return {
    falReplacement(project: string, order: string, version: number, revision: string, signal?: AbortSignal) {
      const query = new URLSearchParams({ version: String(version), revision });
      return request<{ eligible: boolean }>(path(project, order) + '/replacement?' + query, { signal, cache: 'no-store' });
    },
    releaseFalOrder(project: string, order: string, confirmationVersion: number, expectedRevision: string) {
      return request<{ released: true }>(path(project, order) + '/release', {
        method: 'POST', body: JSON.stringify({ confirmationVersion, expectedRevision }),
      });
    },
    recoverVideoOrder(project: string, order: string) {
      return request<RecoveryResult>(path(project, order) + '/recover', { method: 'POST', body: '{}' });
    },
  };
}
