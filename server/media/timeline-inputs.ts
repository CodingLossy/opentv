import type { CanvasDocument, EditorTimelineClip, EditorTimelineState, ProjectMetadata } from '../../shared/types.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { resolveStitchAsset } from './asset-access.ts';
import type { StitchAudioInput, StitchClipInput } from './ffmpeg.ts';
import { cacheTimelineMedia } from './template-media.ts';

export async function resolveTimelineInputs(
  store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, timeline: EditorTimelineState,
  visuals: EditorTimelineClip[], signal: AbortSignal, access: ProjectAccess,
) {
  const projectId = project.id;
  const clips: StitchClipInput[] = [];
  const audio: StitchAudioInput[] = [];
  const videoTimelineClips = visuals.sort((a, b) => a.startSec - b.startSec);
  const resolveClipPath = async (clip: EditorTimelineClip) => {
    const owner = clip.sourceProjectId || projectId;
    if (!access(owner)) throw new Error('Asset not found');
    if (clip.assetPath?.startsWith('remote/') && clip.kind !== 'image') {
      return (await cacheTimelineMedia(store, project, canvas, clip, signal, access)).file;
    }
    return store.resolveAssetAbsolutePath(owner, clip.assetPath);
  };

  for (const cl of videoTimelineClips) {
    const abs = await resolveStitchAsset(() => resolveClipPath(cl));
    clips.push({
      path: abs,
      trimStartSec: cl.trimStartSec,
      trimEndSec: cl.trimEndSec,
      durationSec: cl.durationSec,
      speed: cl.speed,
      volume: cl.volume,
      muted: cl.muted,
      brightness: cl.brightness,
      contrast: cl.contrast,
      saturation: cl.saturation,
      filterPreset: cl.filterPreset,
      transitionIn: cl.transitionIn,
      transitionDurationSec: cl.transitionDurationSec,
    });
  }

  for (const cl of timeline.clips) {
    if (cl.track === 'video' || cl.muted) continue;
    const abs = await resolveStitchAsset(() => resolveClipPath(cl));
    const role: 'voiceover' | 'bgm' | 'sfx' =
      cl.track === 'audio-bgm' ? 'bgm' : cl.track === 'audio-sfx' ? 'sfx' : 'voiceover';
    audio.push({
      path: abs,
      role,
      startSec: cl.startSec,
      trimStartSec: cl.trimStartSec,
      durationSec: cl.durationSec,
      volume: cl.volume ?? (role === 'bgm' ? 0.25 : 1.0),
    });
  }

  return { clips, audio };
}
