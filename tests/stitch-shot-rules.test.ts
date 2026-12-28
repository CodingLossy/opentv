import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { canvasSources, matchStitchAssets, resolveStitchShots, stitchSources } from '../shared/stitch-sources.ts';
import type { AssetRef, CanvasDocument } from '../shared/types.ts';
import { ffmpegMedia, type StitchAudioInput } from '../server/media/ffmpeg.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { stitchCase, stitchCases } from './helpers/stitch-cases.ts';

const exec = promisify(execFile);
const tones = 'ABCXY';

async function fixture(t: TestContext, render = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stitch-rules-'));
  const server = await createServer({ projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.store.createProject({ name: 'Stitch' });
  const media: Record<string, AssetRef> = {};
  const file = path.join(root, 'clip.mp4');
  if (render) await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const video = render ? await readFile(file) : VALID_MP4_BUFFER;
  const image = makeValidPng(640, 360);
  for (const key of tones + '1234ab') {
    const kind = tones.includes(key) ? 'audio' : /\d/.test(key) ? 'video' : 'image';
    const name = key + { audio: '.wav', video: '.mp4', image: '.png' }[kind];
    const relativePath = 'assets/' + { audio: 'audio', video: 'videos', image: 'images' }[kind] + '/' + name;
    const buffer = kind === 'audio' ? tone(key) : kind === 'image' ? image : video;
    await writeFile(path.join(project.rootDir, relativePath), buffer);
    media[key] = { id: key, kind, relativePath, name, createdAt: '', durationSec: kind === 'audio' ? 0.32 : 1 };
  }
  return { server, project, canvas, media, video, image };
}

function tone(key: string) {
  const wav = makeValidWav(0.32);
  const hz = 400 + 200 * tones.indexOf(key);
  for (let i = 0; i < (wav.length - 44) / 2; i++) wav.writeInt16LE(Math.round(4096 * Math.sin(i * hz * Math.PI / 4000)), 44 + 2 * i);
  return wav;
}

test('shot assignments across canvas, storyboard, export dialog and connected editor', async t => {
  const { server, project, canvas, media } = await fixture(t);
  // Inspect editor ownership before the sequential audio clock runs.
  t.mock.method(ffmpegMedia, 'alignSequentialAudioTracks', async (_clips: unknown, tracks: StitchAudioInput[]) => tracks);
  for (const row of stitchCases) {
    const { doc, body } = stitchCase(row, canvas, media);
    const plan = stitchSources(doc, body);
    assert.equal(plan.blocked, false, row.id);
    let captions: Array<string | undefined>;
    let tracks: StitchAudioInput[];
    if (body.nodeId) {
      const resolved = await server.executor.resolveEditorStitchInputs(project, doc, body.nodeId);
      captions = resolved.shots.map(s => s.dialogue);
      tracks = body.audioPaths?.length === 0 ? [] : resolved.audioTracks;
    } else {
      assert.ok(plan.scope === 'canvas' || plan.scope === 'explicit');
      const result = resolveStitchShots(doc.nodes, plan.paths, doc.edges);
      captions = body.generateSrt ? result.shots.map(s => s.dialogue) : [];
      const sources = body.audioPaths
        ? matchStitchAssets(doc.nodes, body.audioPaths, 'audio', result.omittedAudio)
        : doc.nodes.filter(n => n.type === 'audio')
          .flatMap(node => (node.data.outputAssets ?? []).map(asset => ({ node, asset, path: asset.relativePath })));
      tracks = sources.flatMap(entry => {
        const { omitted, clipIndex } = result.audioTrack(entry.node, entry.asset);
        return omitted && !body.audioPaths ? [] : [{ path: entry.path, clipIndex }];
      });
    }
    assert.equal([...row.clips].map((_, i) => captions[i] || '-').join('/'), row.sub, row.id + ' captions');
    // A1 means file A at cut 1, A alone means an unindexed track. Sequential overflow,
    // music and sound effects need an explicit assignment distinct from the audible result.
    const expected = row.tracks?.split(' ') ?? row.voice.split('/').flatMap((v, i) => v === '-' ? [] : [v + (i + 1)]);
    const actual = tracks.map(track => path.parse(track.path).name +
      (track.clipIndex === undefined ? '' : String(track.clipIndex + 1)));
    assert.deepEqual(actual.sort(), expected.sort(), row.id + ' audio');
  }
});

test('unselected narration does not suppress music and effects on the same node', async t => {
  const { canvas, media } = await fixture(t);
  const row = stitchCases.find(r => r.id === 'G1')!;
  const { doc } = stitchCase(row, canvas, media);
  const source = doc.nodes.find(n => n.id === 'aA')!;
  const music = { ...media.X, role: 'bgm' } as const;
  const effect = { ...media.Y, role: 'sfx' } as const;
  source.data.outputAssets = [media.A, music, effect];
  const plan = canvasSources(doc.nodes, true, doc.edges);
  assert.deepEqual(plan.audioAssets, [music, effect, media.B]);
});

async function renderCase(server: Awaited<ReturnType<typeof createServer>>, doc: CanvasDocument,
  body: object, root: string, clips: string) {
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
  const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
  const sub: string[] = [], voice: string[] = [];
  let start = 0;
  for (const clip of clips) {
    sub.push(cues.get(start) ?? '-');
    const atCut = audible(pcm, start);
    const later = audible(pcm, start + 0.5);
    voice.push((atCut + (later ? '~' + later : '')) || '-');
    start += /[ab]/.test(clip) ? 3 : 1;
  }
  return { sub: sub.join('/'), voice: voice.join('/') };
}

// Measure the known synthetic tones over 100 ms, away from the cut and AAC padding.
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

test('rendered voiceovers follow cuts without moving background tracks or explicit standalone files', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  for (const id of ['B5', 'D10', 'G4', 'P7', 'M-02', 'M-05a', 'M-06a', 'M-12']) {
    const row = stitchCases.find(r => r.id === id)!;
    const { doc, body } = stitchCase(row, canvas, media);
    const actual = await renderCase(server, doc, body, project.rootDir, row.clips);
    assert.deepEqual(actual, { sub: row.sub, voice: row.voice }, id);
  }
});

test('comic template keeps positional captions and independent narration after offline generation', async t => {
  const { server, video, image } = await fixture(t, true);
  const { project, canvas } = await server.templateStore.instantiateProject(server.store, 'tpl-comic-changan-16x9');
  const shots = [...'ABC'].map((dialogue, i) => ({ index: i + 1, dialogue, title: dialogue,
    scene: 'Sky', visualPrompt: 'blue sky', motionPrompt: 'clouds', durationSec: 1 }));
  const executor = new WorkflowExecutor(server.store, {
    async generateText() { return { model: 'script', text: JSON.stringify({ shots }) }; },
    async generateImage() { return { model: 'image', outputs: [{ buffer: image, mimeType: 'image/png' }] }; },
    async generateVideo() { return { model: 'video', outputs: [{ buffer: video, mimeType: 'video/mp4' }] }; },
    async generateAudio() { return { model: 'audio', outputs: [{ buffer: tone('Y'), mimeType: 'audio/wav' }] }; },
  });
  for (const kind of ['script', 'image', 'video', 'audio']) {
    for (const node of canvas.nodes.filter(n => n.type === kind)) await executor.runNode(project.id, canvas.id, node.id);
  }
  const doc = await server.store.getCanvas(project.id, canvas.id);
  const generated = doc.nodes.find(n => n.type === 'script')!.data.scriptShots!;
  assert.equal(generated.length, 3);
  assert.ok(generated.every(s => !s.videoNodeId && !s.imageNodeId && !s.audioNodeId));
  const plan = canvasSources(doc.nodes, true, doc.edges);
  const body = { generateSrt: true, clipPaths: plan.sources.map(a => a.relativePath),
    audioPaths: plan.audioAssets.map(a => a.relativePath) };
  assert.deepEqual(await renderCase(server, doc, body, project.rootDir, '12'), { sub: 'A/B', voice: 'Y/-' });
});

test('boardroom template reuses the opening frame and syncs captions and narration after import', async t => {
  const { server, image, video } = await fixture(t, true);
  const { project, canvas } = await server.templateStore.instantiateProject(server.store, 'tpl-deciding-vote-9x16');
  const script = canvas.nodes.find(n => n.type === 'script')!;
  const lines = script.data.scriptShots!.map(shot => shot.dialogue);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line?.trim()));
  assert.equal(new Set(lines).size, 3);
  const refs: string[][] = [];
  const frames: string[] = [];
  const executor = new WorkflowExecutor(server.store, {
    async generateText() { throw new Error('Manual shots should not require a text model'); },
    async generateImage(input) {
      refs.push(input.imagePaths ?? []);
      return { model: 'image', outputs: [{ buffer: image, mimeType: 'image/png' }] };
    },
    async generateVideo(input) {
      assert.equal(input.aspectRatio, '9:16');
      assert.equal(input.durationSec, 5);
      assert.ok(input.firstFramePath);
      frames.push(input.firstFramePath);
      return { model: 'video', outputs: [{ buffer: video, mimeType: 'video/mp4' }] };
    },
    async generateAudio(input) {
      const index = lines.indexOf(input.text);
      assert.ok(index >= 0);
      return { model: 'audio', outputs: [{ buffer: tone(tones[index]), mimeType: 'audio/wav' }] };
    },
  });
  for (const kind of ['script', 'image', 'video', 'audio']) {
    for (const node of canvas.nodes.filter(n => n.type === kind)) await executor.runNode(project.id, canvas.id, node.id);
  }
  const doc = await server.store.getCanvas(project.id, canvas.id);
  const images = doc.nodes.filter(n => n.type === 'image').map(n => path.join(project.rootDir, n.data.outputAssets![0].relativePath));
  assert.deepEqual(refs, [[], [images[0]], [images[0]]]);
  assert.deepEqual(frames, images);
  const editor = doc.nodes.find(n => n.type === 'editor')!;
  assert.equal(editor.data.aspectRatio, '9:16');
  const cut = await renderCase(server, doc, { nodeId: editor.id, generateSrt: true }, project.rootDir, '123');
  assert.deepEqual(cut, { sub: lines.join('/'), voice: 'A/B/C' });
});
