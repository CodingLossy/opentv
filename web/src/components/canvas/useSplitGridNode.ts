import { useCallback, useRef } from 'react';
import { mediaLimitMessage } from '@shared/media-limit';
import { isLocalRelativeMediaPath, isTemplateMedia } from '@shared/media-refs';
import type { AssetRef, CanvasNode } from '@shared/types';
import { ApiError, api } from '@/api/client';
import { getTranslations } from '@/i18n';
import { recordGridSplit } from '@/store/gridSplitHistory';
import { canvasKey, currentWorkflowContext } from '@/store/useAppStore';

function isSplittableImageRef(ref: AssetRef | undefined): boolean {
  if (!ref || ref.kind !== 'image' || isTemplateMedia(ref)) return false;
  const rel = ref.relativePath?.trim();
  if (!rel || !isLocalRelativeMediaPath(rel)) return false;
  if (rel.includes('\\') || rel.startsWith('/') || rel.split('/').some((seg) => seg === '..')) {
    return false;
  }
  return !rel.toLowerCase().endsWith('.svg');
}

export function canSplitGridImageNode(node: CanvasNode | undefined): boolean {
  if (!node || node.type !== 'image') return false;
  if (
    node.data.status === 'running' ||
    node.data.status === 'queued' ||
    node.data.status === 'waiting' ||
    node.data.uploadState === 'uploading'
  ) {
    return false;
  }
  const firstOutput = node.data.outputAssets?.[0];
  if (firstOutput) return isSplittableImageRef(firstOutput);
  if (node.data.prompt?.trim() || node.data.mode) return false;
  return isSplittableImageRef(node.data.inputAssets?.[0]);
}

function sanitizeSplitError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export function useSplitGridNode() {
  const busyRef = useRef(false);

  return useCallback(async (nodeId: string, rows: number, cols: number) => {
    if (busyRef.current) return;
    const workflowCtx = currentWorkflowContext();
    if (workflowCtx.signal.aborted) return;

    const initial = workflowCtx.store.getState();
    const { activeProjectId, activeCanvasId, locale } = initial;
    if (!activeProjectId || !activeCanvasId) return;

    busyRef.current = true;
    const key = canvasKey(activeProjectId, activeCanvasId);
    // Returning to the same canvas starts a new editing session.
    let leftCanvas = false;
    const unsubscribe = workflowCtx.store.subscribe(state => {
      if (state.activeProjectId !== activeProjectId || state.activeCanvasId !== activeCanvasId) leftCanvas = true;
    });
    const { workspace } = getTranslations(locale);
    try {
      const flushed = await workflowCtx.flushBeforeMutation(activeProjectId, activeCanvasId);
      if (!flushed || leftCanvas || workflowCtx.signal.aborted) return;
      const afterSave = workflowCtx.store.getState();
      if (afterSave.activeProjectId !== activeProjectId || afterSave.activeCanvasId !== activeCanvasId) {
        return;
      }
      const activeCanvas = afterSave.getActiveCanvas();
      const result = await api.splitNodeGrid(activeProjectId, activeCanvasId, nodeId, {
        rows,
        cols,
        createNodes: true,
        expectedRevision: activeCanvas?.revision,
      });
      if (workflowCtx.signal.aborted) return;

      workflowCtx.applyRemoteCanvas(activeProjectId, activeCanvasId, result.canvas);
      void workflowCtx.store.getState().refreshProjectAssets(activeProjectId);
      if (leftCanvas) return;
      // A pending PUT may have deferred the remote update. Let its 409 retry
      // finish rebuilding history before recording the split on the merged graph.
      if (workflowCtx.hasUnsavedChanges(key)) await initial.canvasSaves.flush(key);
      if (leftCanvas || workflowCtx.signal.aborted) return;
      recordGridSplit(workflowCtx.store, key, result.createdNodes);
      const current = workflowCtx.store.getState();
      if (current.activeProjectId === activeProjectId && current.activeCanvasId === activeCanvasId) {
        current.pushToast(workspace.splitGridDone(result.createdNodes.length), 'success');
      }
    } catch (error) {
      if (workflowCtx.signal.aborted) return;
      const conflict = error instanceof ApiError && error.status === 409;
      if (conflict) workflowCtx.refreshRemoteCanvas(activeProjectId, activeCanvasId);
      const current = workflowCtx.store.getState();
      if (current.activeProjectId === activeProjectId && current.activeCanvasId === activeCanvasId) {
        const message = conflict
          ? mediaLimitMessage('CANVAS_REVISION_CONFLICT', current.locale === 'zh-CN') ?? workspace.splitGridFailed
          : sanitizeSplitError(error, workspace.splitGridFailed);
        current.pushToast(message, conflict ? 'warning' : 'error');
      }
    } finally {
      unsubscribe();
      busyRef.current = false;
    }
  }, []);
}
