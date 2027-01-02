import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildEditorSrt, buildSrtFromCues, buildSrtFromShots } from '../server/media/ffmpeg.ts';
import { lineProblem } from '../shared/scene-dialogue.ts';

test('keeps valid short dialogue lines separate within and across shot boundaries', async () => {
  const lines = [
    { speakerName: 'A', text: 'Yes', startSec: 0.3, endSec: 0.65 },
    { speakerName: 'B', text: 'No', startSec: 0.65, endSec: 1 },
  ];
  assert.equal(lineProblem(lines, 1), undefined);
  const srt = await buildEditorSrt(
    [{ lines }, { dialogue: 'Next' }],
    [{ path: 'first.png', durationSec: 1 }, { path: 'second.png', durationSec: 0.5 }],
  );
  assert.equal(srt,
    '1\n00:00:00,300 --> 00:00:00,650\nYes\n\n' +
    '2\n00:00:00,650 --> 00:00:01,000\nNo\n\n' +
    '3\n00:00:01,000 --> 00:00:01,500\nNext\n');
  assert.match(buildSrtFromCues(lines.slice(0, 1)), /00:00:00,300 --> 00:00:00,800/);
});

test('clips dialogue to the measured shot length without emitting empty millisecond cues', () => {
  const lines = [
    { text: 'Tail', startSec: 1.8, endSec: 2.3 },
  ];
  const cut = { text: 'Cut', startSec: 1.9999, endSec: 2.5 };
  assert.equal(buildSrtFromShots([{ lines: [cut] }], [2]), '');
  assert.equal(buildSrtFromShots([{ lines }], [2]), '1\n00:00:01,800 --> 00:00:02,000\nTail\n');
});

test('advances by the trimmed video span while retaining the still-image minimum', async () => {
  const video = path.resolve('source.mp4');
  const probe = { durationSec: 2, width: 160, height: 90, hasAudio: false, hasVideo: true, sizeBytes: 1 };
  const srt = await buildEditorSrt(
    [{ dialogue: 'Video' }, { dialogue: 'Still' }, { dialogue: 'Next' }],
    [
      { path: video, trimStartSec: 1, trimEndSec: 1.25 },
      { path: 'still.png', durationSec: 0.25 },
      { path: 'next.png', durationSec: 1 },
    ],
    undefined, new Map([[video, probe]]), { fps: 24 },
  );
  assert.equal(srt,
    '1\n00:00:00,000 --> 00:00:00,250\nVideo\n\n' +
    '2\n00:00:00,250 --> 00:00:00,750\nStill\n\n' +
    '3\n00:00:00,750 --> 00:00:01,600\nNext\n');
});
