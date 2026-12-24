import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { timelineTemplateAsset, type TimelineMediaRef } from '@shared/media-refs';
import { templateMediaErrors } from '@shared/template-media-errors';
import type { CanvasDocument, EditorTimelineState } from '@shared/types';
import { cacheTimelineMedia } from '@/api/template-media';

type Result = { path: string; error?: string };

export function useTemplatePreview(
  timeline: EditorTimelineState, projectId: string | null, canvas: CanvasDocument | null | undefined,
  time: number, playing: boolean, muted: boolean,
) {
  const canvasId = canvas?.id;
  const [results, setResults] = useState(() => new Map<string, Result>());
  const pending = useRef(new Map<string, AbortController>());
  const sources = useMemo(() => {
    const entries = new Map<string, { key: string; ref: TimelineMediaRef }>();
    if (!projectId || !canvas) return entries;
    for (const clip of timeline.clips) {
      const asset = timelineTemplateAsset(canvas, clip);
      if (!asset) continue;
      const { assetPath, kind, sourceNodeId } = clip;
      const key = JSON.stringify([projectId, canvas.id, kind, asset.url]);
      entries.set(clip.id, { key, ref: { assetPath, kind, sourceNodeId, thumbnailUrl: asset.url } });
    }
    return entries;
  }, [projectId, canvas, timeline.clips]);

  // Never write the machine-local cache path back into the timeline or its undo history.
  const preview = useMemo(() => {
    if (!sources.size) return timeline;
    const clips = timeline.clips.map(clip => {
      const source = sources.get(clip.id);
      return source ? { ...clip, assetPath: results.get(source.key)?.path ?? '', thumbnailUrl: undefined } : clip;
    });
    return { ...timeline, clips };
  }, [timeline, sources, results]);

  const { wanted, blocked } = useMemo(() => {
    const wanted = new Map<string, TimelineMediaRef>();
    let blocked: string | undefined;
    if (sources.size) {
      for (const clip of timeline.clips) {
        const source = sources.get(clip.id);
        if (!source || (clip.kind === 'audio' && (muted || clip.muted))) continue;
        if (time >= clip.startSec + clip.durationSec || time < clip.startSec - (playing ? 2 : 0)) continue;
        const result = results.get(source.key);
        if (!result) wanted.set(source.key, source.ref);
        if (time >= clip.startSec && !result?.path) blocked ??= source.key;
      }
    }
    return { wanted, blocked };
  }, [sources, results, time, playing, muted, timeline.clips]);

  useEffect(() => {
    const requests = pending.current;
    return () => {
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, []);

  const syncRequests = useEffectEvent(() => {
    const requests = pending.current;
    for (const [key, controller] of requests) {
      if (!wanted.has(key)) {
        controller.abort();
        requests.delete(key);
      }
    }
    if (!projectId || !canvasId) return;
    for (const [key, ref] of wanted) {
      if (requests.size >= 3) break;
      if (requests.has(key)) continue;
      const controller = new AbortController();
      requests.set(key, controller);
      const finish = (result: Result) => {
        if (controller.signal.aborted) return;
        requests.delete(key);
        setResults(prev => new Map(prev).set(key, result));
      };
      // StrictMode can immediately dispose and restart the first effect.
      queueMicrotask(() => {
        if (controller.signal.aborted) return;
        void cacheTimelineMedia(projectId, canvasId, ref, controller.signal).then(
          ({ relativePath }) => finish({ path: relativePath }),
          error => finish({ path: '', error: error instanceof Error ? error.message : templateMediaErrors.download }),
        );
      });
    }
  });

  const requestKey = [...wanted.keys()].join('\n');
  useEffect(() => { syncRequests(); }, [requestKey]);

  const retry = () => setResults(prev => {
    const next = new Map(prev);
    for (const [key, result] of prev) {
      if (result.error !== undefined) next.delete(key);
    }
    return next;
  });
  return { timeline: preview, waiting: !!blocked, error: blocked && results.get(blocked)?.error, retry };
}
