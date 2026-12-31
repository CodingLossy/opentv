import { currentWorkflowContext } from '@/store/useAppStore';

export function bindReleaseFalOrder() {
  const ctx = currentWorkflowContext();
  return async (orderId: string, version: number) => {
    if (ctx.signal.aborted) return;
    const actions = await import('@/store/workflowActions');
    if (!ctx.signal.aborted) await actions.releaseFalOrder(ctx, orderId, version);
  };
}
