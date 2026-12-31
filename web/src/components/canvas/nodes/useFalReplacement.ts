import { useEffect, useState } from 'react';
import type { CanvasDocument, CanvasNodeData, ProviderConfig, VideoOrder } from '@shared/types';
import { falOrders } from '@/api/fal-orders';

export function useFalReplacement(order: VideoOrder | undefined, node: CanvasNodeData,
  providers: ProviderConfig[], canvas?: CanvasDocument) {
  const project = canvas?.projectId;
  const revision = canvas?.revision;
  const id = order?.id;
  const version = order?.fal?.confirmationVersion;
  const channel = node.providerId
    ? node.providerId === order?.compatible?.providerId && providers.some(p => p.id === node.providerId && p.kind === 'fal')
    : node.model?.trim().startsWith('fal:');
  const candidate = !!order?.fal && !!channel && (node.batchCount ?? 1) === 1 &&
    node.status !== 'queued' && node.status !== 'running';
  const check = candidate && !!order?.taskId && !order.fal?.needsReview && !node.stale;
  const key = JSON.stringify([project, id, version, revision]);
  const [approved, setApproved] = useState<string>();

  useEffect(() => {
    if (!check || !project || !id || !revision || version === undefined) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      void falOrders.falReplacement(project, id, version, revision, controller.signal).then(result => {
        if (!controller.signal.aborted) setApproved(result.eligible ? key : undefined);
      }, () => {
        if (!controller.signal.aborted) setApproved(undefined);
      });
    }, 250);
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [check, project, id, version, revision, key]);

  return candidate && (!check || approved === key);
}
