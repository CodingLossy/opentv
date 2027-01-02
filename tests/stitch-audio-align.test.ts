import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { orderStitchAudioTracks, type StitchOrderableAudioTrack } from '../shared/stitch-sources.ts';
import type { CanvasNode } from '../shared/types.ts';
import { buildEditorSrt, ffmpegMedia, parsePacketEnd, streamDurationSec, type MediaProbeResult, type StitchAudioInput, type StitchClipInput } from '../server/media/ffmpeg.ts';
import { planSequentialAudioTimings } from '../server/media/stitch-audio-align.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { makeValidWav, VALID_MP4_BUFFER } from './fixtures/media.ts';

interface Spec extends StitchOrderableAudioTrack {
  id: string;
  dur: number;
}

function schedule(clips: number[], specs: Spec[]) {
  const clipStartTimes: number[] = [];
  let totalClipSec = 0;
  for (const dur of clips) {
    clipStartTimes.push(Number(totalClipSec.toFixed(3)));
    totalClipSec += dur;
  }
  const ordered = orderStitchAudioTracks(specs);
  const voiceDurs = new Map<number, number>();
  const inputs: StitchAudioInput[] = ordered.map((track, idx) => {
    if (track.role !== 'bgm' && track.role !== 'sfx') voiceDurs.set(idx, track.dur);
    return {
      path: `${track.id}.wav`,
      role: track.role ?? 'voiceover',
      ...(track.clipIndex !== undefined ? { clipIndex: track.clipIndex } : {}),
      ...(track.preferredClipIndex !== undefined ? { preferredClipIndex: track.preferredClipIndex } : {}),
      ...(track.fitBeforeClipIndex !== undefined ? { fitBeforeClipIndex: track.fitBeforeClipIndex } : {}),
      ...(track.packBeforeNextClip ? { packBeforeNextClip: true } : {}),
      ...(track.packIfTruncated ? { packIfTruncated: true } : {}),
      ...(track.allowEarlierGap ? { allowEarlierGap: true } : {}),
      ...(track.standalone ? { standalone: true } : {}),
      ...(track.origIndex !== undefined ? { origIndex: track.origIndex } : {}),
    };
  });
  return planSequentialAudioTimings(clipStartTimes, totalClipSec, inputs, voiceDurs)
    .map(track => [track.path.replace(/\.wav$/, ''), track.startSec] as const);
}

describe('planSequentialAudioTimings', () => {
  it('places deferred trailing standalone narration in an earlier opening gap without moving bound dialogue', () => {
    const timed = schedule([2, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 2], ['X', 3], ['Y', 0]]);
  });

  it('preserves relative order across multiple trailing standalone narrations moved into an earlier gap', () => {
    const timed = schedule([2, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 0.5, clipIndex: 1 },
      { id: 'Y1', dur: 0.5 },
      { id: 'Y2', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 2], ['X', 2.5], ['Y1', 0], ['Y2', 0.5]]);
  });

  it('uses an available middle gap between bound cuts without overlapping prior dialogue', () => {
    const timed = schedule([1, 2, 2], [
      { id: 'A', dur: 1, clipIndex: 0 },
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 2 },
      { id: 'Y', dur: 1 },
    ]);
    assert.deepEqual(timed, [['A', 0], ['B', 3], ['X', 4], ['Y', 1]]);
  });

  it('never moves a trailing standalone narration ahead of an earlier standalone narration', () => {
    const timed = schedule([1, 1, 2], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'S1', dur: 1 },
      { id: 'B', dur: 1, clipIndex: 2 },
      { id: 'S2', dur: 1 },
    ]);
    assert.deepEqual(timed, [['S1', 0], ['B', 2], ['X', 3], ['S2', 1]]);
  });

  it('compacts earlier standalone narration so trailing narration fits without dropping or losing order', () => {
    const cases: Array<{
      name: string;
      clips: number[];
      specs: Spec[];
      expected: Array<[string, number]>;
    }> = [
      {
        name: 'equal 1s recordings on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 1]],
      },
      {
        name: 'short A and long Y on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1.5 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 0.5]],
      },
      {
        name: 'partial tail Y gains full audibility on [1, 1, 2]',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 0.5, overflowOrder: 0 },
          { id: 'A', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 3], ['Y', 0.5]],
      },
      {
        name: 'sub-0.5s recordings on [1, 1, 2] use 0.5s voice cursor step',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 0.32 },
          { id: 'B', dur: 0.32, clipIndex: 2 },
          { id: 'Y', dur: 1.2 },
        ],
        expected: [['A', 0], ['B', 2], ['X', 2.5], ['Y', 0.5]],
      },
      {
        name: 'multiple earlier standalone narrations pack tightly on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A1', dur: 0.5 },
          { id: 'A2', dur: 0.5 },
          { id: 'B', dur: 1, clipIndex: 3 },
          { id: 'Y', dur: 1.5 },
        ],
        expected: [['A1', 0], ['A2', 0.5], ['B', 3], ['X', 4], ['Y', 1]],
      },
      {
        name: 'preserves preferred slot when Y cannot fit in the opening gap anyway',
        clips: [1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1.2 },
        ],
        expected: [['A', 1], ['B', 2], ['X', 3], ['Y', 4]],
      },
      {
        name: 'preserves preferred slot when all voices already fit',
        clips: [1, 1, 2, 1],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 2 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['A', 1], ['B', 2], ['X', 3], ['Y', 4]],
      },
    ];
    for (const c of cases) {
      assert.deepEqual(schedule(c.clips, c.specs), c.expected, c.name);
    }
  });

  it('places earlier standalone narration into a gap ahead of intervening bound dialogue', () => {
    const cases: Array<{
      name: string;
      clips: number[];
      specs: Spec[];
      expected: Array<[string, number]>;
    }> = [
      {
        name: 'uniform 1s recordings on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 1, overflowOrder: 0 },
          { id: 'C', dur: 1, clipIndex: 1 },
          { id: 'A', dur: 1 },
          { id: 'B', dur: 1, clipIndex: 3 },
          { id: 'Y', dur: 1 },
        ],
        expected: [['C', 1], ['A', 0], ['B', 3], ['X', 4], ['Y', 2]],
      },
      {
        name: 'varied recording lengths on [1, 1, 1, 2]',
        clips: [1, 1, 1, 2],
        specs: [
          { id: 'X', dur: 0.8, overflowOrder: 0 },
          { id: 'C', dur: 0.6, clipIndex: 1 },
          { id: 'A', dur: 0.7 },
          { id: 'B', dur: 0.9, clipIndex: 3 },
          { id: 'Y', dur: 1.0 },
        ],
        expected: [['C', 1], ['A', 0], ['B', 3], ['X', 3.9], ['Y', 1.6]],
      },
    ];
    for (const c of cases) {
      const timed = schedule(c.clips, c.specs);
      assert.deepEqual(timed, c.expected, c.name);
      const pos = new Map(timed);
      assert.ok((pos.get('Y') as number) > (pos.get('A') as number), c.name + ': Y follows A');
      assert.equal(pos.get('C'), 1, c.name + ': C stays on shot 2');
      assert.equal(pos.get('B'), 3, c.name + ': B stays on shot 4');
      assert.ok((pos.get('X') as number) > (pos.get('B') as number), c.name + ': X follows B');
    }
  });

  it('preserves main timing on already-ordered tracks without deferred overflow', () => {
    const timed = schedule([3, 2, 2], [
      { id: 'S1', dur: 0.8 },
      { id: 'S2', dur: 2.5 },
      { id: 'B', dur: 1.2, clipIndex: 2 },
      { id: 'X', dur: 1.5, overflowOrder: 0 },
    ]);
    assert.deepEqual(timed, [['S1', 0], ['S2', 3], ['B', 5.5], ['X', 6.7]]);
  });

  it('preserves fallback sfx timing independently of reordered speech', () => {
    for (const aDur of [1.5, 2]) {
      const timed = schedule([1, 1], [
        { id: 'B', dur: 0.32, role: 'sfx' },
        { id: 'C', dur: 0.32, role: 'sfx' },
        { id: 'X', dur: 0.5, overflowOrder: 0 },
        { id: 'Y', dur: 1.5, role: 'sfx' },
        { id: 'A', dur: aDur, clipIndex: 0 },
      ]);
      assert.deepEqual(timed, [['B', 0], ['C', 1], ['A', 0], ['Y', 0.5], ['X', aDur]]);
    }
  });

  it('matches main fallback sfx timing when bound voices are supplied in reverse shot order', () => {
    for (const clipDur of [1, 2]) {
      const timed = schedule([clipDur, clipDur], [
        { id: 'B', dur: 0.32, clipIndex: 1 },
        { id: 'S1', dur: 0.32, role: 'sfx' },
        { id: 'S2', dur: 0.32, role: 'sfx' },
        { id: 'S3', dur: 1, role: 'sfx' },
        { id: 'A', dur: 0.32, clipIndex: 0 },
      ]);
      assert.deepEqual(timed, [
        ['A', 0],
        ['S1', 0],
        ['S2', clipDur],
        ['S3', 0.5],
        ['B', clipDur],
      ], `clipDur=${clipDur}s`);
    }
  });

  it('places deferred overflow after trailing standalone recordings that cannot fit an earlier gap without disturbing ordered overflow', () => {
    // 1s + 4s clips: B stays at 1s; moving deferred X after Y1/Y2 keeps both standalones full and avoids dropping Y2.
    assert.deepEqual(schedule([1, 4], [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Y1', dur: 1.5 },
      { id: 'Y2', dur: 0.5 },
    ]), [['B', 1], ['X', 4], ['Y1', 2], ['Y2', 3.5]]);

    assert.deepEqual(schedule([1, 4], [
      { id: 'X', dur: 1.5, overflowOrder: 0 },
      { id: 'B', dur: 1.5, clipIndex: 1 },
      { id: 'Y1', dur: 1.5 },
      { id: 'Y2', dur: 0.5 },
    ]), [['B', 1], ['X', 4.5], ['Y1', 2.5], ['Y2', 4]]);

    // Single 2s (1.98s rendered) standalone narration also plays in full when deferred X moves after it.
    assert.deepEqual(schedule([1, 4], [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Y1', dur: 2 },
    ]), [['B', 1], ['X', 4], ['Y1', 2]]);

    // When all four fit after the 1s cut, deferred X stays right after B.
    assert.deepEqual(schedule([1, 4], [
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Y1', dur: 1.5 },
      { id: 'Y2', dur: 0.5 },
    ]), [['B', 1], ['X', 2], ['Y1', 3], ['Y2', 4.5]]);

    // Correctly ordered overflow already after bound dialogue is not moved behind trailing standalone narration.
    assert.deepEqual(schedule([1, 4], [
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'Y1', dur: 1.5 },
      { id: 'Y2', dur: 0.5 },
    ]), [['B', 1], ['X', 2], ['Y1', 4], ['Y2', 5.5]]);
  });

  it('preserves mixed overflow order, ignores non-voice clipIndex during tail swap, and avoids gap-placement overlap', () => {
    // Mixed deferred X and already-ordered Z: X must always precede Z.
    const mixed = new Map(schedule([1, 4], [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Z', dur: 0.5, overflowOrder: 1 },
      { id: 'Y', dur: 1.5 },
    ]));
    assert.equal(mixed.get('B'), 1);
    assert.ok((mixed.get('X') as number) < (mixed.get('Z') as number), `X before Z: ${JSON.stringify([...mixed])}`);

    const mixedWithTwo = new Map(schedule([1, 4], [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Z', dur: 0.5, overflowOrder: 1 },
      { id: 'Y', dur: 1.5 },
      { id: 'C', dur: 0.5 },
    ]));
    assert.equal(mixedWithTwo.get('B'), 1);
    assert.ok((mixedWithTwo.get('X') as number) < (mixedWithTwo.get('Z') as number), `X before Z with 2 standalones: ${JSON.stringify([...mixedWithTwo])}`);
    assert.equal(mixedWithTwo.get('Y'), 2);
    assert.equal(mixedWithTwo.get('C'), 3.5);

    // Shot-indexed bgm, sfx, or explicitly timed tracks at start vs end must produce identical voice timings.
    const base: Spec[] = [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: 1.5 },
      { id: 'C', dur: 0.5 },
    ];
    for (const extra of [
      { id: 'M', dur: 1, role: 'bgm' as const, clipIndex: 1 },
      { id: 'F', dur: 0.5, role: 'sfx' as const, clipIndex: 1 },
    ]) {
      const voicesOf = (specs: Spec[]) => schedule([1, 4], specs).filter(([id]) => id !== extra.id);
      const start = voicesOf([extra, ...base]);
      const end = voicesOf([...base, extra]);
      assert.deepEqual(end, start, `${extra.role} at end matches start`);
      assert.deepEqual(end, [['B', 1], ['X', 4], ['Y', 2], ['C', 3.5]], `${extra.role} leaves Y/C full`);
    }
    const explicit: StitchAudioInput = { path: 'E.wav', role: 'voiceover', startSec: 0, clipIndex: 1 };
    const runExplicit = (atStart: boolean) => {
      const ordered = orderStitchAudioTracks(base);
      const durs = new Map<number, number>();
      const inputs: StitchAudioInput[] = ordered.map(t => ({
        path: `${t.id}.wav`, role: 'voiceover',
        ...(t.clipIndex !== undefined ? { clipIndex: t.clipIndex } : {}),
        ...(t.packBeforeNextClip ? { packBeforeNextClip: true } : {}),
        ...(t.packIfTruncated ? { packIfTruncated: true } : {}),
        ...(t.allowEarlierGap ? { allowEarlierGap: true } : {}),
        ...(t.standalone ? { standalone: true } : {}),
      }));
      const list = atStart ? [explicit, ...inputs] : [...inputs, explicit];
      list.forEach((t, i) => { if (t.startSec === undefined) durs.set(i, base.find(b => `${b.id}.wav` === t.path)!.dur); });
      return planSequentialAudioTimings([0, 1], 5, list, durs)
        .filter(t => t.path !== 'E.wav')
        .map(t => [t.path.replace(/\.wav$/, ''), t.startSec]);
    };
    assert.deepEqual(runExplicit(false), runExplicit(true), 'explicitly timed track at end matches start');
    assert.deepEqual(runExplicit(false), [['B', 1], ['X', 4], ['Y', 2], ['C', 3.5]]);

    // Early-gap placement in the reordered pass must not overlap moved deferred overflow.
    const noOverlap = schedule([4, 1], [
      { id: 'X', dur: 2, overflowOrder: 0 },
      { id: 'B', dur: 0.5, clipIndex: 0 },
      { id: 'Y', dur: 3 },
    ]);
    assert.deepEqual(noOverlap, [['B', 0], ['X', 3.5], ['Y', 0.5]]);

    // Reordered overflow after the final bound voice (B, Z, Y, X) lets Y use [0, 2 s) so all four play in full.
    assert.deepEqual(schedule([2, 4], [
      { id: 'B', dur: 1.5, clipIndex: 1 },
      { id: 'Z', dur: 0.5, overflowOrder: 1 },
      { id: 'Y', dur: 2 },
      { id: 'X', dur: 2, overflowOrder: 0 },
    ]), [['B', 2], ['X', 3.5], ['Y', 0], ['Z', 5.5]]);

    // When all four already fit after the 2 s cut, Y stays in sequence instead of jumping to 0 s.
    assert.deepEqual(schedule([2, 4], [
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Z', dur: 0.5, overflowOrder: 1 },
      { id: 'Y', dur: 1 },
      { id: 'X', dur: 1, overflowOrder: 0 },
    ]), [['B', 2], ['X', 3], ['Y', 4], ['Z', 5]]);

    // 3s + 4s + 2s clips with X, B, Z, C, Y and Z, B, X, C, Y: pack trailing narration after ordered overflow
    // so all five play in full (B at 0, X at 1, Z at 4, C at 5, Y at 8) without dropping Z or truncating X.
    for (const order of ['XBZCY', 'ZBXCY'] as const) {
      for (const yDur of [0.5, 1] as const) {
        const all: Spec[] = [
          { id: 'X', dur: 3, overflowOrder: 0 },
          { id: 'B', dur: 1, clipIndex: 0 },
          { id: 'Z', dur: 1, overflowOrder: 1 },
          { id: 'C', dur: 3 },
          { id: 'Y', dur: yDur },
        ];
        assert.deepEqual(
          schedule([3, 4, 2], [...order].map(id => all.find(s => s.id === id)!)),
          [['B', 0], ['X', 1], ['Z', 4], ['C', 5], ['Y', 8]],
          `${order} Y=${yDur}`,
        );
      }
      // Reversed X=1, Z=3 durations: Z must also pack after X (B=0, X=1, Z=2, C=5, Y=8) instead of waiting for 3 s.
      const rev: Spec[] = [
        { id: 'X', dur: 1, overflowOrder: 0 },
        { id: 'B', dur: 1, clipIndex: 0 },
        { id: 'Z', dur: 3, overflowOrder: 1 },
        { id: 'C', dur: 3 },
        { id: 'Y', dur: 1 },
      ];
      assert.deepEqual(
        schedule([3, 4, 2], [...order].map(id => rev.find(s => s.id === id)!)),
        [['B', 0], ['X', 1], ['Z', 2], ['C', 5], ['Y', 8]],
        `${order} X=1 Z=3`,
      );
    }

    // 1s + 2s + 2s clips with short deferred overflow and trailing standalone narration: pack the reordered
    // sequence consecutively so the final 0.5 s recording plays in full while keeping bound dialogue on shot 2.
    assert.deepEqual(schedule([1, 2, 2], [
      { id: 'X', dur: 0.8, overflowOrder: 0 },
      { id: 'B', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: 2 },
      { id: 'C', dur: 0.5 },
    ]), [['B', 1], ['X', 4.5], ['Y', 2], ['C', 4]]);

    assert.deepEqual(schedule([1, 2, 2], [
      { id: 'X', dur: 0.8, overflowOrder: 0 },
      { id: 'B', dur: 1.5, clipIndex: 1 },
      { id: 'Y', dur: 1.5 },
      { id: 'C', dur: 0.5 },
    ]), [['B', 1], ['X', 4.5], ['Y', 2.5], ['C', 4]]);

    assert.deepEqual(schedule([1, 2, 2], [
      { id: 'X', dur: 1.5, overflowOrder: 0 },
      { id: 'B', dur: 0.8, clipIndex: 1 },
      { id: 'Y', dur: 1.5 },
      { id: 'C', dur: 0.5 },
    ]), [['B', 1], ['X', 3.8], ['Y', 1.8], ['C', 3.3]]);
  });
});

describe('alignSequentialAudioTracks effective picture duration and shot boundaries', () => {
  const makeProbe = (
    durationSec: number,
    videoDurationSec?: number,
    videoStartSec = 0,
    hasAudio = true,
  ): MediaProbeResult => ({
    durationSec,
    ...(videoDurationSec !== undefined ? { videoDurationSec, videoStartSec } : {}),
    width: 160,
    height: 90,
    hasAudio,
    hasVideo: true,
  });

  const makeTracks = (yDur: number) => {
    const ordered = orderStitchAudioTracks([
      { id: 'X', dur: 1, overflowOrder: 0 },
      { id: 'A', dur: 1, clipIndex: 1 },
      { id: 'Y', dur: yDur },
    ]);
    const inputs: StitchAudioInput[] = ordered.map(track => ({
      path: `${track.id}.wav`,
      role: 'voiceover',
      ...(track.clipIndex !== undefined ? { clipIndex: track.clipIndex } : {}),
      ...(track.preferredClipIndex !== undefined ? { preferredClipIndex: track.preferredClipIndex } : {}),
      ...(track.fitBeforeClipIndex !== undefined ? { fitBeforeClipIndex: track.fitBeforeClipIndex } : {}),
      ...(track.packBeforeNextClip ? { packBeforeNextClip: true } : {}),
      ...(track.packIfTruncated ? { packIfTruncated: true } : {}),
      ...(track.allowEarlierGap ? { allowEarlierGap: true } : {}),
      ...(track.standalone ? { standalone: true } : {}),
      ...(track.origIndex !== undefined ? { origIndex: track.origIndex } : {}),
    }));
    return inputs;
  };

  it('uses final effective picture duration over longer clip 2 audio for both keepClipAudio modes', async t => {
    for (const [label, clip2AudioOverhang, yDur] of [
      ['1s overhang + 1s Y', 1, 1],
      ['0.35s overhang + 0.32s Y', 0.35, 0.32],
    ] as const) {
      const container2 = 2 + clip2AudioOverhang;
      const probes = new Map<string, MediaProbeResult>([
        ['c1.mp4', makeProbe(2, 2)],
        ['c2.mp4', makeProbe(container2, 2)],
        ['X.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
        ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
        ['Y.wav', { durationSec: yDur, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ]);
      const mock = t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
        const probe = probes.get(file);
        if (!probe) throw new Error(`unexpected probe: ${file}`);
        return probe;
      });
      try {
        for (const keepClipAudio of [true, false] as const) {
          for (const clips of [
            [{ path: 'c1.mp4' }, { path: 'c2.mp4' }] as StitchClipInput[],
            [{ path: 'c1.mp4', durationSec: 2 }, { path: 'c2.mp4', durationSec: container2 }] as StitchClipInput[],
          ]) {
            const aligned = await ffmpegMedia.alignSequentialAudioTracks(clips, makeTracks(yDur), undefined, { keepClipAudio });
            assert.deepEqual(
              aligned.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
              [['A', 2], ['X', 3], ['Y', 0]],
              `${label} (keepClipAudio=${keepClipAudio}, ${clips[1].durationSec ? 'container durationSec' : 'probed'})`,
            );
          }
        }
      } finally {
        mock.mock.restore();
      }
    }
  });

  it('advances past retained clip 1 source audio while cutting at picture duration when muted or transitioned', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c1-2s.mp4', makeProbe(2, 1)],
      ['c1-tail.mp4', makeProbe(1.35, 1)],
      ['c2.mp4', makeProbe(2, 2)],
      ['c2-3s.mp4', makeProbe(3, 2)],
      ['A-short.wav', { durationSec: 0.7, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['X.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['Y.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file) ?? probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    for (const [clip1, retainedStart] of [['c1-2s.mp4', 2], ['c1-tail.mp4', 1.333]] as const) {
      const retained = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(retained[0].startSec, retainedStart, `${clip1} keepClipAudio=true`);

      const muted = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: false },
      );
      assert.equal(muted[0].startSec, 1, `${clip1} keepClipAudio=false`);

      const clipMuted = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1, muted: true }, { path: 'c2.mp4' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(clipMuted[0].startSec, 1, `${clip1} clip.muted=true`);

      const transitioned = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1 }, { path: 'c2.mp4', transitionIn: 'dissolve' }],
        [{ path: 'A-short.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(transitioned[0].startSec, 1, `${clip1} hasTransitions=true`);
    }

    // Combined: clip 1 (1s pic, 2s aud) + clip 2 (2s pic, 3s aud) => clipStartTimes=[0, 2], totalClipSec=4.0 when retained.
    const combinedRetained = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-2s.mp4' }, { path: 'c2-3s.mp4' }],
      makeTracks(1),
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(
      combinedRetained.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
      [['A', 2], ['X', 3], ['Y', 0]],
      'combined retained: clipStartTimes=[0, 2], totalClipSec=4.0',
    );

    const combinedMuted = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-2s.mp4' }, { path: 'c2-3s.mp4' }],
      makeTracks(1),
      undefined,
      { keepClipAudio: false },
    );
    assert.deepEqual(
      combinedMuted.map(track => [track.path.replace(/\.wav$/, ''), track.startSec]),
      [['A', 1], ['X', 2], ['Y', 0]],
      'combined muted: clipStartTimes=[0, 1], totalClipSec=3.0',
    );

    // Captions follow retained clip 1 source audio only when keepClipAudio is explicitly enabled and no transitions exist.
    const shots = [{ dialogue: 'B', durationSec: 1 }, { dialogue: 'A', durationSec: 2 }];
    const srtRetained = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map(), { keepClipAudio: true });
    assert.match(srtRetained, /00:00:02,000 --> 00:00:03,850\nA/);
    const srtMuted = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map(), { keepClipAudio: false });
    assert.match(srtMuted, /00:00:01,000 --> 00:00:02,850\nA/);
    const srtDefault = await buildEditorSrt(shots, [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4' }], undefined, new Map());
    assert.match(srtDefault, /00:00:01,000 --> 00:00:02,850\nA/);
    const srtTransition = await buildEditorSrt(
      shots,
      [{ path: 'c1-2s.mp4' }, { path: 'c2.mp4', transitionIn: 'fade' }],
      undefined,
      new Map(),
      { keepClipAudio: true },
    );
    assert.match(srtTransition, /00:00:01,000 --> 00:00:02,850\nA/);
  });

  it('handles trims (matching tpad clone when retained), shorter durationSec, speed, and fallbacks', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c1.mp4', makeProbe(3, 2)],
      ['c1-no-audio.mp4', makeProbe(3, 2, 0, false)],
      ['c2.mp4', makeProbe(2.5)],
      ['c-speed.mp4', makeProbe(4, 2)],
      ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['B.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file);
      if (!probe) throw new Error(`ENOENT: ${file}`);
      return probe;
    });

    // Trim [0.5, 3.0] with retained audio clones video to probe.durationSec (2.5s); muted/no-audio clamps to picture (1.5s).
    const trimmedRetained = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(trimmedRetained.map(track => track.startSec), [0, 2.5]);

    const trimmedMuted = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: false },
    );
    assert.deepEqual(trimmedMuted.map(track => track.startSec), [0, 1.5]);

    const trimmedNoAudio = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1-no-audio.mp4', trimStartSec: 0.5, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(trimmedNoAudio.map(track => track.startSec), [0, 1.5]);

    // Explicit shorter durationSec (1.5s < videoDurationSec 2s) is preserved.
    const shorter = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c1.mp4', durationSec: 1.5 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
    );
    assert.deepEqual(shorter.map(track => track.startSec), [0, 1.5]);

    // Speed 2x halves both picture (1s) and retained audio advance (2s).
    const spedUp = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'c-speed.mp4', speed: 2 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.deepEqual(spedUp.map(track => track.startSec), [0, 2]);

    // Probe failure falls back to clip.durationSec, or 5s when omitted.
    const fallback = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'missing1.mp4', durationSec: 1.2 }, { path: 'missing2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 0 }, { path: 'B.wav', role: 'voiceover', clipIndex: 1 }],
    );
    assert.deepEqual(fallback.map(track => track.startSec), [0, 1.2]);
  });

  it('propagates abort signal instead of falling back on cancellation', async t => {
    const controller = new AbortController();
    t.mock.method(ffmpegMedia, 'probeMedia', async () => {
      controller.abort(new Error('cancelled'));
      throw new Error('probe failed');
    });
    await assert.rejects(
      () => ffmpegMedia.alignSequentialAudioTracks(
        [{ path: 'c1.mp4', durationSec: 2 }],
        [{ path: 'A.wav', role: 'voiceover' }],
        controller.signal,
      ),
      /cancelled/,
    );
  });

  it('parses stream duration tags and packet end timestamps for MKV/WebM fallbacks', () => {
    assert.equal(streamDurationSec({ duration: '2.5' }), 2.5);
    assert.equal(streamDurationSec({ duration: 'N/A', tags: { DURATION: '00:00:02.000000000' } }), 2);
    assert.equal(streamDurationSec({ tags: { duration: '00:01:02.350' } }), 62.35);
    assert.equal(streamDurationSec({ duration: '0', tags: { Duration: '00:00:00.000' } }), undefined);
    assert.equal(streamDurationSec({ tags: { DURATION: 'invalid' } }), undefined);

    // Empty pts_time must fall back to dts_time rather than coercing "" to 0.
    assert.equal(parsePacketEnd('0.000,0.000,0.041\n,1.958,0.042\n'), 2);
    assert.equal(parsePacketEnd('0.040,0.040,0.040\n2.000,2.000,0.040\n', 0.04), 2);
    assert.equal(parsePacketEnd('0.500,0.500,\n1.000,1.000,\n'), 1);
    assert.equal(parsePacketEnd('N/A,N/A,N/A\n'), undefined);
  });

  it('keeps unused secondary audio streams out of alignment and captions while handling MKV/WebM longer audio', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c1-multi-4s.mp4', { durationSec: 4, videoDurationSec: 1, audioDurationSec: 1, videoStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c1-multi-2s.mkv', { durationSec: 2, videoDurationSec: 1, audioDurationSec: 1, videoStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c2-2s.mp4', { durationSec: 2, videoDurationSec: 2, videoStartSec: 0, width: 160, height: 90, hasAudio: false, hasVideo: true }],
      ['c2-3s.mkv', { durationSec: 3, videoDurationSec: 2, audioDurationSec: 3, videoStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c2-tail.webm', { durationSec: 2.35, videoDurationSec: 2, audioDurationSec: 2.35, videoStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['X.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['A.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['Y.wav', { durationSec: 1, width: 0, height: 0, hasAudio: true, hasVideo: false }],
      ['Y-short.wav', { durationSec: 0.32, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file) ?? probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    const shots = [{ dialogue: 'B', durationSec: 1 }, { dialogue: 'A', durationSec: 2 }];
    for (const clip1 of ['c1-multi-4s.mp4', 'c1-multi-2s.mkv'] as const) {
      for (const keepClipAudio of [true, false] as const) {
        const aligned = await ffmpegMedia.alignSequentialAudioTracks(
          [{ path: clip1 }, { path: 'c2-2s.mp4' }],
          [{ path: 'A.wav', role: 'voiceover', clipIndex: 1 }],
          undefined,
          { keepClipAudio },
        );
        assert.equal(aligned[0].startSec, 1, `${clip1} keepClipAudio=${keepClipAudio}`);
        const srt = await buildEditorSrt(shots, [{ path: clip1 }, { path: 'c2-2s.mp4' }], undefined, new Map(), { keepClipAudio });
        assert.match(srt, /00:00:01,000 --> 00:00:02,850\nA/, `${clip1} srt keepClipAudio=${keepClipAudio}`);
      }
      // Trimmed clip with unused secondary audio also stays at 1 s instead of stretching to 4 s / 2 s.
      const trimmed = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: clip1, trimStartSec: 0, trimEndSec: 4 }, { path: 'c2-2s.mp4' }],
        [{ path: 'A.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio: true },
      );
      assert.equal(trimmed[0].startSec, 1, `${clip1} trimmed`);
    }

    for (const [clip2, yDur, yFile] of [['c2-3s.mkv', 1, 'Y.wav'], ['c2-tail.webm', 0.32, 'Y-short.wav']] as const) {
      const tracks = makeTracks(yDur).map(tr => tr.path === 'Y.wav' ? { ...tr, path: yFile } : tr);
      for (const keepClipAudio of [true, false] as const) {
        const aligned = await ffmpegMedia.alignSequentialAudioTracks(
          [{ path: 'c2-2s.mp4' }, { path: clip2 }],
          tracks,
          undefined,
          { keepClipAudio },
        );
        assert.deepEqual(
          aligned.map(tr => [tr.path.replace(/(-short)?\.wav$/, ''), tr.startSec]),
          [['A', 2], ['X', 3], ['Y', 0]],
          `${clip2} keepClipAudio=${keepClipAudio}`,
        );
      }
    }
  });

  it('applies keepClipAudioOverride in resolveEditorStitchInputs while preserving node default when omitted', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'align-editor-override-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const { project, canvas } = await store.createProject({ name: 'Override Test' });
    const unexpected = () => assert.fail('must not invoke provider');
    const executor = new WorkflowExecutor(store, {
      generateText: unexpected, generateImage: unexpected, generateVideo: unexpected, generateAudio: unexpected,
    });
    await writeFile(path.join(project.rootDir, 'assets/videos/1.mp4'), VALID_MP4_BUFFER);
    await writeFile(path.join(project.rootDir, 'assets/videos/2.mp4'), VALID_MP4_BUFFER);
    await writeFile(path.join(project.rootDir, 'assets/audio/A.wav'), makeValidWav(0.7));
    const c1 = await store.registerExistingAsset(project.id, 'assets/videos/1.mp4', { kind: 'video', category: 'video', name: '1.mp4', durationSec: 2, source: 'uploaded' });
    const c2 = await store.registerExistingAsset(project.id, 'assets/videos/2.mp4', { kind: 'video', category: 'video', name: '2.mp4', durationSec: 2, source: 'uploaded' });
    const aA = await store.registerExistingAsset(project.id, 'assets/audio/A.wav', { kind: 'audio', category: 'audio', name: 'A.wav', durationSec: 0.7, source: 'uploaded' });
    const probes = new Map<string, MediaProbeResult>([
      ['1.mp4', { durationSec: 2, videoDurationSec: 1, audioDurationSec: 2, videoStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['2.mp4', { durationSec: 2, videoDurationSec: 2, videoStartSec: 0, width: 160, height: 90, hasAudio: false, hasVideo: true }],
      ['A.wav', { durationSec: 0.7, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    const nodes: CanvasNode[] = [
      { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'v1', status: 'completed', outputAssets: [c1] } },
      { id: 'v2', type: 'video', position: { x: 300, y: 0 }, data: { nodeType: 'video', label: 'v2', status: 'completed', outputAssets: [c2] } },
      { id: 'aA', type: 'audio', position: { x: 0, y: 200 }, data: { nodeType: 'audio', label: 'aA', status: 'completed', outputAssets: [aA] } },
      {
        id: 's0', type: 'script', position: { x: 0, y: 400 },
        data: {
          nodeType: 'script', label: 's0', status: 'completed',
          scriptShots: [
            { id: 'b', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'B', videoNodeId: 'v1' },
            { id: 'a', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'A', videoNodeId: 'v2', audioNodeId: 'aA' },
          ],
        },
      },
      { id: 'edit', type: 'editor', position: { x: 600, y: 0 }, data: { nodeType: 'editor', label: 'edit', status: 'idle', keepClipAudio: false } },
    ];
    const edges = ['v1', 'v2', 'aA', 's0'].map(source => ({ id: source, source, target: 'edit' }));
    const saved = await store.updateCanvas(project.id, canvas.id, { nodes, edges });

    const standalone = await executor.resolveEditorStitchInputs(project, saved, 'edit');
    assert.equal(standalone.audioTracks[0].startSec, 1, 'standalone uses node.data.keepClipAudio=false');
    const overrideFalse = await executor.resolveEditorStitchInputs(project, saved, 'edit', undefined, undefined, false);
    assert.equal(overrideFalse.audioTracks[0].startSec, 1, 'override=false keeps 1 s');
    const overrideTrue = await executor.resolveEditorStitchInputs(project, saved, 'edit', undefined, undefined, true);
    assert.equal(overrideTrue.audioTracks[0].startSec, 2, 'override=true aligns to retained 2 s audio');
  });

  it('accounts for audioStartSec, videoStartSec, and container durationSec in alignment and captions', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['delayed-audio.mp4', { durationSec: 1.5, videoDurationSec: 1, videoStartSec: 0, audioDurationSec: 0.45, audioStartSec: 1.05, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['late-audio.mp4', { durationSec: 3, videoDurationSec: 2, videoStartSec: 0, audioDurationSec: 2.5, audioStartSec: 0.5, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['late-video.mp4', { durationSec: 1.75, videoDurationSec: 1, videoStartSec: 0.75, audioDurationSec: 1, audioStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['overhang.mp4', { durationSec: 2, videoDurationSec: 1, videoStartSec: 0, audioDurationSec: 2, audioStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c2.mp4', { durationSec: 2, videoDurationSec: 2, videoStartSec: 0, width: 160, height: 90, hasAudio: false, hasVideo: true }],
      ['A.wav', { durationSec: 0.7, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file) ?? probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    const delayedAligned = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'delayed-audio.mp4', trimStartSec: 0, trimEndSec: 1.5 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.equal(delayedAligned[0].startSec, 1.5, '0.45s audio at 1.05s advances shot 2 to 1.5s');

    const lateAudioAligned = await ffmpegMedia.alignSequentialAudioTracks(
      [{ path: 'late-audio.mp4', trimStartSec: 0, trimEndSec: 3 }, { path: 'c2.mp4' }],
      [{ path: 'A.wav', role: 'voiceover', clipIndex: 1 }],
      undefined,
      { keepClipAudio: true },
    );
    assert.equal(lateAudioAligned[0].startSec, 3, '2.5s audio at 0.5s advances shot 2 to 3s');

    const shots = [{ dialogue: 'B', durationSec: 1 }, { dialogue: 'A', durationSec: 2 }];
    for (const keepClipAudio of [true, false] as const) {
      const lateVideoAligned = await ffmpegMedia.alignSequentialAudioTracks(
        [{ path: 'late-video.mp4' }, { path: 'c2.mp4' }],
        [{ path: 'A.wav', role: 'voiceover', clipIndex: 1 }],
        undefined,
        { keepClipAudio },
      );
      assert.equal(lateVideoAligned[0].startSec, 1.75, `late video align keepClipAudio=${keepClipAudio}`);
      const lateVideoSrt = await buildEditorSrt(shots, [{ path: 'late-video.mp4' }, { path: 'c2.mp4' }], undefined, new Map(), { keepClipAudio });
      assert.match(lateVideoSrt, /00:00:01,750 --> 00:00:03,600\nA/, `late video srt keepClipAudio=${keepClipAudio}`);
    }

    // Stored container durationSec must not mask a shorter picture when keepClipAudio=false.
    const srtMuted = await buildEditorSrt(shots, [{ path: 'overhang.mp4', durationSec: 2 }, { path: 'c2.mp4', durationSec: 2 }], undefined, new Map(), { keepClipAudio: false });
    assert.match(srtMuted, /00:00:01,000 --> 00:00:02,850\nA/, 'muted caption ignores container durationSec=2');
    const srtRetained = await buildEditorSrt(shots, [{ path: 'overhang.mp4', durationSec: 2 }, { path: 'c2.mp4', durationSec: 2 }], undefined, new Map(), { keepClipAudio: true });
    assert.match(srtRetained, /00:00:02,000 --> 00:00:03,850\nA/, 'retained caption follows 2s audio');
  });

  it('allocates held last-frame cuts cumulatively across repeated clips and keeps final captions inside picture end', async t => {
    const probes = new Map<string, MediaProbeResult>([
      ['c-1005.mp4', { durationSec: 1.005, videoDurationSec: 1, audioDurationSec: 1.005, videoStartSec: 0, audioStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c-1350.mp4', { durationSec: 1.35, videoDurationSec: 1, audioDurationSec: 1.35, videoStartSec: 0, audioStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c-final.mp4', { durationSec: 3, videoDurationSec: 2, audioDurationSec: 3, videoStartSec: 0, audioStartSec: 0, width: 160, height: 90, hasAudio: true, hasVideo: true }],
      ['c2.mp4', { durationSec: 2, videoDurationSec: 2, videoStartSec: 0, width: 160, height: 90, hasAudio: false, hasVideo: true }],
      ['A.wav', { durationSec: 0.5, width: 0, height: 0, hasAudio: true, hasVideo: false }],
    ]);
    t.mock.method(ffmpegMedia, 'probeMedia', async (file: string) => {
      const probe = probes.get(file) ?? probes.get(path.basename(file));
      if (!probe) throw new Error(`unexpected probe: ${file}`);
      return probe;
    });

    const cueMs = (srt: string) => [...srt.matchAll(/(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)\n([^\r\n]+)/g)]
      .map(m => ({
        start: (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]),
        end: (Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7])) * 1000 + Number(m[8]),
        text: m[9],
      }));

    for (const [label, file, count, targetDur, fps] of [
      ['12x1.005s@24fps', 'c-1005.mp4', 12, 1.005, 24],
      ['16x1.35s@24fps', 'c-1350.mp4', 16, 1.35, 24],
      ['12x1.005s@30fps', 'c-1005.mp4', 12, 1.005, 30],
    ] as const) {
      const clips = Array.from({ length: count }, () => ({ path: file }));
      const shots = Array.from({ length: count }, (_, i) => ({ dialogue: `S${i + 1}`, durationSec: targetDur }));
      const tracks = Array.from({ length: count }, (_, i) => ({ path: 'A.wav', role: 'voiceover' as const, clipIndex: i }));
      const srt = await buildEditorSrt(shots, clips, undefined, new Map(), { keepClipAudio: true, fps });
      const cues = cueMs(srt);
      const aligned = await ffmpegMedia.alignSequentialAudioTracks(clips, tracks, undefined, { keepClipAudio: true, fps });
      const expectedFrames: number[] = [];
      let total = 0;
      for (let i = 0; i < count - 1; i++) {
        total += targetDur;
        expectedFrames.push(Math.round(total * fps));
      }
      assert.equal(cues.length, count, label);
      assert.equal(cues[0].start, 0, label + ' cue 0');
      assert.equal(aligned[0].startSec, 0, label + ' audio 0');
      for (let i = 1; i < count; i++) {
        const expectedMs = Math.round(expectedFrames[i - 1] * 1000 / fps);
        assert.equal(cues[i].start, expectedMs, `${label} cue ${i}`);
        assert.equal(aligned[i].startSec, Number((expectedFrames[i - 1] / fps).toFixed(3)), `${label} audio ${i}`);
        assert.ok(Math.abs(cues[i].start - i * targetDur * 1000) <= 1000 / (2 * fps) + 1, `${label} drift at ${i}`);
      }
    }

    // Untrimmed final clip with longer audio must not push its caption past the 4 s picture end.
    const finalSrt = await buildEditorSrt(
      [{ dialogue: 'B', durationSec: 2 }, { dialogue: 'A', durationSec: 3 }],
      [{ path: 'c2.mp4' }, { path: 'c-final.mp4' }],
      undefined,
      new Map(),
      { keepClipAudio: true, fps: 24 },
    );
    const finalCues = cueMs(finalSrt);
    assert.deepEqual(finalCues.map(c => [c.text, c.start, c.end]), [['B', 0, 1850], ['A', 2000, 3850]]);
  });
});
