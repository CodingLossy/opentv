import { subtitleInk } from '@shared/editor-subtitle';
import { useStore, type StoreApi } from 'zustand';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import RiArrowLeftSLine from 'open-design-ui/icons/arrow-left-s-line';
import RiArrowRightSLine from 'open-design-ui/icons/arrow-right-s-line';
import RiCollapseDiagonalLine from 'open-design-ui/icons/collapse-diagonal-line';
import RiExpandDiagonalLine from 'open-design-ui/icons/expand-diagonal-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiPauseLine from 'open-design-ui/icons/pause-line';
import RiPlayLine from 'open-design-ui/icons/play-line';
import RiSkipBackLine from 'open-design-ui/icons/skip-back-line';
import RiSkipForwardLine from 'open-design-ui/icons/skip-forward-line';
import RiVolumeMuteLine from 'open-design-ui/icons/volume-mute-line';
import RiVolumeUpLine from 'open-design-ui/icons/volume-up-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useTemplatePreview } from './useTemplatePreview';
import { useI18n } from '@/store/useI18n';
import { useAppStore } from '@/store/useAppStore';
import { templateMediaMessage } from '@/i18n/template-media';
import { templateMediaErrors } from '@shared/template-media-errors';
import type { CanvasDocument, EditorTimelineClip, EditorTimelineState } from '@shared/types';
import { api } from '@/api/client';
import { createPreviewVolume } from './previewVolume';
import {
  clampNum,
  computeActualContentEndSec,
  computeClipTargetTime,
  findActiveClipsAtTime,
  formatTimecode,
  getPreviewCssFilter,
  parseAspectNumeric,
  resolveTimelineClipMediaCandidates,
} from './timelineUtils';

export interface EditorPreviewMonitorProps {
  timeline: EditorTimelineState;
  projectId: string | null;
  canvas?: CanvasDocument | null;
  playhead: StoreApi<number>;
  playing: boolean;
  muted: boolean;
  isZh: boolean;
  onPlayingChange: (playing: boolean) => void;
  onToggleMute: () => void;
  onResolveClipSourceDuration?: (clipId: string, durationSec: number) => void;
}

// The timeline rounds to milliseconds. Even a small drag can cross a frame boundary.
const SEEK_EPSILON_SEC = 0.001;

function resolveMediaCandidates(
  projectId: string | null,
  clip: Pick<EditorTimelineClip, 'assetPath' | 'thumbnailUrl' | 'sourceProjectId'>,
): string[] {
  return resolveTimelineClipMediaCandidates(projectId, clip, (pid, ref) =>
    api.getAssetFileUrl(pid, ref),
  );
}

function resolveMediaSrc(projectId: string | null, clip: EditorTimelineClip): string {
  return resolveMediaCandidates(projectId, clip)[0] ?? '';
}

function getTransitionLayerStyle(
  transitionType: string,
  progress: number,
  isIncoming: boolean,
): React.CSSProperties {
  const p = clampNum(progress, 0, 1);
  if (transitionType === 'fade') {
    if (isIncoming) {
      return { opacity: p < 0.5 ? 0 : (p - 0.5) * 2 };
    }
    return { opacity: p < 0.5 ? 1 - p * 2 : 0 };
  }
  if (transitionType === 'dissolve') {
    return { opacity: isIncoming ? p : 1 - p };
  }
  if (transitionType === 'wipeleft') {
    if (!isIncoming) return { opacity: 1 };
    return { clipPath: `inset(0 ${(1 - p) * 100}% 0 0)` };
  }
  if (transitionType === 'wiperight') {
    if (!isIncoming) return { opacity: 1 };
    return { clipPath: `inset(0 0 0 ${(1 - p) * 100}%)` };
  }
  if (transitionType === 'slideleft') {
    if (isIncoming) {
      return { transform: `translateX(${(1 - p) * 100}%)` };
    }
    return { transform: `translateX(${-p * 100}%)` };
  }
  return {};
}

export const EditorPreviewMonitor: React.FC<EditorPreviewMonitorProps> = ({
  timeline: original,
  projectId,
  canvas,
  playhead,
  playing: requestedPlaying,
  muted,
  isZh,
  onPlayingChange,
  onToggleMute,
  onResolveClipSourceDuration,
}) => {
  const stageShellRef = useRef<HTMLDivElement>(null);
  const activeVideoRef = useRef<HTMLVideoElement | null>(null);
  const outgoingVideoRef = useRef<HTMLVideoElement | null>(null);
  const audioRefsMap = useRef<Map<string, HTMLAudioElement>>(new Map());
  const [previewVolume] = useState(createPreviewVolume);
  const playheadSec = useStore(playhead);
  const t = useI18n();
  const locale = useAppStore(s => s.locale);
  const media = useTemplatePreview(original, projectId, canvas, playheadSec, requestedPlaying, muted);
  const timeline = media.timeline;
  const playing = requestedPlaying && !media.waiting;
  const playingRef = useRef(playing);
  const autoplayMutedRef = useRef(false);
  const onPlayingRef = useRef(onPlayingChange);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [mediaFailState, setMediaFailState] = useState<{ key: string; count: number }>({
    key: '',
    count: 0,
  });

  playingRef.current = playing;
  onPlayingRef.current = onPlayingChange;

  const actualEnd = useMemo(() => computeActualContentEndSec(timeline), [timeline]);
  const totalDuration = actualEnd > 0 ? actualEnd : 0;
  const snapshot = useMemo(
    () => findActiveClipsAtTime(timeline, playheadSec),
    [timeline, playheadSec],
  );

  const audioClips = useMemo(
    () => timeline.clips.filter((c) => c.track !== 'video'),
    [timeline.clips],
  );

  // Fullscreen listener
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Real-time RAF playback clock
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      const next = playhead.getState() + dt;
      if (next >= totalDuration) {
        playhead.setState(totalDuration);
        onPlayingRef.current(false);
        return;
      }
      playhead.setState(next);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playhead, playing, totalDuration]);

  // Sync active video element
  const activeClip = snapshot.video.activeClip;
  const outgoingClip = snapshot.video.outgoingClip;

  const activeCandidates = useMemo(
    () => (activeClip ? resolveMediaCandidates(projectId, activeClip) : []),
    [projectId, activeClip],
  );
  const activeMediaKey = activeClip ? `${activeClip.id}:${activeCandidates.join('|')}` : '';
  const activeFailCount = mediaFailState.key === activeMediaKey ? mediaFailState.count : 0;
  const activeUrl = activeCandidates[activeFailCount] ?? '';
  const activeMediaExhausted = Boolean(
    activeClip && activeFailCount >= activeCandidates.length,
  );
  const outgoingUrl = outgoingClip ? resolveMediaSrc(projectId, outgoingClip) : '';

  useEffect(() => previewVolume.dispose, [previewVolume]);
  useEffect(() => {
    previewVolume.releaseDetached();
  }, [previewVolume, activeClip, activeUrl, audioClips, projectId, media.waiting]);

  useEffect(() => {
    autoplayMutedRef.current = false;
  }, [activeUrl, muted]);

  const playVideoSafely = (el: HTMLVideoElement) => {
    const promise = el.play();
    if (promise && typeof promise.catch === 'function') {
      void promise.catch(() => {
        if (!el.muted) {
          autoplayMutedRef.current = true;
          el.muted = true;
          void el.play().catch(() => {});
        }
      });
    }
  };

  useEffect(() => {
    const el = activeVideoRef.current;
    if (!el || !activeClip || activeClip.kind !== 'video') return;
    const speed = clampNum(activeClip.speed ?? 1, 0.5, 2.0);
    const targetTime = computeClipTargetTime(activeClip, playheadSec, el.duration);
    el.playbackRate = speed;
    el.muted =
      muted ||
      autoplayMutedRef.current ||
      Boolean(activeClip.muted) ||
      timeline.keepClipAudio === false;
    previewVolume.apply(el, activeClip.volume, playing);

    if (playing) {
      if (
        el.readyState >= 2 &&
        !el.seeking &&
        Math.abs(el.currentTime - targetTime) > 0.35
      ) {
        try {
          el.currentTime = targetTime;
        } catch {
          // Ignore seek errors before metadata loads
        }
      }
      if (el.paused && el.readyState >= 1) {
        playVideoSafely(el);
      }
    } else {
      if (!el.paused) el.pause();
      if (el.readyState < 1) return; // loadedmetadata applies the latest playhead.
      const seek = () => {
        if (Math.abs(el.currentTime - targetTime) <= SEEK_EPSILON_SEC) return;
        try {
          el.currentTime = targetTime;
        } catch {
          // Ignore seek errors if the media was unloaded.
        }
      };
      // Coalesce drags during decoding. Only the newest target should follow an in-flight seek.
      if (el.seeking) {
        el.addEventListener('seeked', seek, { once: true });
        return () => el.removeEventListener('seeked', seek);
      }
      seek();
    }
  }, [activeClip, activeUrl, playheadSec, playing, muted, timeline.keepClipAudio, previewVolume, media.waiting]);

  // Sync outgoing transition video element
  useEffect(() => {
    const el = outgoingVideoRef.current;
    if (!el || !outgoingClip || outgoingClip.kind !== 'video') return;
    const speed = clampNum(outgoingClip.speed ?? 1, 0.5, 2.0);
    const targetTime = Math.max(
      0,
      (outgoingClip.trimStartSec ?? 0) +
        Math.max(0, outgoingClip.durationSec - 0.05) * speed,
    );
    el.muted = true;
    if (!el.paused) el.pause();
    if (Math.abs(el.currentTime - targetTime) > 0.1) {
      try {
        el.currentTime = targetTime;
      } catch {
        // Ignore seek errors
      }
    }
  }, [outgoingClip]);

  // Sync all audio tracks (VO, BGM, SFX)
  useEffect(() => {
    for (const clip of audioClips) {
      const el = audioRefsMap.current.get(clip.id);
      if (!el) continue;

      const isActive =
        !clip.muted &&
        !muted &&
        playheadSec >= clip.startSec &&
        playheadSec < clip.startSec + clip.durationSec;

      const speed = clampNum(clip.speed ?? 1, 0.5, 2.0);
      const targetTime = Math.max(
        0,
        (clip.trimStartSec ?? 0) + (playheadSec - clip.startSec) * speed,
      );

      el.muted = muted || Boolean(clip.muted);
      previewVolume.apply(el, clip.volume, playing && isActive);
      el.playbackRate = speed;

      if (playing && isActive) {
        if (Math.abs(el.currentTime - targetTime) > 0.28) {
          try {
            el.currentTime = targetTime;
          } catch {
            // Ignore seek errors
          }
        }
        if (el.paused) {
          void el.play().catch(() => {});
        }
      } else {
        if (!el.paused) el.pause();
        if (isActive && Math.abs(el.currentTime - targetTime) > 0.08) {
          try {
            el.currentTime = targetTime;
          } catch {
            // Ignore seek errors
          }
        }
      }
    }
  }, [audioClips, playheadSec, playing, muted, previewVolume, projectId]);

  const toggleFullscreen = async () => {
    const target = stageShellRef.current;
    if (!target) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await target.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen denial
    }
  };

  const aspectNumeric = parseAspectNumeric(timeline.aspectRatio);

  const incomingTransStyle =
    outgoingClip && snapshot.video.transitionType !== 'none'
      ? getTransitionLayerStyle(
          snapshot.video.transitionType,
          snapshot.video.transitionProgress,
          true,
        )
      : {};

  const outgoingTransStyle =
    outgoingClip && snapshot.video.transitionType !== 'none'
      ? getTransitionLayerStyle(
          snapshot.video.transitionType,
          snapshot.video.transitionProgress,
          false,
        )
      : {};

  return (
    <div className="otv-ve-monitor" ref={stageShellRef}>
      <div className="otv-ve-stage-viewport">
        <div className="otv-ve-stage-bounds">
          <div
            className="otv-ve-stage-frame"
            style={{ '--ve-aspect': String(aspectNumeric) } as React.CSSProperties}
            data-aspect={timeline.aspectRatio}
          >
            {outgoingClip && outgoingUrl && (
              <div className="otv-ve-stage-layer" style={outgoingTransStyle}>
                {outgoingClip.kind === 'video' ? (
                  <video
                    ref={outgoingVideoRef}
                    src={outgoingUrl}
                    playsInline
                    muted
                    preload="auto"
                    style={{ filter: getPreviewCssFilter(outgoingClip) }}
                  />
                ) : (
                  <img
                    src={outgoingUrl}
                    alt={outgoingClip.label}
                    draggable={false}
                    style={{ filter: getPreviewCssFilter(outgoingClip) }}
                  />
                )}
              </div>
            )}

            {media.waiting ? (
              <div className="otv-ve-stage-empty" role="status">
                {media.error ? (
                  <>
                    <span>{templateMediaMessage(media.error, locale) ?? templateMediaMessage(templateMediaErrors.download, locale)}</span>
                    <Button type="button" variant="secondary" size="xs" onClick={media.retry}>{t.app.refresh}</Button>
                  </>
                ) : t.app.loading}
              </div>
            ) : activeClip && activeUrl ? (
              <div className="otv-ve-stage-layer" style={incomingTransStyle}>
                {activeClip.kind === 'video' ? (
                  <video
                    key={`${activeClip.id}:${activeUrl}`}
                    ref={activeVideoRef}
                    src={activeUrl}
                    playsInline
                    preload="auto"
                    style={{ filter: getPreviewCssFilter(activeClip) }}
                    onLoadedMetadata={(e) => {
                      const el = e.currentTarget;
                      const targetTime = computeClipTargetTime(
                        activeClip,
                        playhead.getState(),
                        el.duration,
                      );
                      if (Math.abs(el.currentTime - targetTime) > SEEK_EPSILON_SEC) {
                        try {
                          el.currentTime = targetTime;
                        } catch {
                          // Ignore seek errors
                        }
                      } else if (!playingRef.current && el.readyState < 2 && targetTime === 0) {
                        // Nudge Chromium/Electron to paint frame 0 when paused at start
                        try {
                          el.currentTime = Math.min(0.001, Number.isFinite(el.duration) ? el.duration : 0.001);
                        } catch {
                          // Ignore seek errors
                        }
                      }
                      if (Number.isFinite(el.duration) && el.duration > 0) {
                        onResolveClipSourceDuration?.(activeClip.id, el.duration);
                      }
                      if (playingRef.current && el.paused) {
                        playVideoSafely(el);
                      }
                    }}
                    onError={() => {
                      setMediaFailState((prev) => ({
                        key: activeMediaKey,
                        count: prev.key === activeMediaKey ? prev.count + 1 : 1,
                      }));
                    }}
                    onClick={() => onPlayingChange(!playing)}
                  />
                ) : (
                  <img
                    key={`${activeClip.id}:${activeUrl}`}
                    src={activeUrl}
                    alt={activeClip.label}
                    draggable={false}
                    style={{ filter: getPreviewCssFilter(activeClip) }}
                    onError={() => {
                      setMediaFailState((prev) => ({
                        key: activeMediaKey,
                        count: prev.key === activeMediaKey ? prev.count + 1 : 1,
                      }));
                    }}
                    onClick={() => onPlayingChange(!playing)}
                  />
                )}
              </div>
            ) : (
              <div className="otv-ve-stage-empty">
                <RiFilmLine size={28} aria-hidden="true" />
                <span>
                  {activeMediaExhausted
                    ? isZh
                      ? `无法预览「${activeClip?.label}」，请检查素材文件是否存在或重试`
                      : `Cannot preview “${activeClip?.label}”. Check the source file or retry.`
                    : timeline.clips.some((c) => c.track === 'video')
                      ? isZh
                        ? '当前播放头位置无画面片段'
                        : 'No visual clip at current playhead'
                      : isZh
                        ? '从左侧画布素材或资产库添加视频/图片到时间线'
                        : 'Add video or image clips from the media bin'}
                </span>
                {activeMediaExhausted && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => setMediaFailState({ key: activeMediaKey, count: 0 })}
                  >
                    <span>{isZh ? '重新加载预览' : 'Retry preview'}</span>
                  </Button>
                )}
              </div>
            )}

            {!media.waiting && snapshot.subtitles.length > 0 && (
              <div className="otv-ve-subtitle-overlay" aria-live="polite" style={{
                '--caption-white': subtitleInk.white,
                '--caption-black': subtitleInk.black,
                '--caption-classic-bar': subtitleInk.classicBar,
                '--caption-vivid-bar': subtitleInk.vividBar,
                '--caption-yellow': subtitleInk.yellow,
              } as React.CSSProperties}>
                {snapshot.subtitles.map((sub) => {
                  const styleKind = sub.style ?? timeline.defaultSubtitleStyle ?? 'classic';
                  return (
                    <div
                      key={sub.id}
                      className={`otv-ve-subtitle-cue style-${styleKind}`}
                    >
                      {sub.text}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="otv-ve-stage-badge">
              <span>{timeline.aspectRatio}</span>
              <span>·</span>
              <span>{timeline.resolution}</span>
              <span>·</span>
              <span>{timeline.fps}fps</span>
            </div>
          </div>
        </div>
      </div>

      {/* Hidden synced audio track elements */}
      <div className="otv-ve-hidden-audio" aria-hidden="true">
        {audioClips.map((clip) => {
          const src = resolveMediaSrc(projectId, clip);
          if (!src) return null;
          return (
            <audio
              key={`${clip.id}:${src}`}
              src={src}
              preload="auto"
              onLoadedMetadata={e => onResolveClipSourceDuration?.(clip.id, e.currentTarget.duration)}
              ref={(node) => {
                if (node) audioRefsMap.current.set(clip.id, node);
                else audioRefsMap.current.delete(clip.id);
              }}
            />
          );
        })}
      </div>

      <div className="otv-ve-transport">
        <div className="otv-ve-transport-group">
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={isZh ? '跳到开头' : 'Jump to start'}
            title={isZh ? '跳到开头' : 'Jump to start'}
            icon={<RiSkipBackLine size={14} aria-hidden="true" />}
            onClick={() => {
              onPlayingChange(false);
              playhead.setState(0);
            }}
          />
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={isZh ? '后退 0.1 秒' : 'Step -0.1s'}
            title={isZh ? '后退 0.1 秒 (←)' : 'Step -0.1s (←)'}
            icon={<RiArrowLeftSLine size={14} aria-hidden="true" />}
            onClick={() => {
              onPlayingChange(false);
              playhead.setState(Math.max(0, Number((playheadSec - 0.1).toFixed(2))));
            }}
          />
          <Button
            type="button"
            variant="primary"
            size="xs"
            disabled={totalDuration <= 0}
            aria-label={requestedPlaying ? (isZh ? '暂停' : 'Pause') : (isZh ? '播放' : 'Play')}
            title={isZh ? '播放 / 暂停 (Space)' : 'Play / Pause (Space)'}
            icon={requestedPlaying ? <RiPauseLine size={13} aria-hidden="true" /> : <RiPlayLine size={13} aria-hidden="true" />}
            onClick={() => {
              if (totalDuration <= 0) return;
              if (!requestedPlaying && playheadSec >= totalDuration - 0.05) {
                playhead.setState(0);
              }
              onPlayingChange(!requestedPlaying);
            }}
          >
            <span>{requestedPlaying ? (isZh ? '暂停' : 'Pause') : (isZh ? '播放' : 'Play')}</span>
          </Button>
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={isZh ? '前进 0.1 秒' : 'Step +0.1s'}
            title={isZh ? '前进 0.1 秒 (→)' : 'Step +0.1s (→)'}
            icon={<RiArrowRightSLine size={14} aria-hidden="true" />}
            onClick={() => {
              onPlayingChange(false);
              playhead.setState(Math.min(totalDuration, Number((playheadSec + 0.1).toFixed(2))));
            }}
          />
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={isZh ? '跳到结尾' : 'Jump to end'}
            title={isZh ? '跳到结尾' : 'Jump to end'}
            icon={<RiSkipForwardLine size={14} aria-hidden="true" />}
            onClick={() => {
              onPlayingChange(false);
              playhead.setState(totalDuration);
            }}
          />
        </div>

        <div className="otv-ve-timecode" title={isZh ? '当前时间 / 总时长' : 'Playhead / Duration'}>
          <span className="otv-ve-timecode-now">{formatTimecode(playheadSec, timeline.fps)}</span>
          <span className="otv-ve-timecode-sep">/</span>
          <span className="otv-ve-timecode-total">{formatTimecode(totalDuration, timeline.fps)}</span>
        </div>

        <div className="otv-ve-transport-group">
          <IconButton
            type="button"
            variant="ghost"
            className="otv-editor-toggle"
            data-active={muted}
            size="xs"
            aria-label={muted ? (isZh ? '取消静音' : 'Unmute preview') : (isZh ? '预览静音' : 'Mute preview')}
            title={muted ? (isZh ? '取消静音' : 'Unmute preview') : (isZh ? '预览静音' : 'Mute preview')}
            icon={muted ? <RiVolumeMuteLine size={14} aria-hidden="true" /> : <RiVolumeUpLine size={14} aria-hidden="true" />}
            onClick={onToggleMute}
          />
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            aria-label={isFullscreen ? (isZh ? '退出全屏' : 'Exit fullscreen') : (isZh ? '全屏预览' : 'Fullscreen preview')}
            title={isFullscreen ? (isZh ? '退出全屏' : 'Exit fullscreen') : (isZh ? '全屏预览' : 'Fullscreen preview')}
            icon={isFullscreen ? <RiCollapseDiagonalLine size={14} aria-hidden="true" /> : <RiExpandDiagonalLine size={14} aria-hidden="true" />}
            onClick={() => void toggleFullscreen()}
          />
        </div>
      </div>
    </div>
  );
};
