import type { TimelineMediaRef } from '@shared/media-refs';
import { apiRequest } from './client';

export function cacheTimelineMedia(projectId: string, canvasId: string, clip: TimelineMediaRef, signal: AbortSignal) {
  return apiRequest<{ relativePath: string }>(
    `/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/template-media`,
    { method: 'POST', body: JSON.stringify(clip), signal },
  );
}
