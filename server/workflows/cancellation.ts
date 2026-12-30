import type { ProviderKind, WorkflowJob } from '../../shared/types.ts';
import { hasRemoteSubmission } from '../job-cancellation.ts';
import { localH3Model } from '../providers/local-video-models.ts';

export function isLocalOnlyDispatch(
  usedModel?: string,
  usedProviderId?: string,
  hasSubmission = false,
  resolvedProviderKind?: ProviderKind | string,
): boolean {
  if (hasSubmission) return false;
  if (resolvedProviderKind) {
    return resolvedProviderKind === 'local-video';
  }
  if (usedProviderId === 'local-video' || usedProviderId === 'local-minimax-h3') {
    return true;
  }
  const model = usedModel?.trim().toLowerCase();
  if (!model) return false;
  if (usedProviderId) return false;
  return model.startsWith('local/') || Boolean(localH3Model(model));
}

export function isJobDispatched(job?: WorkflowJob): boolean {
  return Boolean(job?.dispatched || job?.videoDispatch || job?.videoTask);
}

export function recordCancelledDispatched(
  map: Map<string, Set<string>>,
  job: WorkflowJob,
): void {
  if (job.kind === 'workflow' || !job.workflowJobId || !isJobDispatched(job)) return;
  const set = map.get(job.workflowJobId) ?? new Set<string>();
  set.add(job.id);
  map.set(job.workflowJobId, set);
}

export function summarizeWorkflowCancellation(
  workflowChildren: WorkflowJob[],
  evictedCancelledDispatchedIds?: ReadonlySet<string>,
) {
  const activeChildren = workflowChildren.filter(child => !child.finishedAt);
  const activeDispatched = activeChildren.filter(isJobDispatched);
  const cancelledDispatched = workflowChildren.filter(
    child => child.status === 'cancelled' && isJobDispatched(child),
  );
  const cancelledIds = new Set<string>(evictedCancelledDispatchedIds);
  for (const child of cancelledDispatched) cancelledIds.add(child.id);
  const stoppedDispatched = new Set([
    ...activeDispatched.map(child => child.id),
    ...cancelledIds,
  ]).size;
  const queuedChildren = activeChildren.filter(
    child => child.status === 'queued' && !isJobDispatched(child),
  );
  const video =
    activeDispatched.find(child => child.videoTask) ??
    activeDispatched.find(child => child.videoDispatch) ??
    activeDispatched[0] ??
    cancelledDispatched.find(child => child.videoTask) ??
    cancelledDispatched.find(child => child.videoDispatch) ??
    cancelledDispatched[0];
  return {
    activeChildren,
    cancelledQueued: queuedChildren.length,
    stoppedDispatched,
    video,
  };
}

export function prepareJobCancellation(
  job: WorkflowJob,
  jobs: Iterable<WorkflowJob>,
  abortControllers: ReadonlyMap<string, AbortController>,
  cancelledDispatchedChildren: Map<string, Set<string>>,
  seq: number,
  formatMessage: (target?: WorkflowJob) => string,
): { activeChildren: WorkflowJob[]; updated: WorkflowJob } {
  const withRemoteSubmission = (target: WorkflowJob): WorkflowJob =>
    hasRemoteSubmission(abortControllers.get(target.id)?.signal) && !target.dispatched
      ? { ...target, dispatched: true }
      : target;
  const targetJob = withRemoteSubmission(job);
  const workflowChildren = job.kind === 'workflow'
    ? [...jobs].filter(child => child.workflowJobId === job.id).map(withRemoteSubmission)
    : [];
  const summary = summarizeWorkflowCancellation(workflowChildren, cancelledDispatchedChildren.get(job.id));
  const video = job.kind === 'workflow' ? summary.video : targetJob;
  recordCancelledDispatched(cancelledDispatchedChildren, targetJob);
  const updated: WorkflowJob = {
    ...job,
    seq,
    status: 'cancelled',
    finishedAt: new Date().toISOString(),
    queueAhead: undefined,
    queueReason: undefined,
    videoTask: video?.videoTask,
    videoDispatch: video?.videoDispatch && { ...video.videoDispatch, status: 'stopped' },
    ...(job.kind === 'workflow'
      ? {
          dispatched: summary.stoppedDispatched > 0 || undefined,
          cancelledSummary: {
            cancelledQueued: summary.cancelledQueued,
            stoppedDispatched: summary.stoppedDispatched,
          },
        }
      : targetJob.dispatched
        ? { dispatched: true }
        : {}),
    message: job.kind === 'workflow'
      ? formatMessage(summary.stoppedDispatched > 0 ? { ...job, dispatched: true } : undefined)
      : formatMessage(targetJob),
  };
  return { activeChildren: summary.activeChildren, updated };
}
