import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Group, LineSegments, Mesh, PerspectiveCamera, Vector3 } from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import {
  buildSrtFromCues,
  buildSrtFromShots,
  stitchClips,
  type StitchAudioInput,
  type StitchClipInput,
  type StitchOptions,
} from '../server/media/ffmpeg.ts';
import type {
  CanvasDocument,
  CanvasNode,
  EditorTimelineState,
  Stage3DCameraPin,
  Stage3DPropKind,
  Stage3DState,
} from '../shared/types.ts';
import {
  applyFormationActors,
  buildSceneFromPrompt,
  createCameraMarkerMesh,
  createProceduralPropMesh,
  focalLengthToFov,
  fovToFocalLength,
  PROP_CATALOG,
} from '../web/src/components/workbenches/director3d/sceneBuilder.ts';
import {
  cancelCameraDrag,
  syncCameraMarkers,
} from '../web/src/components/workbenches/director3d/cameraMarkers.ts';
import {
  applySourceDuration,
  buildExportTimeline,
  buildInitialTimelineFromCanvas,
  computeActualContentEndSec,
  computeFitPxPerSec,
  computeRulerTickStep,
  computeTimelineDuration,
  computeZoomedPxPerSec,
  createDurationReconciler,
  findActiveClipsAtTime,
  findSplittableClipAtTime,
  formatRulerTime,
  formatTimecode,
  getPreviewCssFilter,
  importSubtitlesFromCanvas,
  matchesMediaTarget,
  resolveMediaTrack,
  MAX_TIMELINE_PX_PER_SEC,
  MIN_TIMELINE_DURATION_SEC,
  MIN_TIMELINE_PX_PER_SEC,
  pxPerSecToZoomSlider,
  rippleCompactVideoTrack,
  splitClipAtTime,
  zoomSliderToPxPerSec,
} from '../web/src/components/workbenches/videoeditor/timelineUtils.ts';

function makeCanvasNode(
  id: string,
  type: CanvasNode['type'],
  x: number,
  data: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x, y: 0 },
    data: {
      label: data.label ?? id,
      nodeType: type,
      status: 'completed',
      ...data,
    },
  };
}

describe('Workbenches, Timeline & 3D Scene Builder Tests', () => {
  it('routes audio to the requested lane while preserving SFX on the shared A2 lane', () => {
    const audio = { kind: 'audio' } as const;
    assert.equal(resolveMediaTrack(audio, 'audio-bgm', 'audio-vo'), 'audio-bgm');
    assert.equal(resolveMediaTrack({ ...audio, role: 'bgm' }, 'audio-vo'), 'audio-vo');
    assert.equal(resolveMediaTrack({ ...audio, role: 'sfx' }, 'audio-bgm'), 'audio-sfx');
    assert.equal(resolveMediaTrack(audio, null), 'audio-vo');
    assert.equal(resolveMediaTrack(audio, null, 'audio-sfx'), 'audio-sfx');
    assert.equal(matchesMediaTarget('image', 'video'), true);
    assert.equal(matchesMediaTarget('audio', 'video'), false);
    assert.equal(matchesMediaTarget('video', 'audio-bgm'), false);
    assert.equal(matchesMediaTarget('audio', 'audio-vo'), true);
  });

  it('keeps hidden or blank subtitles out of both preview and export without losing edits', () => {
    const line = { id: 'line', startSec: 0, endSec: 2, text: 'Hello' };
    const blank = { ...line, id: 'draft', text: '  ' };
    const timeline: EditorTimelineState = {
      aspectRatio: '9:16', resolution: '720p', fps: 24, clips: [], subtitles: [line, blank],
    };
    assert.deepEqual(findActiveClipsAtTime(timeline, 1).subtitles, [line]);
    assert.deepEqual(buildExportTimeline(timeline).subtitles, [line]);
    for (const state of [{ ...timeline, burnSubtitles: false }, { ...timeline, subtitles: [blank] }]) {
      assert.deepEqual(findActiveClipsAtTime(state, 1).subtitles, []);
      assert.deepEqual(buildExportTimeline(state).subtitles, []);
      assert.equal(buildExportTimeline(state).burnSubtitles, false);
    }
    assert.deepEqual(timeline.subtitles, [line, blank]);
  });

  it('keeps unknown video and audio durations probeable when building a timeline', () => {
    const nodes = (['video', 'audio'] as const).map((kind, i) => makeCanvasNode(kind, kind, i * 100, {
      outputAssets: [{
        id: kind, name: kind, kind, relativePath: 'assets/' + kind, sourceProjectId: 'other',
        createdAt: '2026-01-01T00:00:00Z',
      }],
    }));
    const canvas = {
      id: 'main', projectId: 'current', name: 'Main', nodes, edges: [], createdAt: '', updatedAt: '',
    };
    const build = () => buildInitialTimelineFromCanvas('editor', canvas, 'current').clips;
    assert.deepEqual(build().map(c => [c.durationSec, c.sourceDurationSec]), [[5, undefined], [4, undefined]]);
    nodes[0].data.durationSec = 8;
    nodes[1].data.outputAssets![0].durationSec = 2;
    assert.deepEqual(build().map(c => [c.durationSec, c.sourceDurationSec]), [[8, undefined], [2, 2]]);
  });

  it('lets probes correct preview metadata without undoing a trim during the request', () => {
    const initial = {
      id: 'video', label: 'Video', track: 'video', kind: 'video', assetPath: 'assets/shot.mp4',
      startSec: 0, durationSec: 5, trimEndSec: 5,
    } as const;
    const temporary = applySourceDuration(initial, 6);
    assert.equal(applySourceDuration(temporary, 3, initial).durationSec, 3);
    const trimmed = { ...temporary, durationSec: 2, trimEndSec: 2 };
    assert.deepEqual(applySourceDuration(trimmed, 3, initial), { ...trimmed, sourceDurationSec: 3 });
    const preview = applySourceDuration(initial, 8);
    const backToFive = { ...preview, durationSec: 5, trimEndSec: 5 };
    assert.deepEqual(applySourceDuration(backToFive, 8, initial), backToFive);
    const short = { ...initial, durationSec: 2, trimEndSec: undefined };
    assert.deepEqual(applySourceDuration(short, 3, initial), { ...short, sourceDurationSec: 3 });
  });

  it('propagates duration corrections only along automatic contiguous runs on the same track', () => {
    const video = (id: string, startSec: number) => ({
      id, label: id, sourceNodeId: 'shots', track: 'video', kind: 'video', assetPath: id,
      startSec, durationSec: 5,
    } as const);
    const audio = { ...video('audio', 0), track: 'audio-vo', kind: 'audio', durationSec: 4 } as const;
    const clips = [
      video('a', 0), audio, video('b', 5), video('c', 10), video('gap', 16),
      video('overlap', 20), { ...video('manual', 25), sourceNodeId: undefined },
      { ...audio, id: 'audio-2', startSec: 4 },
    ];
    const durations = createDurationReconciler(clips);
    const preview = durations.reconcile(clips, c => c.id === 'a' ? 6 : undefined);
    assert.deepEqual(preview.map(c => c.startSec), [0, 0, 6, 11, 16, 20, 25, 4]);
    const probed = durations.reconcile(preview, c => c.id === 'a' ? 2 : c.id === 'audio' ? 3 : undefined);
    assert.deepEqual(probed.map(c => c.startSec), [0, 0, 2, 7, 16, 20, 25, 3]);
  });

  it('remembers manual trims and moves even when values return to their original defaults', () => {
    const first = {
      id: 'first', sourceNodeId: 'shots', label: 'Video', track: 'video', kind: 'video',
      assetPath: 'assets/shot.mp4', startSec: 0, durationSec: 5, trimEndSec: 5,
    } as const;
    const clips = [first, { ...first, id: 'second', startSec: 5 }, { ...first, id: 'third', startSec: 10 }];
    const durations = createDurationReconciler(clips);
    const edited = [{ ...first, durationSec: 2, trimEndSec: 2 }, clips[1], { ...clips[2], startSec: 12 }];
    durations.recordEdits(clips, edited);
    durations.recordEdits(edited, clips);
    const resolved = durations.reconcile(clips, () => 8);
    assert.deepEqual(resolved.map(c => [c.startSec, c.durationSec, c.sourceDurationSec]),
      [[0, 5, 8], [5, 8, 8], [10, 8, 8]]);
  });

  it('builds initial multi-track timeline from wired canvas nodes and falls back when unwired', () => {
    const scriptNode = makeCanvasNode('script-1', 'script', 100, {
      scriptShots: [
        {
          id: 's1',
          index: 1,
          title: 'Shot 1',
          scene: 'Rain alley',
          visualPrompt: 'Neon rain alley wide shot',
          dialogue: 'First line',
          durationSec: 3,
        },
        {
          id: 's2',
          index: 2,
          title: 'Shot 2',
          scene: 'Neon roof',
          visualPrompt: 'Rooftop silhouette in rain',
          dialogue: 'Second line',
          durationSec: 4,
        },
      ],
    });
    const vid1 = makeCanvasNode('vid-1', 'video', 300, {
      label: 'Shot 1',
      durationSec: 4,
      outputAssets: [
        {
          id: 'a-v1',
          relativePath: 'outputs/shot1.mp4',
          kind: 'video',
          name: 'shot1.mp4',
          durationSec: 4.5,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const img1 = makeCanvasNode('img-1', 'image', 200, {
      label: 'Cover Frame',
      outputAssets: [
        {
          id: 'a-i1',
          relativePath: 'outputs/frame0.png',
          kind: 'image',
          name: 'frame0.png',
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const unwiredVid = makeCanvasNode('vid-unwired', 'video', 400, {
      label: 'Extra Clip',
      outputAssets: [
        {
          id: 'a-v2',
          relativePath: 'outputs/extra.mp4',
          kind: 'video',
          name: 'extra.mp4',
          durationSec: 6,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const voNode = makeCanvasNode('aud-vo', 'audio', 320, {
      label: 'VO Track',
      mode: 'text-to-speech',
      outputAssets: [
        {
          id: 'a-vo',
          relativePath: 'outputs/vo.mp3',
          kind: 'audio',
          name: 'vo.mp3',
          durationSec: 2.5,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const bgmNode = makeCanvasNode('aud-bgm', 'audio', 350, {
      label: 'BGM Track',
      audioTrackKind: 'bgm',
      outputAssets: [
        {
          id: 'a-bgm',
          relativePath: 'outputs/bgm.mp3',
          kind: 'audio',
          role: 'bgm',
          name: 'bgm.mp3',
          durationSec: 10,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const sfxNode = makeCanvasNode('aud-sfx', 'audio', 380, {
      label: 'SFX Track',
      mode: 'text-to-sfx',
      outputAssets: [
        {
          id: 'a-sfx',
          relativePath: 'outputs/sfx.wav',
          kind: 'audio',
          name: 'sfx.wav',
          durationSec: 1.5,
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });
    const editorNode = makeCanvasNode('editor-1', 'editor', 600, {
      aspectRatio: '16:9',
      fps: 30,
      resolution: '1080p',
      outputAssets: [
        {
          id: 'a-out',
          relativePath: 'outputs/final.mp4',
          kind: 'video',
          name: 'final.mp4',
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    });

    const wiredCanvas: CanvasDocument = {
      id: 'canvas-1',
      projectId: 'proj-1',
      name: 'Main',
      nodes: [scriptNode, img1, vid1, unwiredVid, voNode, bgmNode, sfxNode, editorNode],
      edges: [
        { id: 'e1', source: 'img-1', target: 'editor-1' },
        { id: 'e2', source: 'vid-1', target: 'editor-1' },
        { id: 'e3', source: 'aud-vo', target: 'editor-1' },
        { id: 'e4', source: 'aud-bgm', target: 'editor-1' },
        { id: 'e5', source: 'aud-sfx', target: 'editor-1' },
      ],
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const timeline = buildInitialTimelineFromCanvas('editor-1', wiredCanvas, 'proj-1');
    assert.equal(timeline.aspectRatio, '16:9');
    assert.equal(timeline.fps, 30);
    assert.equal(timeline.resolution, '1080p');
    assert.equal(timeline.lastRenderedAssetPath, 'outputs/final.mp4');
    assert.equal(timeline.burnSubtitles, true);

    // Wired only -> unwiredVid should not be included
    const videoClips = timeline.clips.filter((c) => c.track === 'video');
    assert.equal(videoClips.length, 2);
    assert.equal(videoClips[0].assetPath, 'outputs/frame0.png');
    assert.equal(videoClips[0].startSec, 0);
    assert.equal(videoClips[0].durationSec, 3);
    assert.equal(videoClips[1].assetPath, 'outputs/shot1.mp4');
    assert.equal(videoClips[1].startSec, 3);
    assert.equal(videoClips[1].durationSec, 4.5);
    assert.match(videoClips[0].thumbnailUrl ?? '', /\/api\/projects\/proj-1\/assets\//);

    const voClip = timeline.clips.find((c) => c.track === 'audio-vo');
    const bgmClip = timeline.clips.find((c) => c.track === 'audio-bgm');
    const sfxClip = timeline.clips.find((c) => c.track === 'audio-sfx');
    assert.equal(voClip?.volume, 1);
    assert.equal(bgmClip?.volume, 0.25);
    assert.equal(sfxClip?.volume, 0.8);

    assert.equal(timeline.subtitles.length, 2);
    assert.equal(timeline.subtitles[0].startSec, 0);
    assert.equal(timeline.subtitles[0].endSec, 2.85);
    assert.equal(timeline.subtitles[1].startSec, 3);
    assert.equal(timeline.subtitles[1].endSec, 6.85);

    // Unwired fallback gathers all visual/audio nodes except editorNode itself
    const unwiredCanvas: CanvasDocument = {
      ...wiredCanvas,
      edges: [],
    };
    const fallbackTimeline = buildInitialTimelineFromCanvas('editor-1', unwiredCanvas);
    assert.equal(fallbackTimeline.clips.filter((c) => c.track === 'video').length, 3);
  });

  it('computes timeline duration, splits clips with speed-aware trims, and ripple-compacts gaps', () => {
    const emptyDur = computeTimelineDuration({ clips: [], subtitles: [] });
    assert.equal(emptyDur, MIN_TIMELINE_DURATION_SEC);

    const clips = [
      {
        id: 'c1',
        label: 'Clip 1',
        track: 'video' as const,
        assetPath: 'v1.mp4',
        kind: 'video' as const,
        startSec: 2,
        durationSec: 4,
        trimStartSec: 1,
        trimEndSec: 9,
        speed: 2,
        transitionIn: 'fade' as const,
      },
      {
        id: 'c2',
        label: 'Clip 2',
        track: 'video' as const,
        assetPath: 'v2.mp4',
        kind: 'video' as const,
        startSec: 9,
        durationSec: 3,
      },
      {
        id: 'a1',
        label: 'VO 1',
        track: 'audio-vo' as const,
        assetPath: 'vo.mp3',
        kind: 'audio' as const,
        startSec: 5,
        durationSec: 2,
      },
    ];

    assert.equal(
      computeTimelineDuration({
        clips,
        subtitles: [{ id: 'sub1', startSec: 10, endSec: 14.5, text: 'Ending card' }],
      }),
      14.5,
    );

    // Split c1 at 3.5s -> left 1.5s (source 1..4), right 2.5s (source 4..9), transitionIn cleared
    const afterSplit = splitClipAtTime(clips, 'c1', 3.5);
    assert.equal(afterSplit.length, 4);
    assert.equal(afterSplit[0].durationSec, 1.5);
    assert.equal(afterSplit[0].trimStartSec, 1);
    assert.equal(afterSplit[0].trimEndSec, 4);
    assert.equal(afterSplit[1].startSec, 3.5);
    assert.equal(afterSplit[1].durationSec, 2.5);
    assert.equal(afterSplit[1].trimStartSec, 4);
    assert.equal(afterSplit[1].trimEndSec, 9);
    assert.equal(afterSplit[1].transitionIn, 'none');

    // Out-of-bounds split leaves clips untouched
    assert.equal(splitClipAtTime(clips, 'c1', 2.02).length, 3);
    assert.equal(splitClipAtTime(clips, 'missing', 3.5).length, 3);

    // Ripple compact removes gaps on video track while leaving audio track untouched
    const compacted = rippleCompactVideoTrack(afterSplit);
    const compactedVideos = compacted.filter((c) => c.track === 'video');
    assert.deepEqual(
      compactedVideos.map((c) => ({ id: c.id, start: c.startSec, dur: c.durationSec })),
      [
        { id: 'c1', start: 0, dur: 1.5 },
        { id: afterSplit[1].id, start: 1.5, dur: 2.5 },
        { id: 'c2', start: 4, dur: 3 },
      ],
    );
    const audioAfter = compacted.find((c) => c.id === 'a1');
    assert.equal(audioAfter?.startSec, 5);
  });

  it('finds active clips, transitions, subtitles, CSS filters, and imports script subtitles', () => {
    const timeline: Pick<EditorTimelineState, 'clips' | 'subtitles'> = {
      clips: [
        {
          id: 'v1',
          label: 'V1',
          track: 'video',
          assetPath: 'v1.mp4',
          kind: 'video',
          startSec: 0,
          durationSec: 4,
        },
        {
          id: 'v2',
          label: 'V2',
          track: 'video',
          assetPath: 'v2.mp4',
          kind: 'video',
          startSec: 4,
          durationSec: 4,
          transitionIn: 'dissolve',
          transitionDurationSec: 1,
        },
        {
          id: 'vo1',
          label: 'VO',
          track: 'audio-vo',
          assetPath: 'vo.mp3',
          kind: 'audio',
          startSec: 3.5,
          durationSec: 2,
          muted: false,
        },
        {
          id: 'bgm-muted',
          label: 'Muted BGM',
          track: 'audio-bgm',
          assetPath: 'bgm.mp3',
          kind: 'audio',
          startSec: 0,
          durationSec: 8,
          muted: true,
        },
      ],
      subtitles: [
        { id: 's1', startSec: 1, endSec: 4.8, text: 'Active line' },
        { id: 's2', startSec: 5, endSec: 6, text: '   ' },
      ],
    };

    // Inside transition window (4.0s .. 5.0s)
    const duringTrans = findActiveClipsAtTime(timeline, 4.5);
    assert.equal(duringTrans.video.activeClip?.id, 'v2');
    assert.equal(duringTrans.video.outgoingClip?.id, 'v1');
    assert.equal(duringTrans.video.transitionType, 'dissolve');
    assert.equal(duringTrans.video.transitionProgress, 0.5);
    assert.deepEqual(
      duringTrans.audioClips.map((a) => a.id),
      ['vo1'],
    );
    assert.deepEqual(
      duringTrans.subtitles.map((s) => s.id),
      ['s1'],
    );

    for (const tiny of [
      { ...timeline.clips[1], durationSec: 0.1 },
      { ...timeline.clips[1], durationSec: 0.2, trimStartSec: 1, trimEndSec: 1.2, speed: 2 },
    ]) {
      const next = { ...timeline.clips[1], id: 'v3', startSec: tiny.startSec + tiny.durationSec };
      const shortTimeline = { ...timeline, clips: [timeline.clips[0], tiny, next] };
      for (const clip of [tiny, next]) {
        const { video } = findActiveClipsAtTime(shortTimeline, clip.startSec + 0.05);
        assert.equal(video.activeClip?.id, clip.id);
        assert.equal(video.transitionType, 'none');
        assert.equal(video.outgoingClip, null);
      }
    }

    const fast = { ...timeline.clips[1], durationSec: 0.2, trimStartSec: 1, trimEndSec: 1.4, speed: 2 };
    const fastTimeline = { ...timeline, clips: [timeline.clips[0], fast] };
    assert.equal(findActiveClipsAtTime(fastTimeline, 4.05).video.transitionType, 'dissolve');

    // Past transition window
    const afterTrans = findActiveClipsAtTime(timeline, 5.5);
    assert.equal(afterTrans.video.activeClip?.id, 'v2');
    assert.equal(afterTrans.video.outgoingClip, null);
    assert.equal(afterTrans.video.transitionType, 'none');
    assert.equal(afterTrans.video.transitionProgress, 0);

    // Preview CSS filters
    assert.equal(getPreviewCssFilter({ filterPreset: 'none' }), 'none');
    assert.equal(getPreviewCssFilter({ filterPreset: 'noir' }), 'grayscale(1) contrast(1.15)');
    assert.equal(
      getPreviewCssFilter({
        filterPreset: 'cinema',
        brightness: 0.2,
        contrast: 1.1,
        saturation: 0.8,
      }),
      'contrast(1.08) saturate(0.92) brightness(1.200) contrast(1.100) saturate(0.800)',
    );
    assert.equal(formatTimecode(65.5, 24), '01:05.12');

    // Script subtitle import orders left-to-right and skips empty dialogue
    const imported = importSubtitlesFromCanvas({
      nodes: [
        makeCanvasNode('s-right', 'script', 400, {
          scriptShots: [
            {
              id: 'r1',
              index: 1,
              title: 'Right 1',
              scene: 'End',
              visualPrompt: 'Closing shot',
              dialogue: 'Line B',
              durationSec: 3,
            },
          ],
        }),
        makeCanvasNode('s-left', 'script', 100, {
          scriptShots: [
            {
              id: 'l2',
              index: 2,
              title: 'Left 2',
              scene: 'Mid',
              visualPrompt: 'Silent middle beat',
              dialogue: '',
              durationSec: 2,
            },
            {
              id: 'l1',
              index: 1,
              title: 'Left 1',
              scene: 'Start',
              visualPrompt: 'Opening shot',
              dialogue: 'Line A',
              durationSec: 2.5,
            },
          ],
        }),
      ],
    });
    assert.equal(imported.length, 2);
    assert.equal(imported[0].text, 'Line A');
    assert.equal(imported[0].startSec, 0);
    assert.equal(imported[1].text, 'Line B');
    assert.equal(imported[1].startSec, 4.5);
  });

  it('validates 3D sceneBuilder focal length math, prompt parsing, formations, and Three meshes', () => {
    const fov35 = focalLengthToFov(35);
    assert.ok(fov35 > 35 && fov35 < 42);
    assert.equal(fovToFocalLength(fov35), 35);
    assert.equal(focalLengthToFov(1), focalLengthToFov(10));
    assert.equal(fovToFocalLength(500), fovToFocalLength(115));

    const cyberScene = buildSceneFromPrompt('赛博霓虹雨夜追逐三人俯拍镜头', true);
    assert.equal(cyberScene.lightingPreset, 'cyber');
    assert.equal(cyberScene.suggestedScultaPresetId, 'cyber-street-lamp');
    assert.equal(cyberScene.actors.length, 3);
    assert.equal(cyberScene.cameras.length, 4);
    assert.ok(cyberScene.cameras[2].label.includes('俯拍'));
    assert.ok(cyberScene.props.some((p) => p.kind === 'pillar'));

    const pavilionScene = buildSceneFromPrompt('Ancient palace sunset standoff solo', false);
    assert.equal(pavilionScene.lightingPreset, 'golden');
    assert.equal(pavilionScene.suggestedScultaPresetId, 'tang-pavilion-base');
    assert.equal(pavilionScene.actors.length, 1);
    assert.equal(pavilionScene.actors[0].posePreset, 'action');

    const overflowFormed = applyFormationActors(
      [
        { id: 'a1', label: 'A1', color: '#22d3ee', position: [0, 0, 0] },
        { id: 'a2', label: 'A2', color: '#fb7185', position: [0, 0, 0] },
        { id: 'a3', label: 'A3', color: '#f5b942', position: [0, 0, 0] },
        { id: 'a4', label: 'A4', color: '#a78bfa', position: [0, 0, 0] },
      ],
      'standoff',
    );
    assert.equal(overflowFormed.length, 4);
    assert.equal(overflowFormed[0].posePreset, 'action');
    assert.ok(overflowFormed[3].position[2] < -1.4);

    // Every Stage3DPropKind constructs cleanly in Node without WebGL
    const allPropKinds: Stage3DPropKind[] = [
      ...PROP_CATALOG.map((item) => item.kind),
      'glb',
    ];
    for (const kind of allPropKinds) {
      const group = createProceduralPropMesh({
        id: `p-${kind}`,
        label: kind,
        kind,
        position: [1, 0, -1],
        rotation: [0, 0.5, 0],
        scale: [1, 1, 1],
        color: '#64748b',
        visible: true,
      });
      assert.equal(group.userData.entityKind, 'prop');
      assert.equal(group.userData.entityId, `p-${kind}`);
      assert.ok(group.children.length > 0);
    }

    const camGroup = createCameraMarkerMesh(cyberScene.cameras[0], true, false);
    assert.equal(camGroup.userData.entityKind, 'camera');
    assert.equal(camGroup.userData.entityId, cyberScene.cameras[0].id);
    assert.equal(camGroup.children.length, 3);
  });

  it('keeps the dragged camera aimed at its target and detaches before removal', () => {
    const group = new Group();
    const controls = new TransformControls(new PerspectiveCamera());
    const pin: Stage3DCameraPin = {
      id: 'a', label: 'A', position: [1, 2, 3], target: [0, 0, 0],
    };
    const other = { ...pin, id: 'b' };
    const sync = (pins: Stage3DCameraPin[]) =>
      syncCameraMarkers(group, controls, pins, pin.id, pin.id);
    sync([pin, other]);
    const marker = group.children.find((obj) => obj.userData.entityId === pin.id);
    const sibling = group.children.find((obj) => obj.userData.entityId === other.id);
    assert.ok(marker && sibling);
    const body = marker.children.find((child) => child instanceof Mesh);
    assert.ok(body);
    let disposed = false;
    body.geometry.addEventListener('dispose', () => { disposed = true; });
    marker.addEventListener('removed', () => assert.notEqual(controls.object, marker));
    controls.attach(marker);
    controls.dragging = true;
    marker.position.x = 5.1234;
    for (const x of [2, 3, 5.123]) {
      sync([{ ...pin, position: [x, 2, 3] }, other]);
      assert.equal(controls.object, marker);
      assert.equal(marker.parent, group);
      assert.equal(sibling.parent, group);
      assert.equal(marker.position.x, 5.1234);
      assert.equal(disposed, false);
    }
    controls.dragging = false;
    // An unchanged rounded position on release doesn't trigger another sync.
    const direction = new Vector3(...pin.target).sub(marker.position).normalize();
    assert.ok(marker.getWorldDirection(new Vector3()).distanceTo(direction) < 1e-6);
    sync([pin, other]);
    assert.equal(marker.position.x, pin.position[0]);
    assert.equal(controls.object, marker);
    sync([other]);
    assert.equal(controls.object, undefined);
    assert.equal(disposed, true);
    assert.equal(sibling.parent, group);
  });

  it('keeps camera history restores intact through the remaining pointer events', () => {
    const group = new Group();
    const controls = new TransformControls(new PerspectiveCamera());
    const pin: Stage3DCameraPin = {
      id: 'a', label: 'A', position: [1, 2, 3], target: [0, 0, 0],
    };
    const sync = (camera: Stage3DCameraPin) => {
      syncCameraMarkers(group, controls, [camera], pin.id, pin.id);
      controls.attach(group.children[0]);
    };
    const writes: number[] = [];
    controls.addEventListener('dragging-changed', ({ value }) => {
      if (!value && controls.object) writes.push(controls.object.position.x);
    });
    sync(pin);
    for (const x of [-4, 1]) {
      controls.dragging = true;
      controls.object.position.x = 1.783;
      cancelCameraDrag(controls);
      sync({ ...pin, position: [x, 2, 3] });
      controls.pointerMove(null);
      controls.pointerUp(null);
      assert.equal(controls.object.position.x, x);
      assert.deepEqual(writes, []);
    }
    controls.dragging = true;
    controls.object.position.x = 5;
    controls.pointerUp(null);
    assert.deepEqual(writes, [5]);
  });

  it('restores the framing guide even when history changes only the lens', () => {
    const group = new Group();
    const controls = new TransformControls(new PerspectiveCamera());
    const pin: Stage3DCameraPin = {
      id: 'a', label: 'A', position: [1, 2, 3], target: [0, 0, 0], fov: 45,
    };
    syncCameraMarkers(group, controls, [pin]);
    controls.attach(group.children[0]);
    controls.dragging = true;
    cancelCameraDrag(controls);
    syncCameraMarkers(group, controls, [{ ...pin, fov: 60, aspectRatio: '9:16' }]);
    controls.pointerUp(null);
    const guide = group.children[0].children.find((child) => child instanceof LineSegments);
    assert.ok(guide);
    guide.geometry.computeBoundingBox();
    const corner = guide.geometry.boundingBox?.max;
    assert.ok(corner);
    assert.ok(Math.abs(corner.x / corner.y - 9 / 16) < 1e-6);
    assert.ok(Math.abs(corner.y / corner.z - Math.tan(Math.PI / 6)) < 1e-6);
  });

  it('cleans up every camera marker when saved IDs are duplicated or missing', () => {
    for (const id of ['duplicate', undefined]) {
      const group = new Group();
      const controls = new TransformControls(new PerspectiveCamera());
      const pin = { id, label: 'A', position: [1, 2, 3], target: [0, 0, 0] };
      const cameras: Stage3DCameraPin[] = JSON.parse(JSON.stringify([pin, pin]));
      syncCameraMarkers(group, controls, cameras);
      controls.attach(group.children[0]);
      for (let i = 0; i < 10; i++) syncCameraMarkers(group, controls, cameras);
      assert.equal(group.children.length, 2);
      syncCameraMarkers(group, controls, []);
      assert.equal(group.children.length, 0);
      assert.equal(controls.object, undefined);
    }
  });

  it('keeps a paragraph break inside one SRT cue', () => {
    assert.equal(
      buildSrtFromCues([
        { startSec: 0, endSec: 2, text: 'First line\n\nSecond line\r\n \r\nThird line\rFourth line' },
        { startSec: 2, endSec: 3, text: '中文 字幕\n\u3000\n\u3000\u00a0缩进' },
      ]),
      '1\n00:00:00,000 --> 00:00:02,000\nFirst line\nSecond line\nThird line\nFourth line\n\n'
        + '2\n00:00:02,000 --> 00:00:03,000\n中文 字幕\n\u3000\u00a0缩进\n',
    );
    assert.equal(
      buildSrtFromShots([{ scene: 'A rooftop.\n\nRain falls.' }], [3]),
      '1\n00:00:00,000 --> 00:00:02,850\nA rooftop.\nRain falls.\n',
    );
  });

  it('builds SRT subtitles and validates FFmpeg stitch contracts', async () => {
    const srtFromCues = buildSrtFromCues([
      { startSec: 0, endSec: 1.25, text: 'Hello world' },
      { startSec: 2, endSec: 2.1, text: 'Short cue' },
      { startSec: 3, endSec: 4, text: '   ' },
    ]);
    assert.match(srtFromCues, /^1\n00:00:00,000 --> 00:00:01,250\nHello world/);
    assert.match(srtFromCues, /2\n00:00:02,000 --> 00:00:02,500\nShort cue/);
    assert.doesNotMatch(srtFromCues, /^3\n/m);

    const srtFromShots = buildSrtFromShots(
      [
        { dialogue: 'First line', scene: 'Scene 1', durationSec: 4 },
        { scene: 'Silent visual beat', durationSec: 3 },
      ],
      [2.5, 3],
    );
    assert.match(srtFromShots, /00:00:00,000 --> 00:00:02,350\nFirst line/);
    assert.match(srtFromShots, /00:00:02,500 --> 00:00:05,350\nSilent visual beat/);

    const clipContract: StitchClipInput = {
      path: '/tmp/clip1.mp4',
      durationSec: 4,
      trimStartSec: 0.5,
      trimEndSec: 4.5,
      speed: 1.5,
      volume: 0.8,
      muted: false,
      brightness: 0.1,
      contrast: 1.1,
      saturation: 1.2,
      filterPreset: 'cinema',
      transitionIn: 'fade',
      transitionDurationSec: 0.5,
    };
    const audioContract: StitchAudioInput = {
      path: '/tmp/bgm.mp3',
      role: 'bgm',
      startSec: 0,
      trimStartSec: 1,
      durationSec: 4,
      volume: 0.25,
      muted: false,
    };
    const optsContract: StitchOptions = {
      clips: [clipContract],
      audioTracks: [audioContract],
      outputPath: '/tmp/out.mp4',
      width: 1920,
      height: 1080,
      fps: 24,
      keepClipAudio: true,
    };
    assert.equal(optsContract.clips.length, 1);
    assert.equal(optsContract.audioTracks?.length, 1);

    await assert.rejects(
      () => stitchClips({ clips: [], outputPath: '/tmp/unused.mp4' }),
      /requires at least one input clip/,
    );
  });

  it('round-trips Stage3DState and EditorTimelineState schemas cleanly through JSON', () => {
    const stage3d: Stage3DState = {
      presetId: 'cyber-street-lamp',
      lightingPreset: 'cyber',
      showGrid: true,
      activeCameraId: 'cam-1',
      backdropImagePath: 'inputs/sky.jpg',
      scenePrompt: 'Neon rain alley',
      keyLightAngle: 45,
      ambientIntensity: 0.7,
      cameras: [
        {
          id: 'cam-1',
          label: 'Cam 1',
          position: [3, 2, 4],
          target: [0, 1, 0],
          fov: 37.8,
          aspectRatio: '2.39:1',
          focalLengthMm: 35,
          shotPreset: 'ms',
        },
      ],
      actors: [
        {
          id: 'actor-1',
          label: 'Hero',
          color: '#22d3ee',
          position: [0, 0, 0],
          rotationY: 0.5,
          rotation: [0, 0.5, 0],
          scale: [1, 1, 1],
          uniformScale: 1.05,
          visible: true,
          posePreset: 'dialogue',
          poseJoints: {
            headYaw: 0.2,
            leftArmRaise: 0.4,
          },
        },
      ],
      props: [
        {
          id: 'prop-1',
          label: 'Desk',
          kind: 'desk',
          position: [0, 0, -1],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          color: '#78716c',
          visible: true,
        },
      ],
      snapshots: [
        {
          id: 'snap-1',
          cameraId: 'cam-1',
          label: 'Cam 1 Shot',
          assetPath: 'outputs/cam1.png',
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    };

    const editorTimeline: EditorTimelineState = {
      aspectRatio: '16:9',
      fps: 24,
      resolution: '1080p',
      burnSubtitles: true,
      keepClipAudio: true,
      lastRenderedAssetPath: 'outputs/final.mp4',
      clips: [
        {
          id: 'clip-1',
          label: 'Shot 1',
          track: 'video',
          assetPath: 'outputs/shot1.mp4',
          kind: 'video',
          startSec: 0,
          durationSec: 4,
          trimStartSec: 0,
          trimEndSec: 4,
          speed: 1,
          volume: 1,
          muted: false,
          brightness: 0,
          contrast: 1,
          saturation: 1,
          filterPreset: 'vivid',
          transitionIn: 'wipeleft',
          transitionDurationSec: 0.5,
          sourceNodeId: 'vid-1',
        },
      ],
      subtitles: [{ id: 'sub-1', startSec: 0, endSec: 2, text: 'Opening title' }],
    };

    const doc: CanvasDocument = {
      id: 'canvas-rt',
      projectId: 'proj-rt',
      name: 'Roundtrip',
      nodes: [
        makeCanvasNode('stage-1', 'stage3d', 0, { stage3d }),
        makeCanvasNode('editor-1', 'editor', 300, { editorTimeline }),
      ],
      edges: [{ id: 'e-1', source: 'stage-1', target: 'editor-1' }],
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const decoded = JSON.parse(JSON.stringify(doc)) as CanvasDocument;
    assert.deepEqual(decoded.nodes[0].data.stage3d, stage3d);
    assert.deepEqual(decoded.nodes[1].data.editorTimeline, editorTimeline);
  });

  it('supports logarithmic timeline zoom, wheel scaling, fit-all, dynamic ruler ticks, and splittable clip resolution', () => {
    // Logarithmic zoom slider round-trip and boundary clamping
    assert.equal(pxPerSecToZoomSlider(MIN_TIMELINE_PX_PER_SEC), 0);
    assert.equal(pxPerSecToZoomSlider(MAX_TIMELINE_PX_PER_SEC), 100);
    assert.equal(zoomSliderToPxPerSec(0), MIN_TIMELINE_PX_PER_SEC);
    assert.equal(zoomSliderToPxPerSec(100), MAX_TIMELINE_PX_PER_SEC);
    const midPx = zoomSliderToPxPerSec(50);
    assert.ok(midPx > 40 && midPx < 90);
    assert.ok(Math.abs(pxPerSecToZoomSlider(midPx) - 50) <= 1);

    // Multiplicative wheel zoom: negative deltaY zooms in, positive deltaY zooms out
    const zoomedIn = computeZoomedPxPerSec(72, -120);
    const zoomedOut = computeZoomedPxPerSec(72, 120);
    assert.ok(zoomedIn > 72);
    assert.ok(zoomedOut < 72);
    assert.equal(computeZoomedPxPerSec(MIN_TIMELINE_PX_PER_SEC, 500), MIN_TIMELINE_PX_PER_SEC);
    assert.equal(computeZoomedPxPerSec(MAX_TIMELINE_PX_PER_SEC, -500), MAX_TIMELINE_PX_PER_SEC);

    // Actual content end & fit-all for short (0.3s), normal (12s), and long (180s) spans
    assert.equal(computeActualContentEndSec({ clips: [], subtitles: [] }), 0);
    const shortEnd = computeActualContentEndSec({
      clips: [
        {
          id: 'short',
          label: 'Short',
          track: 'video',
          assetPath: 'short.mp4',
          kind: 'video',
          startSec: 0,
          durationSec: 0.3,
        },
      ],
      subtitles: [],
    });
    assert.equal(shortEnd, 0.3);
    assert.equal(computeFitPxPerSec(shortEnd, 800), MAX_TIMELINE_PX_PER_SEC);
    const normalFit = computeFitPxPerSec(12, 800);
    assert.ok(normalFit > 45 && normalFit < 70);
    const longFit = computeFitPxPerSec(180, 800);
    assert.equal(longFit, MIN_TIMELINE_PX_PER_SEC);

    // Dynamic ruler tick steps and time labels across zoom extremes
    const zoomedOutStep = computeRulerTickStep(6);
    assert.ok(zoomedOutStep.majorSec >= 10);
    assert.equal(formatRulerTime(65, zoomedOutStep.majorSec), '1:05');

    const zoomedInStep = computeRulerTickStep(400);
    assert.ok(zoomedInStep.majorSec < 1);
    assert.equal(formatRulerTime(1.4, zoomedInStep.majorSec), '0:01.4');

    // Splittable clip resolution: prefers selected clip, falls back to V1 under playhead, respects 0.1s margin
    const splitClips = [
      {
        id: 'v1',
        label: 'V1',
        track: 'video' as const,
        assetPath: 'v1.mp4',
        kind: 'video' as const,
        startSec: 0,
        durationSec: 4,
      },
      {
        id: 'vo1',
        label: 'VO1',
        track: 'audio-vo' as const,
        assetPath: 'vo1.mp3',
        kind: 'audio' as const,
        startSec: 1,
        durationSec: 5,
      },
    ];
    assert.equal(findSplittableClipAtTime(splitClips, 2, null)?.id, 'v1');
    assert.equal(findSplittableClipAtTime(splitClips, 2, 'vo1')?.id, 'vo1');
    assert.equal(findSplittableClipAtTime(splitClips, 0.05, 'v1'), null);
    assert.equal(findSplittableClipAtTime(splitClips, 4.5, 'v1')?.id, 'vo1');
  });
});
