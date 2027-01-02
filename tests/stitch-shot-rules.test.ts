import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { canvasSources, matchStitchAssets, orderStitchAudioTracks, resolveStitchShots, stitchSources } from '../shared/stitch-sources.ts';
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

function tone(key: string, durationSec = 0.32) {
  const wav = makeValidWav(durationSec);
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

test('stitch audio ordering keeps path order for matching and sorts scripted voices after bound shots', async t => {
  const { canvas, media } = await fixture(t);
  const sortStoryboard = (doc: CanvasDocument) => {
    const plan = canvasSources(doc.nodes, true, doc.edges);
    const { audioTrack, omittedAudio } = resolveStitchShots(doc.nodes, plan.sources.map(a => a.relativePath), doc.edges);
    const matched = matchStitchAssets(doc.nodes, plan.audioAssets.map(a => a.relativePath), 'audio', omittedAudio);
    return {
      raw: plan.audioAssets.map(a => a.id),
      ordered: orderStitchAudioTracks(matched.map(entry => ({
        id: entry.node?.id,
        assetId: entry.asset?.id,
        ...audioTrack(entry.node, entry.asset),
      }))),
    };
  };

  for (const voices of ['BXA', 'XBA', 'AXB', 'XAB', 'BAX', 'ABX']) {
    const { doc } = stitchCase({
      id: 'order-' + voices, shots: 'A1 B2 X-', clips: '12', entry: 'B', voices, sub: 'A/B', voice: 'A/B~X',
    }, canvas, media);
    const { raw, ordered } = sortStoryboard(doc);
    assert.deepEqual(raw, [...voices], voices + ' raw path order');
    assert.deepEqual(ordered.map(entry => entry.assetId), ['A', 'B', 'X'], voices + ' sorted');
  }

  // Multiple overflow lines preserve script order after bound dialogue while keeping bgm/sfx in place.
  const { doc } = stitchCase({
    id: 'order-multi-overflow', shots: 'A1 B2 X- Y-', clips: '12', entry: 'B',
    voices: 'CYBXA', roles: { C: 'bgm' }, sub: 'A/B', voice: 'A+C~C/B+C~C+X',
  }, canvas, media);
  const multi = sortStoryboard(doc);
  assert.deepEqual(multi.raw, ['C', 'Y', 'B', 'X', 'A']);
  assert.deepEqual(multi.ordered.map(entry => entry.assetId), ['C', 'A', 'B', 'X', 'Y']);

  // Preserving raw path order keeps repeated recordings matched to their own nodes before sorting voices.
  const reused = stitchCase({
    id: 'order-reused-B', shots: 'A1 B3', clips: '123', entry: 'B', voices: 'BYA', sub: 'A/-/B', voice: 'A/B/B',
  }, canvas, media);
  reused.doc.nodes.find(n => n.id === 'aY')!.data.outputAssets = [media.B];
  const reusedResult = sortStoryboard(reused.doc);
  assert.deepEqual(reusedResult.raw, ['B', 'B', 'A']);
  assert.deepEqual(reusedResult.ordered.map(entry => entry.id), ['aA', 'aY', 'aB']);

  // Standalone narration before a later bound cut keeps its preferred slot (bounded by the cut) when overflow is deferred.
  const xyB = orderStitchAudioTracks([
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const },
    { id: 'B', role: 'voiceover' as const, clipIndex: 2 },
  ]);
  assert.deepEqual(
    xyB.map(e => [e.id, e.clipIndex, e.preferredClipIndex, e.fitBeforeClipIndex]),
    [['Y', undefined, 1, 2], ['B', 2, undefined, undefined], ['X', undefined, undefined, undefined]],
  );

  // Multiple overflows or standalone narrations never collide with the later bound cut.
  const twoOverflows = orderStitchAudioTracks([
    { id: 'X2', role: 'voiceover' as const, overflowOrder: 1 },
    { id: 'X1', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const },
    { id: 'B', role: 'voiceover' as const, clipIndex: 2 },
  ]);
  assert.deepEqual(
    twoOverflows.map(e => [e.id, e.clipIndex, e.preferredClipIndex, e.fitBeforeClipIndex]),
    [
      ['Y', undefined, 1, 2],
      ['B', 2, undefined, undefined],
      ['X1', undefined, undefined, undefined],
      ['X2', undefined, undefined, undefined],
    ],
  );

  const twoStandalone = orderStitchAudioTracks([
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y1', role: 'voiceover' as const },
    { id: 'Y2', role: 'voiceover' as const },
    { id: 'B', role: 'voiceover' as const, clipIndex: 2 },
  ]);
  assert.deepEqual(
    twoStandalone.map(e => [e.id, e.clipIndex, e.preferredClipIndex]),
    [['Y1', undefined, undefined], ['Y2', undefined, undefined], ['B', 2, undefined], ['X', undefined, undefined]],
  );

  // Leading standalone narration stays in place ahead of bound shots even when overflow follows or precedes bound dialogue.
  const leadingTrailing = orderStitchAudioTracks([
    { id: 'Y', role: 'voiceover' as const },
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'B', role: 'voiceover' as const, clipIndex: 2 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
  ]);
  assert.deepEqual(leadingTrailing.map(e => [e.id, e.preferredClipIndex]), [['Y', undefined], ['A', undefined], ['B', undefined], ['X', undefined]]);

  const leadingWithEarlierOverflow = orderStitchAudioTracks([
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const },
    { id: 'B', role: 'voiceover' as const, clipIndex: 0 },
  ]);
  assert.deepEqual(
    leadingWithEarlierOverflow.map(e => [e.id, e.clipIndex, e.preferredClipIndex]),
    [['Y', undefined, undefined], ['B', 0, undefined], ['X', undefined, undefined]],
  );

  // Trailing standalone narration preserves relative order with scripted overflow after the final bound shot.
  const trailingNarration = orderStitchAudioTracks([
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'B', role: 'voiceover' as const, clipIndex: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const },
  ]);
  assert.deepEqual(
    trailingNarration.map(e => [e.id, e.packBeforeNextClip]),
    [['A', undefined], ['B', undefined], ['X', undefined], ['Y', undefined]],
  );

  // Deferred overflow packs after bound dialogue even without trailing standalone narration,
  // while overflow that already follows bound dialogue keeps its original slot.
  const deferredNoStandalone = orderStitchAudioTracks([
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'Y', role: 'voiceover' as const, overflowOrder: 1 },
  ]);
  assert.deepEqual(
    deferredNoStandalone.map(e => [e.id, e.packBeforeNextClip, e.packIfTruncated]),
    [['A', undefined, undefined], ['X', true, true], ['Y', undefined, undefined]],
  );

  // Reordered overflows (including middle elements in 3-track reversals and bound-free lists) set packIfTruncated,
  // while already-ordered overflows leave packIfTruncated unset.
  const swappedTail = orderStitchAudioTracks([
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'Y', role: 'voiceover' as const, overflowOrder: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
  ]);
  assert.deepEqual(
    swappedTail.map(e => [e.id, e.packBeforeNextClip, e.packIfTruncated]),
    [['A', undefined, undefined], ['X', undefined, true], ['Y', undefined, true]],
  );

  const reversedThree = orderStitchAudioTracks([
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'Z', role: 'voiceover' as const, overflowOrder: 2 },
    { id: 'Y', role: 'voiceover' as const, overflowOrder: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
  ]);
  assert.deepEqual(
    reversedThree.map(e => [e.id, e.packIfTruncated]),
    [['A', undefined], ['X', true], ['Y', true], ['Z', true]],
  );

  const alreadyOrdered = orderStitchAudioTracks([
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const, overflowOrder: 1 },
  ]);
  assert.deepEqual(
    alreadyOrdered.map(e => [e.id, e.packBeforeNextClip, e.packIfTruncated]),
    [['A', undefined, undefined], ['X', undefined, undefined], ['Y', undefined, undefined]],
  );

  const reversedNoBound = orderStitchAudioTracks([
    { id: 'Y', role: 'voiceover' as const, overflowOrder: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
  ]);
  assert.deepEqual(
    reversedNoBound.map(e => [e.id, e.packIfTruncated]),
    [['X', true], ['Y', true]],
  );

  // Deferred overflow ahead of trailing standalone narration may pack before the next clip cut when it fits.
  const deferredWithTrailing = orderStitchAudioTracks([
    { id: 'B', role: 'voiceover' as const, clipIndex: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'Y', role: 'voiceover' as const },
  ]);
  assert.deepEqual(
    deferredWithTrailing.map(e => [e.id, e.packBeforeNextClip]),
    [['A', undefined], ['B', undefined], ['X', true], ['Y', undefined]],
  );

  // Multiple trailing overflows sort in script order within their own slots without crossing standalone narration.
  const mixedTrailing = orderStitchAudioTracks([
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
    { id: 'B', role: 'voiceover' as const, clipIndex: 1 },
    { id: 'X2', role: 'voiceover' as const, overflowOrder: 1 },
    { id: 'Y', role: 'voiceover' as const },
    { id: 'X1', role: 'voiceover' as const, overflowOrder: 0 },
  ]);
  assert.deepEqual(mixedTrailing.map(e => e.id), ['A', 'B', 'X1', 'Y', 'X2']);

  // Without bound cuts, overflow keeps its place relative to standalone narration.
  const noBound = orderStitchAudioTracks([
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'Y', role: 'voiceover' as const },
  ]);
  assert.deepEqual(noBound.map(e => e.id), ['X', 'Y']);

  // Non-voiceover tracks stay in place around sorted bound voices, standalone narration, and deferred overflow.
  const mixed = [
    { id: 'bgm', role: 'bgm' as const },
    { id: 'B', role: 'voiceover' as const, clipIndex: 2 },
    { id: 'standalone', role: 'voiceover' as const },
    { id: 'sfx', role: 'sfx' as const, clipIndex: 1 },
    { id: 'X', role: 'voiceover' as const, overflowOrder: 0 },
    { id: 'A', role: 'voiceover' as const, clipIndex: 0 },
  ];
  assert.deepEqual(orderStitchAudioTracks(mixed).map(entry => entry.id), ['bgm', 'A', 'standalone', 'sfx', 'B', 'X']);
});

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
  return { srt, pcm };
}

async function renderCase(server: Awaited<ReturnType<typeof createServer>>, doc: CanvasDocument,
  body: object, root: string, clips: string) {
  const { srt, pcm } = await renderOutput(server, doc, body, root);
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

test('storyboard and explicit-path exports keep reordered scripted overflow after bound shot dialogue', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  // Issue #1164: A bound to shot 1, B bound to shot 2, scripted overflow X after B,
  // with recordings arranged in B, X, A order for both 0.6 s and 1.1 s durations.
  for (const durationSec of [0.6, 1.1]) {
    const xPath = path.join(project.rootDir, media.X.relativePath);
    await writeFile(xPath, tone('X', durationSec));
    const caseMedia = { ...media, X: { ...media.X, durationSec } };
    for (const mode of ['storyboard', 'explicit'] as const) {
      const { doc, body } = stitchCase({
        id: `1164-${mode}-${durationSec}`,
        shots: 'A1 B2 X-',
        clips: '12',
        voices: 'BXA',
        ...(mode === 'storyboard' ? { entry: 'B' } : { audio: 'BXA' }),
        sub: 'A/B',
        voice: 'A/B~X',
      }, canvas, caseMedia);
      const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
      const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
      const label = `${mode} (X=${durationSec}s)`;
      assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-'].join('/'), 'A/B', label + ' captions');
      // A plays in full at shot 1, B starts at the 1 s cut and plays in full, X follows B at 1.5 s.
      assert.equal(audible(pcm, 0), 'A', label + ' shot 1 start');
      assert.equal(audible(pcm, 0.12), 'A', label + ' shot 1 end');
      assert.equal(audible(pcm, 0.5), '', label + ' shot 1 gap');
      assert.equal(audible(pcm, 1), 'B', label + ' shot 2 cut');
      assert.equal(audible(pcm, 1.12), 'B', label + ' shot 2 end');
      assert.equal(audible(pcm, 1.5), 'X', label + ' overflow after B');
      assert.equal(audible(pcm, 1.75), 'X', label + ' overflow tail');
    }
  }
});

test('reordered scripted overflow preserves music, effects and standalone narration', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1.1));
  const caseMedia = { ...media, X: { ...media.X, durationSec: 1.1 } };

  // Music (C as bgm) and sound effect (Y as sfx) mixed with B, X, A scripted voices.
  const withMusicAndSfx = stitchCase({
    id: '1164-bgm-sfx',
    shots: 'A1 B2 X-',
    clips: '12',
    entry: 'B',
    voices: 'CBXYA',
    roles: { C: 'bgm', Y: 'sfx' },
    sub: 'A/B',
    voice: 'A+C+Y~C/B+C~C+X',
  }, canvas, caseMedia);
  assert.deepEqual(
    await renderCase(server, withMusicAndSfx.doc, withMusicAndSfx.body, project.rootDir, '12'),
    { sub: 'A/B', voice: 'A+C+Y~C/B+C~C+X' },
    'storyboard with bgm and sfx',
  );

  // Explicit standalone narration Y before bound voice B (no A in audioPaths) stays in slot 0.
  const standalone = stitchCase({
    id: '1164-standalone',
    shots: 'A1 B2',
    clips: '12',
    audio: 'YB',
    voices: 'ABY',
    sub: 'A/B',
    voice: 'Y/B',
  }, canvas, caseMedia);
  assert.deepEqual(
    await renderCase(server, standalone.doc, standalone.body, project.rootDir, '12'),
    { sub: 'A/B', voice: 'Y/B' },
    'standalone narration before bound dialogue',
  );
});

test('storyboard exports keep narration and effect timing when recordings are reused', async t => {
  const { server, canvas, project, media } = await fixture(t, true);

  await t.test('standalone narration reusing bound recording B plays at 1 s and 2 s', async () => {
    const longMedia = { ...media };
    for (const key of ['A', 'B'] as const) {
      await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
      longMedia[key] = { ...media[key], durationSec: 1 };
    }
    const sharedNarration = stitchCase({
      id: 'shared-narration-B',
      shots: 'A1 B3',
      clips: '123',
      entry: 'B',
      voices: 'BYA',
      sub: 'A/-/B',
      voice: 'A~A/B~B/B~B',
    }, canvas, longMedia);
    sharedNarration.doc.nodes.find(n => n.id === 'aY')!.data.outputAssets = [longMedia.B];
    const plan = canvasSources(sharedNarration.doc.nodes, true, sharedNarration.doc.edges);
    assert.deepEqual(
      await renderCase(server, sharedNarration.doc, {
        ...sharedNarration.body,
        audioPaths: plan.audioAssets.map(a => a.relativePath),
      }, project.rootDir, '123'),
      { sub: 'A/-/B', voice: 'A~A/B~B/B~B' },
    );
  });

  await t.test('sound effects keep original timing when one reuses a scripted recording', async () => {
    for (const key of ['A', 'B'] as const) {
      await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 0.32));
    }
    const sharedEffects = stitchCase({
      id: 'shared-sfx-B',
      shots: 'A1 B3',
      clips: '123',
      entry: 'B',
      voices: 'BCYA',
      roles: { C: 'sfx', Y: 'sfx' },
      sub: 'A/-/B',
      voice: 'A+B/Y/B',
    }, canvas, media);
    sharedEffects.doc.nodes.find(n => n.id === 'aC')!.data.outputAssets = [media.B];
    const plan = canvasSources(sharedEffects.doc.nodes, true, sharedEffects.doc.edges);
    assert.deepEqual(
      await renderCase(server, sharedEffects.doc, {
        ...sharedEffects.body,
        audioPaths: plan.audioAssets.map(a => a.relativePath),
      }, project.rootDir, '123'),
      { sub: 'A/-/B', voice: 'A+B/Y/B' },
    );
  });

  await t.test('scripted overflow stays after bound dialogue without swapping shared sound effects', async () => {
    await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1.1));
    const overflowMedia = { ...media, X: { ...media.X, durationSec: 1.1 } };
    const overflowWithSharedSfx = stitchCase({
      id: 'shared-sfx-with-overflow',
      shots: 'A1 B2 X-',
      clips: '12',
      entry: 'B',
      voices: 'BCYXA',
      roles: { C: 'sfx', Y: 'sfx' },
      sub: 'A/B',
      voice: 'A+B/B+Y~X',
    }, canvas, overflowMedia);
    overflowWithSharedSfx.doc.nodes.find(n => n.id === 'aC')!.data.outputAssets = [media.B];
    const plan = canvasSources(overflowWithSharedSfx.doc.nodes, true, overflowWithSharedSfx.doc.edges);
    assert.deepEqual(
      await renderCase(server, overflowWithSharedSfx.doc, {
        ...overflowWithSharedSfx.body,
        audioPaths: plan.audioAssets.map(a => a.relativePath),
      }, project.rootDir, '12'),
      { sub: 'A/B', voice: 'A+B/B+Y~X' },
    );
  });
});

test('deferring scripted overflow preserves standalone narration before a later bound shot', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  for (const key of ['X', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
  }

  for (const bDuration of [1, 0.32] as const) {
    await writeFile(path.join(project.rootDir, media.B.relativePath), tone('B', bDuration));
    const caseMedia = {
      ...media,
      X: { ...media.X, durationSec: 1 },
      Y: { ...media.Y, durationSec: 1 },
      B: { ...media.B, durationSec: bDuration },
    };

    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const { doc, body } = stitchCase({
        id: `overflow-standalone-${mode}-${bDuration}`,
        shots: 'A- C- B3 X-',
        silent: 'AC',
        clips: '123',
        voices: 'XYB',
        ...(mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XYB' }),
        sub: 'A/C/B',
        voice: bDuration === 1 ? '-/Y~Y/B~B' : '-/Y~Y/B~X',
      }, canvas, caseMedia);
      const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
      const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
      const label = `${mode} (B=${bDuration}s)`;
      assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-', cues.get(2) ?? '-'].join('/'), 'A/C/B', label + ' captions');
      assert.equal(audible(pcm, 0), '', label + ' shot 1 start');
      assert.equal(audible(pcm, 0.5), '', label + ' shot 1 mid');
      assert.equal(audible(pcm, 1), 'Y', label + ' standalone narration start at 1 s');
      assert.equal(audible(pcm, 1.5), 'Y', label + ' standalone narration mid');
      assert.equal(audible(pcm, 1.8), 'Y', label + ' standalone narration end');
      assert.equal(audible(pcm, 2), 'B', label + ' bound dialogue start at 2 s');
      assert.equal(audible(pcm, 2.5), bDuration === 1 ? 'B' : 'X', label + ' shot 3 tail');
    }
  }
});

test('trailing standalone narration preserves scripted overflow order after the final bound shot', async t => {
  const { server, canvas, project, media } = await fixture(t, true);

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'ABXY' };

    // Two 1 s clips: A at 0 s, B at 1 s, scripted overflow X remains audible at 1.5 s ahead of trailing Y.
    const twoClips = stitchCase({
      id: `trailing-narration-2clips-${mode}`,
      shots: 'A1 B2 X-',
      clips: '12',
      voices: 'ABXY',
      ...modeField,
      sub: 'A/B',
      voice: 'A/B~X',
    }, canvas, media);
    assert.deepEqual(
      await renderCase(server, twoClips.doc, twoClips.body, project.rootDir, '12'),
      { sub: 'A/B', voice: 'A/B~X' },
      `${mode} 2 clips (X at 1.5 s)`,
    );

    // Three 1 s clips (third silent): X plays at 2 s ahead of trailing standalone narration Y at 2.5 s.
    const threeClips = stitchCase({
      id: `trailing-narration-3clips-${mode}`,
      shots: 'A1 B2 C- X-',
      silent: 'C',
      clips: '123',
      voices: 'ABXY',
      ...modeField,
      sub: 'A/B/C',
      voice: 'A/B/X~Y',
    }, canvas, media);
    assert.deepEqual(
      await renderCase(server, threeClips.doc, threeClips.body, project.rootDir, '123'),
      { sub: 'A/B/C', voice: 'A/B/X~Y' },
      `${mode} 3 clips (X precedes Y)`,
    );
  }
});

test('leading standalone narration preserves bound dialogue and trailing overflow', async t => {
  const { server, canvas, project, media } = await fixture(t, true);

  // Shorter case: two 1 s clips with short recordings Y, A, B, X — X remains audible at 1.5 s.
  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'YABX' };
    const shortCase = stitchCase({
      id: `leading-narration-short-${mode}`,
      shots: 'A1 B2 X-',
      clips: '12',
      voices: 'YABX',
      ...modeField,
      sub: 'A/B',
      voice: 'Y~A/B~X',
    }, canvas, media);
    assert.deepEqual(
      await renderCase(server, shortCase.doc, shortCase.body, project.rootDir, '12'),
      { sub: 'A/B', voice: 'Y~A/B~X' },
      `${mode} short leading narration`,
    );
  }

  // Longer case: clips lasting 2 s, 0.5 s and 1 s with 1.6 s Y, bound A and B, then overflow X.
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 2], ['2', 0.5], ['3', 1]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 1.6));
  timedMedia.Y = { ...media.Y, durationSec: 1.6 };

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'YABX' };
    const longCase = stitchCase({
      id: `leading-narration-long-${mode}`,
      shots: 'A1 C- B3 X-',
      silent: 'C',
      clips: '123',
      voices: 'YABX',
      ...modeField,
      sub: 'A/C/B',
      voice: 'Y/A/B~X',
    }, canvas, timedMedia);
    const { pcm } = await renderOutput(server, longCase.doc, longCase.body, project.rootDir);
    const label = `${mode} long leading narration`;
    assert.equal(audible(pcm, 0), 'Y', label + ' Y start');
    assert.equal(audible(pcm, 1), 'Y', label + ' Y mid');
    assert.equal(audible(pcm, 1.6), 'A', label + ' A after Y');
    assert.equal(audible(pcm, 2.5), 'B', label + ' B at 2.5 s');
    assert.equal(audible(pcm, 3), 'X', label + ' X at 3 s');
  }

  // Deferred overflow before a long standalone Y: when 1.6 s Y does not fit in the 0.5 s gap [2 s, 2.5 s],
  // Y starts at 0 s instead of pushing B (2.5 s) and X (3 s) past the 3.5 s video.
  const tightGap = stitchCase({
    id: 'overflow-tight-gap-duration-fit',
    shots: 'A- C- B3 X-',
    silent: 'AC',
    clips: '123',
    voices: 'XYB',
    entry: 'B',
    sub: 'A/C/B',
    voice: 'Y/-/B~X',
  }, canvas, timedMedia);
  const { pcm } = await renderOutput(server, tightGap.doc, tightGap.body, project.rootDir);
  assert.equal(audible(pcm, 0), 'Y', 'tight gap Y falls back to 0 s');
  assert.equal(audible(pcm, 1), 'Y', 'tight gap Y audible through 1 s');
  assert.equal(audible(pcm, 2.5), 'B', 'tight gap B stays at 2.5 s');
  assert.equal(audible(pcm, 3), 'X', 'tight gap X remains audible at 3 s');
});

test('deferred overflow uses available time after bound dialogue so trailing narration stays audible', async t => {
  const { server, canvas, project, media } = await fixture(t, true);

  // Three 1 s clips: X starts at 1.5 s even when it extends past the 2 s cut, keeping Y audible at 2.6 s / 2.49 s.
  for (const xDur of [1.1, 0.99] as const) {
    await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', xDur));
    const caseMedia = { ...media, X: { ...media.X, durationSec: xDur } };
    const yStart = Number((1.5 + xDur).toFixed(2));
    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'BXAY' };
      const { doc, body } = stitchCase({
        id: `deferred-overflow-3x1s-${xDur}-${mode}`,
        shots: 'A1 B2 C- X-',
        silent: 'C',
        clips: '123',
        voices: 'BXAY',
        ...modeField,
        sub: 'A/B/C',
        voice: 'A/B~X/X~Y',
      }, canvas, caseMedia);
      const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
      const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
      const label = `${mode} (3x1s X=${xDur}s)`;
      assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-', cues.get(2) ?? '-'].join('/'), 'A/B/C', label + ' captions');
      assert.equal(audible(pcm, 0), 'A', label + ' A at 0 s');
      assert.equal(audible(pcm, 1), 'B', label + ' B at 1 s');
      assert.equal(audible(pcm, 1.5), 'X', label + ' X starts at 1.5 s');
      assert.equal(audible(pcm, 2.2), 'X', label + ' X audible past 2 s');
      assert.equal(audible(pcm, yStart), 'Y', label + ` Y starts at ${yStart} s`);
      assert.equal(audible(pcm, xDur === 1.1 ? 2.7 : 2.6), 'Y', label + ' Y remains audible');
    }
  }

  // Five-second video (2 s, 2 s, 1 s): X starts at 2.5 s while Y still waits for the 4 s cut.
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 2], ['2', 2], ['3', 1]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 1.1));
  timedMedia.X = { ...media.X, durationSec: 1.1 };

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'BXAY' };
    const { doc, body } = stitchCase({
      id: `deferred-overflow-trailing-narration-${mode}`,
      shots: 'A1 B2 C- X-',
      silent: 'C',
      clips: '123',
      voices: 'BXAY',
      ...modeField,
      sub: 'A/B/C',
      voice: 'A/B~X/Y',
    }, canvas, timedMedia);
    const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
    const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
    const label = `${mode} (B,X,A,Y)`;
    assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-', cues.get(4) ?? '-'].join('/'), 'A/B/C', label + ' captions');
    assert.equal(audible(pcm, 0), 'A', label + ' A at 0 s');
    assert.equal(audible(pcm, 2), 'B', label + ' B at 2 s');
    assert.equal(audible(pcm, 2.5), 'X', label + ' X starts at 2.5 s');
    assert.equal(audible(pcm, 3.3), 'X', label + ' X audible through 3.3 s');
    assert.equal(audible(pcm, 4), 'Y', label + ' Y remains audible at 4 s');
  }
});

test('deferred overflow leaves the next clip slot open for trailing narration when bound dialogue fills shot 1', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 1], ['2', 3], ['3', 1]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 0.5));
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 3));
  timedMedia.X = { ...media.X, durationSec: 0.5 };
  timedMedia.Y = { ...media.Y, durationSec: 3 };

  for (const aDur of [1, 1.05] as const) {
    await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', aDur));
    const caseMedia = { ...timedMedia, A: { ...media.A, durationSec: aDur } };
    const xStart = aDur;
    const yStart = aDur === 1 ? 1.5 : 1.55;
    const yEnd = aDur === 1 ? 4.3 : 4.35;
    const afterY = aDur === 1 ? 4.6 : 4.65;

    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
      const { doc, body } = stitchCase({
        id: `deferred-overflow-xay-${aDur}-${mode}`,
        shots: 'A1 B- C- X-',
        silent: 'BC',
        clips: '123',
        voices: 'XAY',
        ...modeField,
        sub: 'A/B/C',
        voice: 'A/X~Y/Y',
      }, canvas, caseMedia);
      const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
      const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
      const label = `${mode} (A=${aDur}s)`;
      assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-', cues.get(4) ?? '-'].join('/'), 'A/B/C', label + ' captions');
      assert.equal(audible(pcm, 0), 'A', label + ' A starts at 0 s');
      assert.equal(audible(pcm, xStart), 'X', label + ` X starts at ${xStart} s`);
      assert.equal(audible(pcm, yStart), 'Y', label + ` Y starts at ${yStart} s`);
      assert.equal(audible(pcm, 3), 'Y', label + ' Y mid audible');
      assert.equal(audible(pcm, yEnd), 'Y', label + ` Y audible through ${yEnd} s`);
      assert.equal(audible(pcm, afterY), '', label + ' silence after 3 s Y');
    }
  }
});

test('deferred overflow starts right after bound dialogue even without trailing standalone narration', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 3], ['2', 1]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.5));
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 2.5));
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 0.5));
  timedMedia.A = { ...media.A, durationSec: 0.5 };
  timedMedia.X = { ...media.X, durationSec: 2.5 };
  timedMedia.Y = { ...media.Y, durationSec: 0.5 };

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = (audio: string) =>
      mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio };

    // Deferred X, A: A plays 0..0.5 s, X starts immediately at 0.5 s and plays in full through 3 s.
    const xa = stitchCase({
      id: `deferred-overflow-xa-${mode}`,
      shots: 'A1 B- X-',
      silent: 'B',
      clips: '12',
      voices: 'XA',
      ...modeField('XA'),
      sub: 'A/B',
      voice: 'A~X/-',
    }, canvas, timedMedia);
    const xaOut = await renderOutput(server, xa.doc, xa.body, project.rootDir);
    assert.equal(audible(xaOut.pcm, 0), 'A', `${mode} X,A: A at 0 s`);
    assert.equal(audible(xaOut.pcm, 0.5), 'X', `${mode} X,A: X starts at 0.5 s`);
    assert.equal(audible(xaOut.pcm, 1.5), 'X', `${mode} X,A: X mid`);
    assert.equal(audible(xaOut.pcm, 2.75), 'X', `${mode} X,A: X full through 2.75 s`);
    assert.equal(audible(xaOut.pcm, 3), '', `${mode} X,A: silent after X ends`);

    // Deferred X, A, Y (Y is trailing overflow): A at 0 s, X at 0.5..3 s, Y at 3..3.5 s.
    const xay = stitchCase({
      id: `deferred-overflow-xay-overflow-${mode}`,
      shots: 'A1 B- X- Y-',
      silent: 'B',
      clips: '12',
      voices: 'XAY',
      ...modeField('XAY'),
      sub: 'A/B',
      voice: 'A~X/Y',
    }, canvas, timedMedia);
    const xayOut = await renderOutput(server, xay.doc, xay.body, project.rootDir);
    assert.equal(audible(xayOut.pcm, 0), 'A', `${mode} X,A,Y: A at 0 s`);
    assert.equal(audible(xayOut.pcm, 0.5), 'X', `${mode} X,A,Y: X starts at 0.5 s`);
    assert.equal(audible(xayOut.pcm, 2.75), 'X', `${mode} X,A,Y: X full through 2.75 s`);
    assert.equal(audible(xayOut.pcm, 3), 'Y', `${mode} X,A,Y: Y at 3 s`);
    assert.equal(audible(xayOut.pcm, 3.25), 'Y', `${mode} X,A,Y: Y tail at 3.25 s`);
  }

  // Non-moved overflow already following bound dialogue (A, X) retains its existing 3 s clip slot.
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 0.5));
  const trailingOnlyMedia = { ...timedMedia, X: { ...media.X, durationSec: 0.5 } };
  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AX' };
    const ax = stitchCase({
      id: `non-moved-overflow-ax-${mode}`,
      shots: 'A1 B- X-',
      silent: 'B',
      clips: '12',
      voices: 'AX',
      ...modeField,
      sub: 'A/B',
      voice: 'A/X',
    }, canvas, trailingOnlyMedia);
    const axOut = await renderOutput(server, ax.doc, ax.body, project.rootDir);
    assert.equal(audible(axOut.pcm, 0), 'A', `${mode} A,X: A at 0 s`);
    assert.equal(audible(axOut.pcm, 0.5), '', `${mode} A,X: gap before 3 s cut remains silent`);
    assert.equal(audible(axOut.pcm, 3), 'X', `${mode} A,X: non-moved X keeps 3 s slot`);
    assert.equal(audible(axOut.pcm, 3.25), 'X', `${mode} A,X: non-moved X tail`);
  }
});

test('reordered overflow avoids truncation when waiting for the next cut while already-ordered overflow keeps its slot', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 3], ['2', 1]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.5));
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 0.5));
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 2.5));
  timedMedia.A = { ...media.A, durationSec: 0.5 };
  timedMedia.X = { ...media.X, durationSec: 0.5 };
  timedMedia.Y = { ...media.Y, durationSec: 2.5 };

  // Reordered Y, A, X and A, Y, X: A plays 0..0.5 s, X plays 0.5..1 s, Y plays in full 1..3.5 s.
  for (const voices of ['YAX', 'AYX'] as const) {
    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: voices };
      const { doc, body } = stitchCase({
        id: `reordered-overflow-no-truncate-${voices}-${mode}`,
        shots: 'A1 B- X- Y-',
        silent: 'B',
        clips: '12',
        voices,
        ...modeField,
        sub: 'A/B',
        voice: 'A~X/Y',
      }, canvas, timedMedia);
      const { pcm } = await renderOutput(server, doc, body, project.rootDir);
      const label = `${mode} ${voices}`;
      assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
      assert.equal(audible(pcm, 0.5), 'X', label + ': X at 0.5 s');
      assert.equal(audible(pcm, 1), 'Y', label + ': Y starts at 1 s');
      assert.equal(audible(pcm, 2.2), 'Y', label + ': Y mid audible');
      assert.equal(audible(pcm, 3.3), 'Y', label + ': Y tail audible at 3.3 s');
      assert.equal(audible(pcm, 3.7), '', label + ': silent after Y ends');
    }
  }

  // Already-ordered A, X, Y retains its 3 s cut timing both when Y=2.5 s and when Y=0.5 s.
  for (const yDur of [2.5, 0.5] as const) {
    await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
    const orderedMedia = { ...timedMedia, Y: { ...media.Y, durationSec: yDur } };
    for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
      const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AXY' };
      const { doc, body } = stitchCase({
        id: `already-ordered-overflow-axy-${yDur}-${mode}`,
        shots: 'A1 B- X- Y-',
        silent: 'B',
        clips: '12',
        voices: 'AXY',
        ...modeField,
        sub: 'A/B',
        voice: 'A/X~Y',
      }, canvas, orderedMedia);
      const { pcm } = await renderOutput(server, doc, body, project.rootDir);
      const label = `${mode} AXY (Y=${yDur}s)`;
      assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
      assert.equal(audible(pcm, 0.5), '', label + ': silent at 0.5 s');
      assert.equal(audible(pcm, 2.75), '', label + ': silent before 3 s cut');
      assert.equal(audible(pcm, 3), 'X', label + ': X keeps 3 s cut');
      assert.equal(audible(pcm, 3.5), 'Y', label + ': Y follows X at 3.5 s');
    }
  }

  // Three reversed overflows A, C, Y, X (script order X, Y, C): middle overflow Y is also flagged and not truncated.
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 1.5));
  await writeFile(path.join(project.rootDir, media.C.relativePath), tone('C', 1.2));
  const threeRevMedia = {
    ...timedMedia,
    Y: { ...media.Y, durationSec: 1.5 },
    C: { ...media.C, durationSec: 1.2 },
  };
  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'ACYX' };
    const { doc, body } = stitchCase({
      id: `three-reversed-overflows-${mode}`,
      shots: 'A1 D- X- Y- C-',
      silent: 'D',
      clips: '12',
      voices: 'ACYX',
      ...modeField,
      sub: 'A/D',
      voice: 'A~X/C',
    }, canvas, threeRevMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} ACYX`;
    assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
    assert.equal(audible(pcm, 0.5), 'X', label + ': X at 0.5 s');
    assert.equal(audible(pcm, 1), 'Y', label + ': middle overflow Y starts at 1 s');
    assert.equal(audible(pcm, 2.2), 'Y', label + ': middle overflow Y full through 2.2 s');
    assert.equal(audible(pcm, 2.5), 'C', label + ': C starts at 2.5 s');
    assert.equal(audible(pcm, 3.5), 'C', label + ': C full through 3.5 s');
  }
});

test('standalone narration between reordered overflow avoids truncating subsequent reordered dialogue', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', 0.5));
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 0.5));
  await writeFile(path.join(project.rootDir, media.B.relativePath), tone('B', 0.5));
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 1));
  const shortMedia = {
    ...media,
    A: { ...media.A, durationSec: 0.5 },
    X: { ...media.X, durationSec: 0.5 },
    B: { ...media.B, durationSec: 0.5 },
    Y: { ...media.Y, durationSec: 1 },
  };

  // Three 1 s clips: A, Y, B, X -> A (0..0.5), X (1..1.5), B (1.5..2), Y (2..3) without truncating Y.
  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AYBX' };
    const { doc, body } = stitchCase({
      id: `reordered-overflow-around-standalone-3x1s-${mode}`,
      shots: 'A1 C- D- X- Y-',
      silent: 'CD',
      clips: '123',
      voices: 'AYBX',
      ...modeField,
      sub: 'A/C/D',
      voice: 'A/X~B/Y~Y',
    }, canvas, shortMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} 3x1s AYBX`;
    assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
    assert.equal(audible(pcm, 1), 'X', label + ': X at 1 s');
    assert.equal(audible(pcm, 1.5), 'B', label + ': B at 1.5 s');
    assert.equal(audible(pcm, 2), 'Y', label + ': Y starts at 2 s');
    assert.equal(audible(pcm, 2.5), 'Y', label + ': Y mid at 2.5 s');
    assert.equal(audible(pcm, 2.8), 'Y', label + ': Y tail at 2.8 s');
  }

  // [1 s, 3 s, 1 s] clips with 2.5 s Y: A (0..0.5), X (1..1.5), B (1.5..2), Y (2..4.5).
  const clip2 = path.join(project.rootDir, media['2'].relativePath);
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=3:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2]);
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 2.5));
  const longMedia = {
    ...shortMedia,
    '2': { ...media['2'], durationSec: 3 },
    Y: { ...media.Y, durationSec: 2.5 },
  };

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AYBX' };
    const { doc, body } = stitchCase({
      id: `reordered-overflow-around-standalone-131-${mode}`,
      shots: 'A1 C- D- X- Y-',
      silent: 'CD',
      clips: '123',
      voices: 'AYBX',
      ...modeField,
      sub: 'A/C/D',
      voice: 'A/X~B/Y',
    }, canvas, longMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} [1,3,1] AYBX`;
    assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
    assert.equal(audible(pcm, 1), 'X', label + ': X at 1 s');
    assert.equal(audible(pcm, 1.5), 'B', label + ': B at 1.5 s');
    assert.equal(audible(pcm, 2), 'Y', label + ': Y starts at 2 s');
    assert.equal(audible(pcm, 3.2), 'Y', label + ': Y mid at 3.2 s');
    assert.equal(audible(pcm, 4.3), 'Y', label + ': Y tail at 4.3 s');
    assert.equal(audible(pcm, 4.7), '', label + ': silent after Y ends');
  }

  // Already-ordered A, X, B, Y on [1 s, 3 s, 1 s] keeps B at the 4 s cut.
  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AXBY' };
    const { doc, body } = stitchCase({
      id: `already-ordered-overflow-around-standalone-131-${mode}`,
      shots: 'A1 C- D- X- Y-',
      silent: 'CD',
      clips: '123',
      voices: 'AXBY',
      ...modeField,
      sub: 'A/C/D',
      voice: 'A/X/B~Y',
    }, canvas, longMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} [1,3,1] AXBY`;
    assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
    assert.equal(audible(pcm, 1), 'X', label + ': X at 1 s');
    assert.equal(audible(pcm, 1.5), '', label + ': silent at 1.5 s');
    assert.equal(audible(pcm, 3.5), '', label + ': silent before 4 s cut');
    assert.equal(audible(pcm, 4), 'B', label + ': B keeps 4 s cut');
    assert.equal(audible(pcm, 4.5), 'Y', label + ': Y follows B at 4.5 s');
  }
});

test('intervening narration accounts for final recording after reordered overflow', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const key of ['1', '2', '3'] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: 2 };
  }
  for (const [key, dur] of [['A', 0.5], ['X', 0.5], ['B', 0.5], ['C', 1]] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, dur));
    timedMedia[key] = { ...media[key], durationSec: dur };
  }

  for (const yDur of [1.5, 1] as const) {
    await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', yDur));
    const caseMedia = { ...timedMedia, Y: { ...media.Y, durationSec: yDur } };

    for (const cRole of ['standalone', 'scripted'] as const) {
      const shots = cRole === 'scripted' ? 'A1 D- E- X- Y- C-' : 'A1 D- E- X- Y-';
      for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
        const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'AYBXC' };
        const { doc, body } = stitchCase({
          id: `reordered-five-recordings-${cRole}-y${yDur}-${mode}`,
          shots,
          silent: 'DE',
          clips: '123',
          voices: 'AYBXC',
          ...modeField,
          sub: 'A/D/E',
          voice: 'A/X~B/Y~C',
        }, canvas, caseMedia);
        const { pcm } = await renderOutput(server, doc, body, project.rootDir);
        const label = `${mode} AYBXC (C=${cRole}, Y=${yDur}s)`;
        assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
        assert.equal(audible(pcm, 2), 'X', label + ': X at 2 s');
        assert.equal(audible(pcm, 2.5), 'B', label + ': B packs at 2.5 s');
        if (yDur === 1.5) {
          assert.equal(audible(pcm, 3), 'Y', label + ': Y starts at 3 s');
          assert.equal(audible(pcm, 4.3), 'Y', label + ': Y tail at 4.3 s');
          assert.equal(audible(pcm, 4.5), 'C', label + ': C starts at 4.5 s');
          assert.equal(audible(pcm, 5), 'C', label + ': C mid at 5 s');
          assert.equal(audible(pcm, 5.3), 'C', label + ': C tail at 5.3 s');
          assert.equal(audible(pcm, 5.7), '', label + ': silent after C ends');
        } else {
          assert.equal(audible(pcm, 4), 'Y', label + ': Y starts at 4 s');
          assert.equal(audible(pcm, 4.8), 'Y', label + ': Y tail at 4.8 s');
          assert.equal(audible(pcm, 5), 'C', label + ': C starts at 5 s');
          assert.equal(audible(pcm, 5.5), 'C', label + ': C mid at 5.5 s');
          assert.equal(audible(pcm, 5.8), 'C', label + ': C full through 5.8 s');
        }
      }
    }
  }

  // Already-ordered A, X, B, Y, C keeps B at the 4 s cut for both standalone and scripted C.
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 0.5));
  const orderedMedia = { ...timedMedia, Y: { ...media.Y, durationSec: 0.5 } };
  for (const [cRole, mode] of [['standalone', 'storyboard'], ['scripted', 'explicit']] as const) {
    const shots = cRole === 'scripted' ? 'A1 D- E- X- Y- C-' : 'A1 D- E- X- Y-';
    const modeField = mode === 'storyboard' ? { entry: 'B' } : { audio: 'AXBYC' };
    const { doc, body } = stitchCase({
      id: `already-ordered-five-recordings-${cRole}-${mode}`,
      shots,
      silent: 'DE',
      clips: '123',
      voices: 'AXBYC',
      ...modeField,
      sub: 'A/D/E',
      voice: 'A/X/B~C',
    }, canvas, orderedMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} AXBYC (C=${cRole})`;
    assert.equal(audible(pcm, 0), 'A', label + ': A at 0 s');
    assert.equal(audible(pcm, 2), 'X', label + ': X at 2 s');
    assert.equal(audible(pcm, 2.5), '', label + ': silent gap before 4 s cut');
    assert.equal(audible(pcm, 4), 'B', label + ': B keeps 4 s cut');
    assert.equal(audible(pcm, 4.5), 'Y', label + ': Y at 4.5 s');
    assert.equal(audible(pcm, 5), 'C', label + ': C starts at 5 s');
    assert.equal(audible(pcm, 5.8), 'C', label + ': C full through 5.8 s');
  }
});

test('standalone narration uses an earlier silent gap when deferred dialogue starts on the second clip', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const key of ['1', '2'] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2:r=24',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: 2 };
  }
  for (const key of ['A', 'X', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
    timedMedia[key] = { ...media[key], durationSec: 1 };
  }

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XAY' };
    const { doc, body } = stitchCase({
      id: `second-clip-dialogue-earlier-gap-${mode}`,
      shots: 'B- A2 X-',
      silent: 'B',
      clips: '12',
      voices: 'XAY',
      ...modeField,
      sub: 'B/A',
      voice: 'Y/A~X',
    }, canvas, timedMedia);
    const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
    const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
    const label = `${mode} XAY (A on clip 2)`;
    assert.equal([cues.get(0) ?? '-', cues.get(2) ?? '-'].join('/'), 'B/A', label + ' captions');
    assert.equal(audible(pcm, 0), 'Y', label + ': Y starts in opening gap at 0 s');
    assert.equal(audible(pcm, 0.5), 'Y', label + ': Y mid at 0.5 s');
    assert.equal(audible(pcm, 0.8), 'Y', label + ': Y full through 0.8 s');
    assert.equal(audible(pcm, 1.5), '', label + ': silent between Y and clip 2');
    assert.equal(audible(pcm, 2), 'A', label + ': A stays on second clip at 2 s');
    assert.equal(audible(pcm, 2.8), 'A', label + ': A full through 2.8 s');
    assert.equal(audible(pcm, 3), 'X', label + ': X follows A at 3 s');
    assert.equal(audible(pcm, 3.8), 'X', label + ': X full through 3.8 s');
  }
});

test('fallback sound-effect timing stays independent of reordered speech', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  await writeFile(path.join(project.rootDir, media.X.relativePath), tone('X', 0.5));
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 1.5));
  const baseMedia = {
    ...media,
    X: { ...media.X, durationSec: 0.5 },
    Y: { ...media.Y, durationSec: 1.5 },
  };

  for (const [aDur, mode] of [[1.5, 'storyboard'], [1.5, 'explicit'], [2, 'storyboard']] as const) {
    await writeFile(path.join(project.rootDir, media.A.relativePath), tone('A', aDur));
    const caseMedia = { ...baseMedia, A: { ...media.A, durationSec: aDur } };
    const modeField = mode === 'storyboard' ? { entry: 'B' } : { audio: 'BCXYA' };
    const { doc, body } = stitchCase({
      id: `fallback-sfx-reordered-speech-a${aDur}-${mode}`,
      shots: 'A1 D- X-',
      silent: 'D',
      clips: '12',
      voices: 'BCXYA',
      roles: { B: 'sfx', C: 'sfx', Y: 'sfx' },
      ...modeField,
      sub: 'A/D',
      voice: 'A+B~A+Y/A+C+Y~X+Y',
    }, canvas, caseMedia);
    const { pcm } = await renderOutput(server, doc, body, project.rootDir);
    const label = `${mode} BCXYA (A=${aDur}s)`;
    assert.equal(audible(pcm, 0), 'A+B', label + ': A and sfx B at 0 s');
    assert.equal(audible(pcm, 0.5), 'A+Y', label + ': fallback sfx Y starts at 0.5 s');
    assert.equal(audible(pcm, 1), 'A+C+Y', label + ': sfx C at 1 s alongside A and Y');
    assert.equal(audible(pcm, 1.5), aDur === 1.5 ? 'X+Y' : 'A+Y', label + ': Y audible at 1.5 s');
    assert.equal(audible(pcm, 1.8), aDur === 1.5 ? 'X+Y' : 'A+Y', label + ': Y plays in full through 1.8 s');
  }
});

test('earlier standalone narration compacts into opening gap so deferred trailing narration stays audible', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 1], ['2', 1], ['3', 2]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  for (const key of ['X', 'A', 'B', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
    timedMedia[key] = { ...media[key], durationSec: 1 };
  }

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XABY' };
    const { doc, body } = stitchCase({
      id: `compact-earlier-standalone-xaby-${mode}`,
      shots: 'C- D- B3 X-',
      silent: 'CD',
      clips: '123',
      voices: 'XABY',
      ...modeField,
      sub: 'C/D/B',
      voice: 'A/Y/B~X',
    }, canvas, timedMedia);
    const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
    const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
    const label = `${mode} XABY ([1,1,2]s)`;
    assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-', cues.get(2) ?? '-'].join('/'), 'C/D/B', label + ' captions');
    assert.equal(audible(pcm, 0), 'A', label + ': A compacts to 0 s');
    assert.equal(audible(pcm, 0.5), 'A', label + ': A mid at 0.5 s');
    assert.equal(audible(pcm, 0.8), 'A', label + ': A tail at 0.8 s');
    assert.equal(audible(pcm, 1), 'Y', label + ': Y plays after A at 1 s');
    assert.equal(audible(pcm, 1.5), 'Y', label + ': Y mid at 1.5 s');
    assert.equal(audible(pcm, 1.8), 'Y', label + ': Y tail at 1.8 s');
    assert.equal(audible(pcm, 2), 'B', label + ': B stays on shot 3 at 2 s');
    assert.equal(audible(pcm, 2.8), 'B', label + ': B tail at 2.8 s');
    assert.equal(audible(pcm, 3), 'X', label + ': X follows B at 3 s');
    assert.equal(audible(pcm, 3.8), 'X', label + ': X tail at 3.8 s');
  }
});

test('fallback sound effect matches main timing when bound voices arrive in reverse shot order', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  await writeFile(path.join(project.rootDir, media.Y.relativePath), tone('Y', 1));
  const caseMedia = { ...media, Y: { ...media.Y, durationSec: 1 } };

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'BCXYA' };
    const { doc, body } = stitchCase({
      id: `reversed-bound-fallback-sfx-${mode}`,
      shots: 'A1 B2',
      clips: '12',
      voices: 'BCXYA',
      roles: { C: 'sfx', X: 'sfx', Y: 'sfx' },
      ...modeField,
      sub: 'A/B',
      voice: 'A+C~Y/B+X+Y~Y',
    }, canvas, caseMedia);
    const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
    const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
    const label = `${mode} BCXYA (reversed bound voices)`;
    assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-'].join('/'), 'A/B', label + ' captions');
    assert.equal(audible(pcm, 0), 'A+C', label + ': A and sfx C at 0 s');
    assert.equal(audible(pcm, 0.5), 'Y', label + ': 3rd sfx Y starts at 0.5 s');
    assert.equal(audible(pcm, 1), 'B+X+Y', label + ': B, sfx X, and sfx Y at 1 s');
    assert.equal(audible(pcm, 1.3), 'Y', label + ': sfx Y plays in full through 1.48 s');
    assert.equal(audible(pcm, 1.6), '', label + ': silent after sfx Y ends at 1.5 s');
  }
});

test('earlier standalone narration fills gap ahead of intervening bound dialogue so trailing narration fits', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const timedMedia = { ...media };
  for (const [key, dur] of [['1', 1], ['2', 1], ['3', 1], ['4', 2]] as const) {
    const file = path.join(project.rootDir, media[key].relativePath);
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${dur}:r=24`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
    timedMedia[key] = { ...media[key], durationSec: dur };
  }
  for (const key of ['X', 'C', 'A', 'B', 'Y'] as const) {
    await writeFile(path.join(project.rootDir, media[key].relativePath), tone(key, 1));
    timedMedia[key] = { ...media[key], durationSec: 1 };
  }

  for (const mode of ['storyboard', 'explicit', 'canvas'] as const) {
    const modeField = mode === 'storyboard' ? { entry: 'B' } : mode === 'canvas' ? { entry: 'C' } : { audio: 'XCABY' };
    const { doc, body } = stitchCase({
      id: `earlier-standalone-before-intervening-bound-xcaby-${mode}`,
      shots: 'D- C2 E- B4 X-',
      silent: 'DE',
      clips: '1234',
      voices: 'XCABY',
      ...modeField,
      sub: 'D/C/E/B',
      voice: 'A/C/Y/B~X',
    }, canvas, timedMedia);
    const { srt, pcm } = await renderOutput(server, doc, body, project.rootDir);
    const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
    const label = `${mode} XCABY ([1,1,1,2]s)`;
    assert.equal([cues.get(0) ?? '-', cues.get(1) ?? '-', cues.get(2) ?? '-', cues.get(3) ?? '-'].join('/'), 'D/C/E/B', label + ' captions');
    assert.equal(audible(pcm, 0), 'A', label + ': A fills opening gap at 0 s');
    assert.equal(audible(pcm, 0.8), 'A', label + ': A tail at 0.8 s');
    assert.equal(audible(pcm, 1), 'C', label + ': C stays on shot 2 at 1 s');
    assert.equal(audible(pcm, 1.8), 'C', label + ': C tail at 1.8 s');
    assert.equal(audible(pcm, 2), 'Y', label + ': Y fills gap at 2 s');
    assert.equal(audible(pcm, 2.8), 'Y', label + ': Y tail at 2.8 s');
    assert.equal(audible(pcm, 3), 'B', label + ': B stays on shot 4 at 3 s');
    assert.equal(audible(pcm, 3.8), 'B', label + ': B tail at 3.8 s');
    assert.equal(audible(pcm, 4), 'X', label + ': X follows B at 4 s');
    assert.equal(audible(pcm, 4.8), 'X', label + ': X tail at 4.8 s');
  }
});
