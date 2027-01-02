import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { probeMedia, stitchClips } from '../server/media/ffmpeg.ts';
import type { AssetRef, CanvasDocument } from '../shared/types.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';
import { stitchCase } from './helpers/stitch-cases.ts';

const exec = promisify(execFile);
const tones = 'ABCXYZ';

function tone(key: string, durationSec = 0.32) {
  const wav = makeValidWav(durationSec);
  const hz = 400 + 200 * tones.indexOf(key);
  for (let i = 0; i < (wav.length - 44) / 2; i++) wav.writeInt16LE(Math.round(4096 * Math.sin(i * hz * Math.PI / 4000)), 44 + 2 * i);
  return wav;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stitch-overhang-'));
  const server = await createServer({ projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.store.createProject({ name: 'Stitch Overhang' });
  const media: Record<string, AssetRef> = {};
  const file = path.join(root, 'clip.mp4');
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const video = await readFile(file);
  const image = makeValidPng(640, 360);
  for (const key of tones + '1234ab') {
    const kind = tones.includes(key) ? 'audio' : /\d/.test(key) ? 'video' : 'image';
    const name = key + { audio: '.wav', video: '.mp4', image: '.png' }[kind];
    const relativePath = 'assets/' + { audio: 'audio', video: 'videos', image: 'images' }[kind] + '/' + name;
    const buffer = kind === 'audio' ? tone(key) : kind === 'image' ? image : video;
    await writeFile(path.join(project.rootDir, relativePath), buffer);
    media[key] = { id: key, kind, relativePath, name, createdAt: '', durationSec: kind === 'audio' ? 0.32 : 1 };
  }
  return { server, project, canvas, media };
}

async function renderOutput(server: Awaited<ReturnType<typeof createServer>>, doc: CanvasDocument,
  body: object, root: string) {
  await server.store.updateCanvas(doc.projectId, doc.id, { nodes: doc.nodes, edges: doc.edges });
  const res = await server.app.request('/api/projects/' + doc.projectId + '/canvases/' + doc.id + '/stitch?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, resolution: '720p' }),
  });
  const result = await res.json() as { asset: AssetRef };
  assert.equal(res.status, 200, JSON.stringify(result));
  const file = path.join(root, result.asset.relativePath);
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ar', '8000',
    '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
  return { srt, pcm, file };
}

function audible(pcm: Buffer, start: number) {
  return [...tones].filter((_, index) => {
    const hz = 400 + 200 * index;
    let real = 0, imaginary = 0;
    for (let i = 0; i < 800; i++) {
      const sample = pcm.readInt16LE((start * 8000 + 640 + i) * 2);
      real += sample * Math.cos(i * hz * Math.PI / 4000);
      imaginary += sample * Math.sin(i * hz * Math.PI / 4000);
    }
    return Math.hypot(real, imaginary) / 400 > 100;
  }).join('+');
}

function cueStartsMs(srt: string) {
  return [...srt.matchAll(/(\d+):(\d+):(\d+),(\d+) --> [^\n]+\n([^\r\n]+)/g)].map(m => ({
    startMs: (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]),
    text: m[5],
  }));
}

async function frameColor(file: string, timeSec: number): Promise<'red' | 'blue'> {
  const { stdout } = await exec('ffmpeg', [
    '-v', 'error', '-ss', String(timeSec), '-i', file,
    '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer' });
  assert.ok(stdout.length >= 3, `expected rgb frame at ${timeSec}s`);
  return stdout[0] > stdout[2] ? 'red' : 'blue';
}

test('second shot picture, caption, and dialogue follow retained source audio on the first clip', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  for (const audioDur of [2, 1.35] as const) {
    const clip1File = path.join(project.rootDir, media['1'].relativePath);
    // Omit -shortest so clip 1 retains its source audio overhang past the 1 s picture.
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: audioDur },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      const shot2Start = keepClipAudio ? audioDur : 1;
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'A' };
        const { doc, body } = stitchCase({
          id: `clip1-audio-overhang-${audioDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          ...modeField,
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${mode} (clip1 audio=${audioDur}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~${shot2Start * 1000} ms)`);
        assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
        assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
        if (keepClipAudio) {
          assert.equal(audible(pcm, 1), '', label + ': A must not play at 1 s over shot 1');
          assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
          assert.equal(audible(pcm, shot2Start + 0.45), 'A', label + `: A tail at ${shot2Start + 0.45} s`);
        } else {
          assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s when muted');
          assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s when muted');
          assert.equal(audible(pcm, 1.75), '', label + ': silent after 0.7 s A ends');
        }
      }
    }
  }
});

test('combined clip 1 audio overhang and clip 2 audio overhang align shot 2 and compact trailing narration', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=2',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=3',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip2File]);
  for (const key of ['X', 'A', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
  }
  const caseMedia = {
    ...media,
    '1': { ...media['1'], durationSec: 2 },
    '2': { ...media['2'], durationSec: 3 },
    X: { ...media.X, durationSec: 1 },
    A: { ...media.A, durationSec: 1 },
    Y: { ...media.Y, durationSec: 1 },
  };

  for (const keepClipAudio of [true, false] as const) {
    const shot2Start = keepClipAudio ? 2 : 1;
    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
      const { doc, body } = stitchCase({
        id: `combined-audio-overhang-kca${keepClipAudio}-${mode}`,
        shots: 'B- A2 X-',
        silent: 'B',
        clips: '12',
        voices: 'XAY',
        ...modeField,
        sub: 'B/A',
        voice: 'Y/A~X',
      }, canvas, caseMedia);
      const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
      const label = `${mode} combined overhang (keepClipAudio=${keepClipAudio})`;
      const cues = cueStartsMs(srt);
      assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
      assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
      assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms`);
      assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
      assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
      assert.equal(audible(pcm, 0), 'Y', label + ': Y compacts into opening gap at 0 s');
      assert.equal(audible(pcm, 0.75), 'Y', label + ': Y tail audible at 0.75 s');
      assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
      assert.equal(audible(pcm, shot2Start + 1), 'X', label + `: X starts at ${shot2Start + 1} s`);
      assert.equal(audible(pcm, shot2Start + 1.75), 'X', label + `: X tail at ${shot2Start + 1.75} s`);
    }
  }
});

test('trailing standalone narration uses opening gap when second clip audio outlasts its picture', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip1File]);

  for (const [audioDur, yDur] of [[3, 1], [2.35, 0.32]] as const) {
    const clip2File = path.join(project.rootDir, media['2'].relativePath);
    // Do not pass -shortest so clip 2 keeps its audio overhang past the 2 s picture.
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip2File]);
    await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1));
    await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 1));
    await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: 2 },
      '2': { ...media['2'], durationSec: audioDur },
      X: { ...media.X, durationSec: 1 },
      A: { ...media.A, durationSec: 1 },
      Y: { ...media.Y, durationSec: yDur },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
        const { doc, body } = stitchCase({
          id: `audio-overhang-${audioDur}-y${yDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2 X-',
          silent: 'B',
          clips: '12',
          voices: 'XAY',
          ...modeField,
          sub: 'B/A',
          voice: 'Y/A~X',
        }, canvas, caseMedia);
        const { srt, pcm } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
        const label = `${mode} XAY (clip2 audio=${audioDur}s, Y=${yDur}s, keepClipAudio=${keepClipAudio})`;
        assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-'].join('/'), 'B/A', label + ' captions');
        assert.equal(audible(pcm, 0), 'Y', label + ': Y plays in opening gap at 0 s');
        if (yDur === 1) assert.equal(audible(pcm, 0.8), 'Y', label + ': Y plays in full through 0.8 s');
        assert.equal(audible(pcm, 1.5), '', label + ': silent between Y and clip 2');
        assert.equal(audible(pcm, 2), 'A', label + ': A stays on shot 2 at 2 s');
        assert.equal(audible(pcm, 2.8), 'A', label + ': A tail at 2.8 s');
        assert.equal(audible(pcm, 3), 'X', label + ': X follows A at 3 s');
        assert.equal(audible(pcm, 3.8), 'X', label + ': X tail at 3.8 s');
      }
    }
  }
});

test('MKV and WebM final clips with longer audio preserve trailing standalone narration in opening gap', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip1File]);

  for (const ext of ['mkv', 'webm'] as const) {
    const rel = `assets/videos/2.${ext}`;
    const clip2File = path.join(project.rootDir, rel);
    for (const [audioDur, yDur] of [[3, 1], [2.35, 0.32]] as const) {
      const codecArgs = ext === 'mkv'
        ? ['-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
          '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']
        : ['-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=48000:d=${audioDur}`,
          '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libvpx', '-b:v', '200k', '-pix_fmt', 'yuv420p', '-c:a', 'libopus'];
      await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24', ...codecArgs, clip2File]);
      await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1));
      await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 1));
      await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
      const caseMedia = {
        ...media,
        '1': { ...media['1'], durationSec: 2 },
        '2': { ...media['2'], relativePath: rel, name: `2.${ext}`, durationSec: audioDur },
        X: { ...media.X, durationSec: 1 },
        A: { ...media.A, durationSec: 1 },
        Y: { ...media.Y, durationSec: yDur },
      };

      for (const keepClipAudio of [true, false] as const) {
        for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
          const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
          const { doc, body } = stitchCase({
            id: `${ext}-overhang-${audioDur}-y${yDur}-kca${keepClipAudio}-${mode}`,
            shots: 'B- A2 X-',
            silent: 'B',
            clips: '12',
            voices: 'XAY',
            ...modeField,
            sub: 'B/A',
            voice: 'Y/A~X',
          }, canvas, caseMedia);
          const { srt, pcm } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
          const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
          const label = `${ext} ${mode} XAY (clip2 audio=${audioDur}s, Y=${yDur}s, keepClipAudio=${keepClipAudio})`;
          assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-'].join('/'), 'B/A', label + ' captions');
          assert.equal(audible(pcm, 0), 'Y', label + ': Y plays in opening gap at 0 s');
          if (yDur === 1) assert.equal(audible(pcm, 0.8), 'Y', label + ': Y plays in full through 0.8 s');
          assert.equal(audible(pcm, 1.5), '', label + ': silent between Y and clip 2');
          assert.equal(audible(pcm, 2), 'A', label + ': A stays on shot 2 at 2 s');
          assert.equal(audible(pcm, 2.8), 'A', label + ': A tail at 2.8 s');
          assert.equal(audible(pcm, 3), 'X', label + ': X follows A at 3 s');
          assert.equal(audible(pcm, 3.8), 'X', label + ': X tail at 3.8 s');
        }
      }
    }
  }
});

test('connected editor keepClipAudio=false aligns dialogue, caption, and picture with export request override', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip1File = path.join(project.rootDir, media['1'].relativePath);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=2',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));
  const caseMedia = {
    ...media,
    '1': { ...media['1'], durationSec: 2 },
    '2': { ...media['2'], durationSec: 2 },
    A: { ...media.A, durationSec: 0.7 },
  };

  for (const reqKeep of [undefined, false, true] as const) {
    const shot2Start = reqKeep === false ? 1 : 2;
    const { doc, body } = stitchCase({
      id: `connected-editor-kca-false-req-${String(reqKeep)}`,
      shots: 'B- A2',
      silent: 'B',
      clips: '12',
      voices: 'A',
      entry: 'E',
      script: true,
      sub: 'B/A',
      voice: '-/A',
    }, canvas, caseMedia);
    doc.nodes.find(n => n.id === 'edit')!.data.keepClipAudio = false;
    const reqBody = reqKeep === undefined ? body : { ...body, keepClipAudio: reqKeep };
    const { srt, pcm, file } = await renderOutput(server, doc, reqBody, project.rootDir);
    const label = `connected editor (node=false, request=${String(reqKeep)})`;
    const cues = cueStartsMs(srt);
    assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
    assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
    assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms`);
    assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
    assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
    if (reqKeep === false) {
      assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s');
      assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s');
    } else {
      assert.equal(audible(pcm, 1), '', label + ': A must not play at 1 s over shot 1');
      assert.equal(audible(pcm, 2), 'A', label + ': A starts at 2 s');
      assert.equal(audible(pcm, 2.45), 'A', label + ': A tail at 2.45 s');
    }
  }
});

test('unused secondary audio stream does not delay shot 2 caption, picture, or dialogue', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  for (const unusedDur of [4, 2] as const) {
    const clip1File = path.join(project.rootDir, media['1'].relativePath);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=1',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${unusedDur}`,
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const caseMedia = {
      ...media,
      '1': { ...media['1'], durationSec: unusedDur },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'A' };
        const { doc, body } = stitchCase({
          id: `unused-secondary-audio-${unusedDur}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          ...modeField,
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${mode} (0:a:0=1s, 0:a:1=${unusedDur}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~1000 ms)`);
        assert.equal(await frameColor(file, 0.85), 'red', label + ' shot 1 picture before 1 s cut');
        assert.equal(await frameColor(file, 1.15), 'blue', label + ' shot 2 picture after 1 s cut');
        assert.equal(audible(pcm, 1), 'A', label + ': A starts at 1 s');
        assert.equal(audible(pcm, 1.45), 'A', label + ': A tail at 1.45 s');
      }
    }
  }
});

test('full-range trim preserves 0.45 s audio starting at 1.05 s with or without unused secondary audio', async t => {
  const { project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  const toneA = path.join(project.rootDir, media.A.relativePath);
  await writeFile(toneA, tone('A', 0.45));
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);

  for (const unusedSecondary of [false, true] as const) {
    const clip1File = path.join(project.rootDir, `assets/videos/delayed-045-${unusedSecondary}.mp4`);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
      '-itsoffset', '1.05', '-i', toneA,
      ...(unusedSecondary ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100:d=3'] : []),
      '-map', '0:v:0', '-map', '1:a:0', ...(unusedSecondary ? ['-map', '2:a:0'] : []),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', clip1File]);
    const p = await probeMedia(clip1File);
    assert.ok(Math.abs((p.audioStartSec ?? 0) - 1.05) <= 0.05, `audioStartSec=${p.audioStartSec}`);
    assert.ok(Math.abs((p.audioDurationSec ?? 0) - 0.45) <= 0.05, `audioDurationSec=${p.audioDurationSec}`);

    const outputPath = path.join(project.rootDir, `assets/videos/out-delayed-045-${unusedSecondary}.mp4`);
    await stitchClips({
      clips: [{ path: clip1File, trimStartSec: 0, trimEndSec: 1.5 }, { path: clip2File, muted: true, trimEndSec: 1 }],
      outputPath, width: 160, height: 90, fps: 24,
    });
    const outProbe = await probeMedia(outputPath);
    assert.ok(Math.abs(outProbe.durationSec - 2.5) <= 0.15, `unusedSecondary=${unusedSecondary} duration=${outProbe.durationSec}`);
    assert.equal(await frameColor(outputPath, 1.35), 'red', `held frame before 1.5s (unusedSecondary=${unusedSecondary})`);
    assert.equal(await frameColor(outputPath, 1.65), 'blue', `clip 2 after 1.5s (unusedSecondary=${unusedSecondary})`);
    const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', outputPath, '-vn', '-ar', '8000',
      '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
    assert.equal(audible(pcm, 0.8), '', `silent before 1.05s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.05), 'A', `A starts at 1.05s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.25), 'A', `A plays through 1.43s (unusedSecondary=${unusedSecondary})`);
    assert.equal(audible(pcm, 1.6), '', `silent after 1.5s (unusedSecondary=${unusedSecondary})`);
  }
});

test('late-starting MP4 and Matroska video keep shot 2 picture, dialogue, and caption aligned', async t => {
  const { server, canvas, project, media } = await fixture(t);
  const clip2File = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2File]);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.7));

  const cases = [
    { ext: 'mp4', dur: 1, offset: 0.75 },
    { ext: 'mkv', dur: 3, offset: 1 },
    { ext: 'mkv', dur: 3, offset: 2 },
  ] as const;

  for (const { ext, dur, offset } of cases) {
    const rel = `assets/videos/late-${dur}-${offset}.${ext}`;
    const clip1File = path.join(project.rootDir, rel);
    await exec('ffmpeg', ['-y',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${dur}`,
      '-itsoffset', String(offset), '-f', 'lavfi', '-i', `color=c=red:s=160x90:d=${dur}:r=24`,
      '-map', '1:v:0', '-map', '0:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File]);
    const shot2Start = dur + offset;
    const caseMedia = {
      ...media,
      '1': { ...media['1'], relativePath: rel, name: path.basename(rel), durationSec: shot2Start },
      '2': { ...media['2'], durationSec: 2 },
      A: { ...media.A, durationSec: 0.7 },
    };

    for (const keepClipAudio of [true, false] as const) {
      for (const mode of ['storyboard', 'canvas'] as const) {
        const { doc, body } = stitchCase({
          id: `late-${ext}-${dur}-${offset}-kca${keepClipAudio}-${mode}`,
          shots: 'B- A2',
          silent: 'B',
          clips: '12',
          voices: 'A',
          entry: mode === 'storyboard' ? 'B' : 'C',
          sub: 'B/A',
          voice: '-/A',
        }, canvas, caseMedia);
        const { srt, pcm, file } = await renderOutput(server, doc, { ...body, keepClipAudio }, project.rootDir);
        const label = `${ext} ${mode} (dur=${dur}s, offset=${offset}s, keepClipAudio=${keepClipAudio})`;
        const cues = cueStartsMs(srt);
        assert.deepEqual(cues.map(c => c.text), ['B', 'A'], label + ' caption texts');
        assert.equal(cues[0].startMs, 0, label + ' shot 1 caption at 0 ms');
        assert.ok(Math.abs(cues[1].startMs - shot2Start * 1000) <= 50, `${label} shot 2 caption at ${cues[1].startMs} ms (expected ~${shot2Start * 1000} ms)`);
        assert.equal(await frameColor(file, shot2Start - 0.15), 'red', label + ' shot 1 picture before cut');
        assert.equal(await frameColor(file, shot2Start + 0.15), 'blue', label + ' shot 2 picture after cut');
        assert.equal(audible(pcm, shot2Start - 0.5), '', label + ': A must not play before cut');
        assert.equal(audible(pcm, shot2Start), 'A', label + `: A starts at ${shot2Start} s`);
        assert.equal(audible(pcm, shot2Start + 0.45), 'A', label + `: A tail at ${shot2Start + 0.45} s`);
      }
    }
  }
});

test('repeated clips with slight retained audio overhang stay locked to decoded cuts within one frame', async t => {
  const { server, canvas, project, media } = await fixture(t);
  await writeFile(path.join(project.rootDir, media.B.relativePath), tone('B', 0.45));
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.6));
  const audibleAt = (pcm: Buffer, startSec: number) => audible(pcm, Math.round(startSec * 8000) / 8000);
  const fps = 24;
  // Allow 1 frame plus 1 ms SRT timestamp rounding so exact 1-frame deltas do not trip IEEE-754 bounds.
  const maxDriftMs = 1000 / fps + 1;

  for (const [label, count, audioDur, midIdx] of [
    ['12x1.005s', 12, 1.005, 5],
    ['16x1.35s', 16, 1.35, 7],
  ] as const) {
    const redFile = path.join(project.rootDir, `assets/videos/rep-${count}-red.mp4`);
    const blueFile = path.join(project.rootDir, `assets/videos/rep-${count}-blue.mp4`);
    for (const [dest, color] of [[redFile, 'red'], [blueFile, 'blue']] as const) {
      await exec('ffmpeg', ['-y',
        '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:d=1:r=${fps}`,
        '-f', 'lavfi', '-i', `anullsrc=channel_layout=mono:sample_rate=44100:d=${audioDur}`,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', dest]);
    }
    const videoNodes: CanvasDocument['nodes'] = [];
    for (let i = 0; i < count; i++) {
      const rel = `assets/videos/rep-${count}-${i}.mp4`;
      await copyFile(i % 2 === 0 ? redFile : blueFile, path.join(project.rootDir, rel));
      videoNodes.push({
        id: `v${i}`, type: 'video', position: { x: i * 100, y: 0 },
        data: {
          nodeType: 'video', label: `v${i}`, status: 'completed',
          outputAssets: [{ id: `va${i}`, kind: 'video', relativePath: rel, name: path.basename(rel), createdAt: '', durationSec: audioDur }],
        },
      });
    }
    const audioNodes: CanvasDocument['nodes'] = [
      { id: 'aB', type: 'audio', position: { x: 0, y: 200 }, data: { nodeType: 'audio', label: 'aB', status: 'completed', outputAssets: [{ ...media.B, durationSec: 0.45 }] } },
      { id: 'aA', type: 'audio', position: { x: 200, y: 200 }, data: { nodeType: 'audio', label: 'aA', status: 'completed', outputAssets: [{ ...media.A, durationSec: 0.6 }] } },
    ];
    const lastIdx = count - 1;
    const scriptNode: CanvasDocument['nodes'][number] = {
      id: 's0', type: 'script', position: { x: 0, y: 400 },
      data: {
        nodeType: 'script', label: 's0', status: 'completed',
        scriptShots: videoNodes.map((v, i) => ({
          id: `sh${i}`, index: i + 1, title: '', scene: '', visualPrompt: '', durationSec: audioDur, dialogue: `S${i + 1}`,
          videoNodeId: v.id,
          ...(i === midIdx ? { audioNodeId: 'aB' } : i === lastIdx ? { audioNodeId: 'aA' } : {}),
        })),
      },
    };
    const doc: CanvasDocument = { ...canvas, nodes: [...videoNodes, ...audioNodes, scriptNode], edges: [] };
    const clipPaths = videoNodes.map(n => n.data.outputAssets![0].relativePath);
    const audioPaths = [media.B.relativePath, media.A.relativePath];
    const { srt, pcm, file } = await renderOutput(server, doc, {
      clipPaths, audioPaths, generateSrt: true, fps, keepClipAudio: true,
    }, project.rootDir);

    const { stdout: rgb } = await exec('ffmpeg', [
      '-v', 'error', '-i', file, '-vf', 'scale=1:1:flags=area', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
    ], { encoding: 'buffer', maxBuffer: 1024 * 1024 });
    const totalFrames = Math.floor(rgb.length / 3);
    const isRed = (f: number) => rgb[f * 3] > rgb[f * 3 + 2];
    const cutFrames: number[] = [];
    for (let f = 1; f < totalFrames; f++) {
      if (isRed(f) !== isRed(f - 1)) cutFrames.push(f);
    }
    assert.equal(cutFrames.length, count - 1, `${label}: expected ${count - 1} color cuts, got ${cutFrames.length}`);

    const cues = cueStartsMs(srt);
    assert.equal(cues.length, count, `${label}: cue count`);
    assert.equal(cues[0].startMs, 0, `${label}: cue 0 starts at 0 ms`);
    const bad: string[] = [];
    for (let i = 1; i < count; i++) {
      const cutMs = cutFrames[i - 1] * 1000 / fps;
      const driftMs = Math.abs(cues[i].startMs - cutMs);
      if (driftMs > maxDriftMs) bad.push(`cut ${i} cue ${cues[i].startMs}ms vs frame ${cutMs.toFixed(1)}ms (drift ${driftMs.toFixed(1)}ms)`);
    }
    assert.deepEqual(bad, [], label);

    const midCutSec = cutFrames[midIdx - 1] / fps;
    const lastCutSec = cutFrames[lastIdx - 1] / fps;
    assert.equal(audibleAt(pcm, midCutSec - 0.25), '', `${label}: B must not start before shot ${midIdx + 1}`);
    assert.equal(audibleAt(pcm, midCutSec + 0.05), 'B', `${label}: B plays on shot ${midIdx + 1}`);
    assert.equal(audibleAt(pcm, lastCutSec - 0.25), '', `${label}: A must not start before shot ${lastIdx + 1}`);
    assert.equal(audibleAt(pcm, lastCutSec + 0.05), 'A', `${label}: A plays on shot ${lastIdx + 1}`);
  }
});

describe('overflow and trailing narration scheduling', () => {
  let root = '', server!: Awaited<ReturnType<typeof createServer>>, project!: { id: string; rootDir: string }, canvas!: CanvasDocument;
  const clips: Record<number, AssetRef> = {};
  const toneCache = new Map<string, AssetRef>();

  const getTone = async (k: string, d: number): Promise<AssetRef> => {
    const ck = `${k}-${d}`;
    const hit = toneCache.get(ck);
    if (hit) return hit;
    const relativePath = `assets/audio/${ck}.wav`;
    await writeFile(path.join(project.rootDir, relativePath), tone(k, d));
    const ref: AssetRef = { id: ck, kind: 'audio', relativePath, name: `${ck}.wav`, createdAt: '', durationSec: d };
    toneCache.set(ck, ref);
    return ref;
  };

  const renderAudio = async (doc: CanvasDocument, body: object) => {
    await server.store.updateCanvas(doc.projectId, doc.id, { nodes: doc.nodes, edges: doc.edges });
    // Square 720p at 12 fps cuts H.264 encode work ~72% for audio-only assertions without changing integer-second cuts.
    const res = await server.app.request('/api/projects/' + doc.projectId + '/canvases/' + doc.id + '/stitch?wait=1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, resolution: '720p', aspectRatio: '1:1', fps: 12 }),
    });
    const result = await res.json() as { asset: AssetRef };
    assert.equal(res.status, 200, JSON.stringify(result));
    const file = path.join(project.rootDir, result.asset.relativePath);
    const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ar', '8000',
      '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
    return pcm;
  };

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'stitch-overhang-sched-'));
    server = await createServer({ projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'), enableWatcher: false });
    ({ project, canvas } = await server.store.createProject({ name: 'Stitch Overhang Sched' }));
    await Promise.all(([1, 2, 3, 4] as const).map(async d => {
      const relativePath = `assets/videos/clip-${d}s.mp4`;
      const color = d === 1 ? 'red' : d === 2 ? 'green' : 'blue';
      await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:d=${d}:r=12`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(project.rootDir, relativePath)]);
      clips[d] = { id: `c${d}`, kind: 'video', relativePath, name: `clip-${d}s.mp4`, createdAt: '', durationSec: d };
    }));
  });

  after(async () => {
    if (server) await server.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  test('deferred overflow yields to trailing standalone narration that cannot fit an earlier gap without disturbing ordered overflow', async () => {
    const makeClipNodes = async (xDur: number, bDur: number, yDur: number, cDur?: number, ordered = false): Promise<{ doc: CanvasDocument; body: object }> => {
      const audioKeys = ordered
        ? (cDur !== undefined ? ['B', 'X', 'Y', 'C'] : ['B', 'X', 'Y'])
        : (cDur !== undefined ? ['X', 'B', 'Y', 'C'] : ['X', 'B', 'Y']);
      const durs: Record<string, number> = { X: xDur, B: bDur, Y: yDur, ...(cDur !== undefined ? { C: cDur } : {}) };
      const refs = await Promise.all(audioKeys.map(k => getTone(k, durs[k])));
      const nodes: CanvasDocument['nodes'] = [
        { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'v1', status: 'completed', outputAssets: [clips[1]] } },
        { id: 'v2', type: 'video', position: { x: 300, y: 0 }, data: { nodeType: 'video', label: 'v2', status: 'completed', outputAssets: [clips[4]] } },
        ...audioKeys.map((k, i) => ({
          id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
          data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs[i]] },
        })),
        {
          id: 's0', type: 'script', position: { x: 0, y: 400 },
          data: {
            nodeType: 'script', label: 's0', status: 'completed',
            scriptShots: [
              { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'Shot1' },
              { id: 's2', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 4, dialogue: 'Shot2', videoNodeId: 'v2', audioNodeId: 'aB' },
              { id: 's3', index: 3, title: '', scene: '', visualPrompt: '', durationSec: xDur, dialogue: 'Over', audioNodeId: 'aX' },
            ],
          },
        },
      ];
      return {
        doc: { ...canvas, nodes, edges: [] },
        body: { clipPaths: [clips[1].relativePath, clips[4].relativePath], audioPaths: refs.map(r => r.relativePath), generateSrt: true },
      };
    };

    // Case 1: 1s + 4s clips, X=2s (deferred), B=1s (clip 2), Y=1.5s, C=0.5s -> B [1..2], Y [2..3.5], C [3.5..4], X [4..5].
    const c1 = await makeClipNodes(2, 1, 1.5, 0.5);
    const o1 = await renderAudio(c1.doc, c1.body);
    assert.equal(audible(o1, 0.5), '', 'deferred 4-track: silent before shot 2');
    assert.equal(audible(o1, 1), 'B', 'deferred 4-track: B starts at 1 s');
    assert.equal(audible(o1, 1.8), 'B', 'deferred 4-track: B full through 1.98 s');
    assert.equal(audible(o1, 2), 'Y', 'deferred 4-track: Y starts at 2 s');
    assert.equal(audible(o1, 3.3), 'Y', 'deferred 4-track: Y full through 3.48 s');
    assert.equal(audible(o1, 3.5), 'C', 'deferred 4-track: C starts at 3.5 s');
    assert.equal(audible(o1, 3.8), 'C', 'deferred 4-track: C full through 3.98 s');
    assert.equal(audible(o1, 4), 'X', 'deferred 4-track: X remains audible at 4 s');
    assert.equal(audible(o1, 4.75), 'X', 'deferred 4-track: X audible through 4.93 s');

    // Case 2: 2s standalone narration plays in full ahead of deferred 2s overflow.
    const c2 = await makeClipNodes(2, 1, 2);
    const o2 = await renderAudio(c2.doc, c2.body);
    assert.equal(audible(o2, 1), 'B', 'deferred 2s standalone: B at 1 s');
    assert.equal(audible(o2, 2), 'Y', 'deferred 2s standalone: Y starts at 2 s');
    assert.equal(audible(o2, 3.8), 'Y', 'deferred 2s standalone: Y full through 3.98 s');
    assert.equal(audible(o2, 4), 'X', 'deferred 2s standalone: X audible at 4 s');
    assert.equal(audible(o2, 4.75), 'X', 'deferred 2s standalone: X audible through 4.93 s');

    // Case 3: all four fit in full after 1s cut when X=1s -> B [1..2], X [2..3], Y [3..4.5], C [4.5..5].
    const c3 = await makeClipNodes(1, 1, 1.5, 0.5);
    const o3 = await renderAudio(c3.doc, c3.body);
    assert.equal(audible(o3, 1), 'B', 'fitting 4-track: B at 1 s');
    assert.equal(audible(o3, 2), 'X', 'fitting 4-track: X stays at 2 s');
    assert.equal(audible(o3, 3), 'Y', 'fitting 4-track: Y at 3 s');
    assert.equal(audible(o3, 4.3), 'Y', 'fitting 4-track: Y full through 4.48 s');
    assert.equal(audible(o3, 4.5), 'C', 'fitting 4-track: C full at 4.5..5 s');

    // Case 4: already-ordered B, X, Y, C keeps X ahead of trailing standalone narration.
    const c4 = await makeClipNodes(2, 1, 1.5, 0.5, true);
    const o4 = await renderAudio(c4.doc, c4.body);
    assert.equal(audible(o4, 1), 'B', 'ordered BXYC: B at 1 s');
    assert.equal(audible(o4, 2), 'X', 'ordered BXYC: X stays ahead of Y at 2 s');
    assert.equal(audible(o4, 3.8), 'X', 'ordered BXYC: X full through 3.98 s');
    assert.equal(audible(o4, 4), 'Y', 'ordered BXYC: Y follows X at 4 s');
  });

  test('mixed deferred/ordered overflow keeps X before Z and trailing non-voice tracks do not suppress narration', async () => {
    const baseVideo = [
      { id: 'v1', type: 'video' as const, position: { x: 0, y: 0 }, data: { nodeType: 'video' as const, label: 'v1', status: 'completed' as const, outputAssets: [clips[1]] } },
      { id: 'v2', type: 'video' as const, position: { x: 300, y: 0 }, data: { nodeType: 'video' as const, label: 'v2', status: 'completed' as const, outputAssets: [clips[4]] } },
    ];
    const durs: Record<string, number> = { X: 2, B: 1, Z: 0.5, Y: 1.5, C: 0.5 };
    const refs = new Map(await Promise.all(Object.entries(durs).map(async ([k, d]) => [k, await getTone(k, d)] as const)));

    // Mixed deferred X and already-ordered Z with standalone Y: X must precede Z on both storyboard and canvas paths.
    for (const mode of ['storyboard', 'canvas'] as const) {
      const keys = ['X', 'B', 'Z', 'Y'] as const;
      const doc: CanvasDocument = {
        ...canvas,
        edges: [],
        nodes: [
          ...baseVideo,
          ...keys.map((k, i) => ({
            id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
            data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs.get(k)!] },
          })),
          {
            id: 's0', type: 'script', position: { x: 0, y: 400 },
            data: {
              nodeType: 'script', label: 's0', status: 'completed',
              scriptShots: [
                { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'Shot1' },
                { id: 's2', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 4, dialogue: 'Shot2', videoNodeId: 'v2', audioNodeId: 'aB' },
                { id: 's3', index: 3, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'OverX', audioNodeId: 'aX' },
                { id: 's4', index: 4, title: '', scene: '', visualPrompt: '', durationSec: 0.5, dialogue: 'OverZ', audioNodeId: 'aZ' },
              ],
            },
          },
        ],
      };
      const body = mode === 'storyboard'
        ? { clipPaths: [clips[1].relativePath, clips[4].relativePath], audioPaths: keys.map(k => refs.get(k)!.relativePath), generateSrt: true }
        : { generateSrt: true };
      const pcm = await renderAudio(doc, body);
      assert.equal(audible(pcm, 1), 'B', `${mode}: B at 1 s`);
      assert.equal(audible(pcm, 2), 'X', `${mode}: X precedes Z at 2 s`);
      assert.equal(audible(pcm, 3.5), 'X', `${mode}: X still audible at 3.5 s`);
      assert.equal(audible(pcm, 4), 'Z', `${mode}: Z follows X at 4 s`);
      assert.equal(audible(pcm, 4.5), 'Y', `${mode}: Y follows Z at 4.5 s`);
    }

    // Shot-indexed music/sfx at start vs end must keep B at 1 s, Y full (2..3.5 s), and C full (3.5..4 s).
    for (const role of ['bgm', 'sfx'] as const) {
      const extraPath = path.join(project.rootDir, `assets/audio/extra-${role}.wav`);
      await writeFile(extraPath, makeValidWav(0.5));
      const extraRef: AssetRef = { id: `e${role}`, kind: 'audio', relativePath: `assets/audio/extra-${role}.wav`, name: `extra-${role}.wav`, createdAt: '', durationSec: 0.5, role };
      const extraNode: CanvasDocument['nodes'][number] = {
        id: `aE${role}`, type: 'audio', position: { x: 800, y: 200 },
        data: { nodeType: 'audio', label: `aE${role}`, status: 'completed', audioTrackKind: role, outputAssets: [extraRef] },
      };
      const baseAudio = (['X', 'B', 'Y', 'C'] as const).map((k, i) => ({
        id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
        data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs.get(k)!] },
      }));
      for (const atEnd of [false, true] as const) {
        const order = atEnd ? [...baseAudio, extraNode] : [extraNode, ...baseAudio];
        const doc: CanvasDocument = {
          ...canvas,
          edges: [],
          nodes: [
            ...baseVideo,
            ...order,
            {
              id: 's0', type: 'script', position: { x: 0, y: 400 },
              data: {
                nodeType: 'script', label: 's0', status: 'completed',
                scriptShots: [
                  { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'Shot1' },
                  // Place shot-indexed non-voice track before s2 so s2 remains the bound owner of v2 while giving sE clipIndex=1.
                  { id: 'sE', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 0.5, dialogue: '', videoNodeId: 'v2', audioNodeId: `aE${role}` },
                  { id: 's2', index: 3, title: '', scene: '', visualPrompt: '', durationSec: 4, dialogue: 'Shot2', videoNodeId: 'v2', audioNodeId: 'aB' },
                  { id: 's3', index: 4, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'Over', audioNodeId: 'aX' },
                ],
              },
            },
          ],
        };
        const label = `${role} at ${atEnd ? 'end' : 'start'}`;
        const pcm = await renderAudio(doc, {
          clipPaths: [clips[1].relativePath, clips[4].relativePath],
          audioPaths: order.map(n => n.data.outputAssets![0].relativePath),
          generateSrt: true,
        });
        assert.equal(audible(pcm, 1), 'B', `${label}: B on shot 2 at 1 s`);
        assert.equal(audible(pcm, 2), 'Y', `${label}: Y starts at 2 s`);
        assert.equal(audible(pcm, 3.3), 'Y', `${label}: Y full through 3.48 s`);
        assert.equal(audible(pcm, 3.5), 'C', `${label}: C starts at 3.5 s`);
        assert.equal(audible(pcm, 3.8), 'C', `${label}: C full through 3.98 s`);
        assert.equal(audible(pcm, 4), 'X', `${label}: X audible at 4 s`);
      }
    }
  });

  test('reordered overflow after final bound voice lets standalone narration use earlier gap', async () => {
    const keys = ['B', 'Z', 'Y', 'X'] as const;
    const durs = { B: 1.5, Z: 0.5, Y: 2, X: 2 } as const;
    const refs = new Map(await Promise.all(keys.map(async k => [k, await getTone(k, durs[k])] as const)));
    for (const mode of ['storyboard', 'canvas'] as const) {
      const doc: CanvasDocument = {
        ...canvas,
        edges: [],
        nodes: [
          { id: 'v1', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'v1', status: 'completed', outputAssets: [clips[2]] } },
          { id: 'v2', type: 'video', position: { x: 300, y: 0 }, data: { nodeType: 'video', label: 'v2', status: 'completed', outputAssets: [clips[4]] } },
          ...keys.map((k, i) => ({
            id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
            data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs.get(k)!] },
          })),
          {
            id: 's0', type: 'script', position: { x: 0, y: 400 },
            data: {
              nodeType: 'script', label: 's0', status: 'completed',
              scriptShots: [
                { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'Shot1' },
                { id: 's2', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 4, dialogue: 'Shot2', videoNodeId: 'v2', audioNodeId: 'aB' },
                { id: 's3', index: 3, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'OverX', audioNodeId: 'aX' },
                { id: 's4', index: 4, title: '', scene: '', visualPrompt: '', durationSec: 0.5, dialogue: 'OverZ', audioNodeId: 'aZ' },
              ],
            },
          },
        ],
      };
      const body = mode === 'storyboard'
        ? { clipPaths: [clips[2].relativePath, clips[4].relativePath], audioPaths: keys.map(k => refs.get(k)!.relativePath), generateSrt: true }
        : { generateSrt: true };
      const pcm = await renderAudio(doc, body);
      assert.equal(audible(pcm, 0), 'Y', `${mode}: Y uses opening gap at 0 s`);
      assert.equal(audible(pcm, 1.8), 'Y', `${mode}: Y full through 1.98 s`);
      assert.equal(audible(pcm, 2), 'B', `${mode}: B aligned to shot 2 at 2 s`);
      assert.equal(audible(pcm, 3.3), 'B', `${mode}: B full through 3.48 s`);
      assert.equal(audible(pcm, 3.5), 'X', `${mode}: X precedes Z at 3.5 s`);
      assert.equal(audible(pcm, 5.3), 'X', `${mode}: X full through 5.48 s`);
      assert.equal(audible(pcm, 5.5), 'Z', `${mode}: Z follows X at 5.5 s`);
      assert.equal(audible(pcm, 5.8), 'Z', `${mode}: Z full through 5.98 s`);
    }
  });

  test('trailing narration packs after ordered overflow so X, B, Z, C, Y and Z, B, X, C, Y play all five in full', async () => {
    for (const [xDur, zDur] of [[3, 1], [1, 3]] as const) {
      const durs = { B: 1, X: xDur, Z: zDur, C: 3, Y: 1 } as const;
      const zStart = 1 + xDur;
      const refs = new Map(await Promise.all((Object.entries(durs) as Array<[keyof typeof durs, number]>).map(async ([k, d]) => [k, await getTone(k, d)] as const)));
      for (const seq of [['X', 'B', 'Z', 'C', 'Y'], ['Z', 'B', 'X', 'C', 'Y']] as const) {
        for (const mode of ['storyboard', 'canvas'] as const) {
          const doc: CanvasDocument = {
            ...canvas,
            edges: [],
            nodes: [
              ...([3, 4, 2] as const).map((d, i) => ({
                id: `v${i + 1}`, type: 'video' as const, position: { x: i * 200, y: 0 },
                data: { nodeType: 'video' as const, label: `v${i + 1}`, status: 'completed' as const, outputAssets: [clips[d]] },
              })),
              ...seq.map((k, i) => ({
                id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
                data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs.get(k)!] },
              })),
              {
                id: 's0', type: 'script', position: { x: 0, y: 400 },
                data: {
                  nodeType: 'script', label: 's0', status: 'completed',
                  scriptShots: [
                    { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 3, dialogue: 'Shot1', videoNodeId: 'v1', audioNodeId: 'aB' },
                    { id: 's2', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 4, dialogue: 'Shot2', videoNodeId: 'v2' },
                    { id: 's3', index: 3, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'Shot3', videoNodeId: 'v3' },
                    { id: 's4', index: 4, title: '', scene: '', visualPrompt: '', durationSec: xDur, dialogue: 'OverX', audioNodeId: 'aX' },
                    { id: 's5', index: 5, title: '', scene: '', visualPrompt: '', durationSec: zDur, dialogue: 'OverZ', audioNodeId: 'aZ' },
                  ],
                },
              },
            ],
          };
          const body = mode === 'storyboard'
            ? { clipPaths: [clips[3].relativePath, clips[4].relativePath, clips[2].relativePath], audioPaths: seq.map(k => refs.get(k)!.relativePath), generateSrt: true }
            : { generateSrt: true };
          const label = `${seq.join('')} X=${xDur} Z=${zDur} ${mode}`;
          const pcm = await renderAudio(doc, body);
          assert.equal(audible(pcm, 0), 'B', `${label}: B starts at 0 s`);
          assert.equal(audible(pcm, 0.8), 'B', `${label}: B full through 0.98 s`);
          assert.equal(audible(pcm, 1), 'X', `${label}: X starts at 1 s`);
          assert.equal(audible(pcm, zStart - 0.2), 'X', `${label}: X full before ${zStart} s`);
          assert.equal(audible(pcm, zStart), 'Z', `${label}: Z follows X at ${zStart} s`);
          assert.equal(audible(pcm, 4.8), 'Z', `${label}: Z full through 4.98 s`);
          assert.equal(audible(pcm, 5), 'C', `${label}: C starts at 5 s`);
          assert.equal(audible(pcm, 7.8), 'C', `${label}: C full through 7.98 s`);
          assert.equal(audible(pcm, 8), 'Y', `${label}: Y starts at 8 s`);
          assert.equal(audible(pcm, 8.8), 'Y', `${label}: Y full through 8.98 s`);
        }
      }
    }
  });

  test('reordered three-clip overflow packs trailing narration consecutively so final 0.5 s plays in full', async () => {
    const keys = ['X', 'B', 'Y', 'C'] as const;
    const durs = { X: 0.8, B: 1, Y: 2, C: 0.5 } as const;
    const refs = new Map(await Promise.all(keys.map(async k => [k, await getTone(k, durs[k])] as const)));
    for (const mode of ['storyboard', 'canvas'] as const) {
      const doc: CanvasDocument = {
        ...canvas,
        edges: [],
        nodes: [
          ...([1, 2, 2] as const).map((d, i) => ({
            id: `v${i + 1}`, type: 'video' as const, position: { x: i * 200, y: 0 },
            data: { nodeType: 'video' as const, label: `v${i + 1}`, status: 'completed' as const, outputAssets: [clips[d]] },
          })),
          ...keys.map((k, i) => ({
            id: `a${k}`, type: 'audio' as const, position: { x: i * 160, y: 200 },
            data: { nodeType: 'audio' as const, label: `a${k}`, status: 'completed' as const, outputAssets: [refs.get(k)!] },
          })),
          {
            id: 's0', type: 'script', position: { x: 0, y: 400 },
            data: {
              nodeType: 'script', label: 's0', status: 'completed',
              scriptShots: [
                { id: 's1', index: 1, title: '', scene: '', visualPrompt: '', durationSec: 1, dialogue: 'Shot1' },
                { id: 's2', index: 2, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'Shot2', videoNodeId: 'v2', audioNodeId: 'aB' },
                { id: 's3', index: 3, title: '', scene: '', visualPrompt: '', durationSec: 2, dialogue: 'Shot3', videoNodeId: 'v3' },
                { id: 's4', index: 4, title: '', scene: '', visualPrompt: '', durationSec: 0.8, dialogue: 'Over', audioNodeId: 'aX' },
              ],
            },
          },
        ],
      };
      const body = mode === 'storyboard'
        ? { clipPaths: [clips[1].relativePath, clips[2].relativePath, clips[2].relativePath], audioPaths: keys.map(k => refs.get(k)!.relativePath), generateSrt: true }
        : { generateSrt: true };
      const pcm = await renderAudio(doc, body);
      assert.equal(audible(pcm, 0.5), '', `${mode}: silent before shot 2`);
      assert.equal(audible(pcm, 1), 'B', `${mode}: B aligned to shot 2 at 1 s`);
      assert.equal(audible(pcm, 1.8), 'B', `${mode}: B full through 1.98 s`);
      assert.equal(audible(pcm, 2), 'Y', `${mode}: Y packs at 2 s`);
      assert.equal(audible(pcm, 3.8), 'Y', `${mode}: Y full through 3.98 s`);
      assert.equal(audible(pcm, 4), 'C', `${mode}: C starts at 4 s`);
      assert.equal(audible(pcm, 4.3), 'C', `${mode}: C full 0.5 s through 4.48 s`);
      assert.equal(audible(pcm, 4.5), 'X', `${mode}: X follows C at 4.5 s`);
      assert.equal(audible(pcm, 4.75), 'X', `${mode}: X audible through 4.93 s`);
    }
  });
});
