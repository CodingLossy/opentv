import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { probeMedia, resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { OpenTvTracker } from '../server/tracking.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';
import { captureRunInputs, fingerprint, reviewRun, takeFingerprints } from '../server/workflows/run-review.ts';
import { priorState } from '../server/remake/production-review.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import type { CanvasEdge, CanvasNode, ScriptShot } from '../shared/types.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();
const media = { skip: !ffmpeg || !ffprobe };
const dir = await mkdtemp(path.join(tmpdir(), 'opentv-production-review-'));
const clips: Buffer[] = [];
let still: Buffer;
const ending = '穿红外套的人在左侧转身，右手握着蓝色围巾。';
const issue = { atSec: 1.45, kind: 'motion', reason: '围巾突然换手，交接动作断开。', suggestion: '从右手持围巾开始。' };
const ids = ['adapt-shot-1-vid', 'adapt-shot-2-vid'];
const editorId = 'adapt-editor';

before(async () => {
  if (!ffmpeg || !ffprobe) return;
  for (const [i, color] of ['red', 'blue'].entries()) {
    const file = path.join(dir, color + '.mp4');
    await exec(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=128x96:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=' + (400 + i * 200), '-t', i ? '1' : '1.25',
      '-c:v', 'libx264', '-c:a', 'aac', file]);
    clips.push(await readFile(file));
  }
  still = (await exec(ffmpeg, ['-v', 'error', '-i', path.join(dir, 'blue.mp4'), '-frames:v', '1',
    '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'], { encoding: 'buffer' })).stdout;
});
after(() => rm(dir, { force: true, recursive: true }));

async function fixture(opts: {
  handoff?: ScriptShot['handoff']; changedScene?: boolean; enabled?: boolean; frames?: boolean;
  failedReview?: boolean; partial?: boolean; videoModel?: string;
  retake?: 'accepted' | 'kept' | 'failed' | 'story' | 'empty';
  tracker?: OpenTvTracker;
  orderDuringReview?: boolean | 'retired';
  videoCosts?: { initial: number; retake?: number };
} = {}) {
  const store = new ProjectStore(dir, {}, opts.orderDuringReview === undefined ? undefined : { OPENTV_MEDIA_BATCHES: '1' });
  const { project, canvas } = await store.createProject({
    name: 'integration', tags: ['adaptation'],
    adaptationMeta: { sourceAnalysisId: 'source', sourceTitle: 'title', runId: 'test' },
  });
  const videoModel = opts.videoModel ?? 'opendesign:magi-2', imageModel = 'opendesign:nano-banana-2';
  const shots: ScriptShot[] = ids.map((id, i) => ({
    id: 's' + i, index: i + 1, title: '动作' + i, scene: '室内', sceneId: i && opts.changedScene ? 'hall' : 'room',
    characters: ['阿青'], handoff: i ? opts.handoff ?? 'continue' : 'reset',
    durationSec: 5, visualPrompt: '构图' + i, motionPrompt: '动作' + i,
    videoNodeId: id, imageNodeId: 'adapt-shot-' + (i + 1) + '-img',
  }));
  const nodes: CanvasNode[] = [
    { id: 'adapt-script', type: 'script', position: { x: 0, y: 0 }, data: {
      nodeType: 'script', label: 'script', status: 'completed', scriptShots: shots, outputText: '两段表演',
    } },
    { id: editorId, type: 'editor', position: { x: 600, y: 0 }, data: {
      nodeType: 'editor', label: 'editor', status: 'idle', keepClipAudio: true, burnSubtitles: false,
      width: 128, height: 96, fps: 24, adaptProduction: {
        imageModel, videoModel, audioModel: '', audioSyncMode: 'native', burnSubtitles: false,
        directVideo: !opts.frames, autoFilmReview: opts.enabled ?? true, autoRetake: Boolean(opts.retake),
      },
    } },
  ];
  const edges: CanvasEdge[] = [];
  for (const [i, shot] of shots.entries()) {
    if (opts.frames) {
      nodes.push({ id: shot.imageNodeId!, type: 'image', position: { x: 100, y: 200 * i },
        data: { label: 'frame', nodeType: 'image', status: 'idle', model: imageModel, prompt: shot.visualPrompt } });
      edges.push({ id: 'frame' + i, source: shot.imageNodeId!, target: ids[i], targetHandle: 'first_frame' });
    }
    nodes.push({ id: ids[i], type: 'video', position: { x: 300, y: 200 * i }, data: {
      label: ids[i], nodeType: 'video', status: 'idle', prompt: shot.motionPrompt, model: videoModel,
      mode: opts.frames ? 'image-to-video' : 'text-to-video', generateAudio: true, durationSec: shot.durationSec,
    } });
    if (!opts.partial || !i) edges.push({ id: 'editor' + i, source: ids[i], target: editorId });
  }
  const graph = await store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const calls: string[] = [];
  const videos: Parameters<ProviderGatewayLike['generateVideo']>[0][] = [];
  const reviews: { brief: string; video: string; duration: number }[] = [];
  const executor = new WorkflowExecutor(store, {
    async generateVideo(input) {
      const i = input.prompt.includes('动作1') ? 1 : 0;
      if (input.idempotencyKey?.includes(':retake:')) {
        calls.push('retake' + i);
        if (opts.retake === 'empty') return { model: videoModel, costUsd: 0.15, outputs: [] };
        if (opts.retake === 'failed') throw new Error('mock failure');
        assert.ok(input.prompt.includes(issue.suggestion));
        assert.equal(!!input.firstFramePath, !!opts.frames);
        await input.beforeDispatch?.();
      } else calls.push('video' + i);
      videos[i] = input;
      const costUsd = input.idempotencyKey?.includes(':retake:') ? opts.videoCosts?.retake : opts.videoCosts?.initial;
      return { model: videoModel, costUsd, outputs: [{ buffer: clips[i], mimeType: 'video/mp4' }] };
    },
    async generateImage(input) {
      calls.push('image' + (input.prompt.includes('构图1') ? 1 : 0));
      return { model: imageModel, outputs: [{ buffer: still, mimeType: 'image/png' }] };
    },
    async reviewVideo(input) {
      const { brief, durationSec } = JSON.parse(input.prompt);
      const final = Array.isArray(JSON.parse(brief));
      calls.push(final ? 'film' : 'continuity');
      reviews.push({ brief, duration: durationSec, video: input.video });
      if (final && opts.orderDuringReview && !calls.includes('retake1')) {
        const order = {
          id: 'other-job', taskId: '', accountHash: 'member', canvasId: canvas.id, nodeId: ids[1],
          status: 'pending' as const,
          batch: { id: 'other', key: 'other-b0-r0', total: 1, index: 0, attempt: 0,
            inputFingerprint: 'prior', requestFingerprint: 'request', firstSubmittedAt: Date.now() },
          take: { id: 'other', createdAt: project.createdAt, modelId: videoModel, prompt: 'shot' },
        };
        await store.addProjectCost(project.id, 0, order);
        const failure = { ...order, taskId: 'task', status: 'failed' as const, actualCostUsd: 0.26 };
        await store.addProjectCost(project.id, 0, failure);
        if (opts.orderDuringReview === 'retired') await store.supersedeVideoBatch(project.id, failure, 'replacement');
      }
      if (final && opts.retake === 'accepted' && calls.includes('retake1')) return '{"status":"passed","issues":[]}';
      if (final && opts.retake === 'story') return JSON.stringify({ issues: [{ ...issue, kind: 'story' }] });
      if (opts.failedReview) throw new Error('review offline');
      return JSON.stringify(final ? { status: 'issues', issues: [issue] } : { status: 'passed', ending, issues: [] });
    },
    async generateAudio() { throw new Error('unexpected TTS'); },
    async generateText() { throw new Error('unexpected script generation'); },
  }, {}, opts.tracker);
  const run = async (nodeIds: string[], guarded = false) => {
    const result = await executor.runWorkflow(project.id, graph.id, { nodeIds, guarded, expectedRevision: graph.revision });
    assert.equal(result.job.status, 'completed', result.job.message);
    return result.canvas;
  };
  const selectVideo = (index: number) => executor.selectNodeTake(project.id, canvas.id, ids[1], index);
  return { store, project, executor, run, selectVideo, calls, videos, reviews, graph, resolve: (file: string) => store.resolveAssetAbsolutePath(project.id, file) };
}

test('same-camera text takes use the prior observed ending and localize review issues against actual clip durations', media, async () => {
  const f = await fixture();
  const canvas = await f.run([...ids, editorId]);
  assert.deepEqual(f.calls, ['video0', 'continuity', 'video1', 'film']);
  assert.ok(f.videos[1].prompt.includes(ending));
  assert.match(f.videos[1].prompt, /同机位/);
  assert.equal(f.videos[1].videoPath, undefined);
  assert.equal(f.videos[1].firstFramePath, undefined);
  assert.deepEqual(canvas.edges, f.graph.edges);
  assert.ok(f.reviews.every(r => /^data:video\/mp4;base64,/.test(r.video)));
  assert.notEqual(f.reviews[0].video, f.reviews[1].video);
  assert.ok(f.reviews[0].duration < 1.4 && f.reviews[1].duration > 2);
  const timeline = JSON.parse(f.reviews[1].brief);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[1].start, f.reviews[0].duration);
  const [left, right] = ids.map(id => canvas.nodes.find(n => n.id === id)!.data);
  assert.equal(left.adaptContinuity?.assetId, left.outputAssets![0].id);
  assert.equal(left.adaptContinuity?.ending, ending);
  assert.equal(right.prompt, '动作1');
  const editor = canvas.nodes.find(n => n.id === editorId)!.data;
  const final = editor.outputAssets![0];
  assert.deepEqual(editor.adaptFilmReview, { assetId: final.id, status: 'issues', issues: [{ ...issue, shotNumber: 2 }] });
  assert.equal((await probeMedia(await f.resolve(final.relativePath))).hasAudio, true);
  left.stale = true;
  assert.equal(priorState(canvas, ids[1]), undefined);
  left.stale = false;
  left.outputAssets![0].id += '-new';
  assert.equal(priorState(canvas, ids[1]), undefined);
});

test('first-frame route reuses actual ending pixels only for a continuous take, while reverse angles get new framing', media, async () => {
  for (const handoff of ['continue', 'reverse'] as const) {
    const f = await fixture({ frames: true, handoff });
    await f.run(f.graph.nodes.filter(n => ['image', 'video'].includes(n.type)).map(n => n.id));
    assert.equal(f.calls.includes('image1'), handoff === 'reverse');
    const second = f.videos[1];
    assert.ok(second.prompt.includes(ending));
    assert.match(second.prompt, handoff === 'continue' ? /同机位/ : /反打/);
    assert.ok(second.firstFramePath);
    const { stdout: pixel } = await exec(ffmpeg!, ['-v', 'error', '-i', second.firstFramePath,
      '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { encoding: 'buffer' });
    // The preceding take ends red, whereas the image provider always paints blue.
    assert.ok(handoff === 'continue' ? pixel[0] > 220 && pixel[2] < 20 : pixel[2] > 220 && pixel[0] < 20);
  }
});

test('scene changes, resets and a selection of only the second take never bring in the first ending', media, async () => {
  for (const opts of [{ changedScene: true }, { handoff: 'reset' as const }]) {
    const f = await fixture(opts);
    await f.run(ids);
    assert.deepEqual(f.calls.sort(), ['video0', 'video1']);
    assert.equal(f.videos[1].prompt, '动作1');
  }
  const selection = await fixture();
  await selection.run([ids[1]]);
  assert.deepEqual(selection.calls, ['video1']);
});

test('disabled and guarded workflows never request video observation, partial exports never send a cut', media, async () => {
  for (const guarded of [false, true]) {
    const f = await fixture({ enabled: guarded });
    const result = await f.run([...ids, editorId], guarded);
    assert.equal(f.reviews.length, 0);
    assert.equal(result.nodes.find(n => n.id === editorId)!.data.adaptFilmReview, undefined);
  }
  const f = await fixture({ partial: true });
  const canvas = await f.run([ids[0], editorId]);
  assert.ok(!f.calls.includes('film'));
  const editor = canvas.nodes.find(n => n.id === editorId)!.data;
  assert.ok(editor.outputAssets?.[0]);
  assert.equal(editor.adaptFilmReview?.status, 'unavailable');
});

test('review outage keeps the render, records unavailability and passes no imaginary state to the next take', media, async () => {
  const f = await fixture({ failedReview: true });
  const canvas = await f.run([...ids, editorId]);
  assert.deepEqual(f.calls, ['video0', 'continuity', 'video1', 'film']);
  assert.equal(f.videos[1].prompt, '动作1');
  assert.equal(canvas.nodes.find(n => n.id === ids[0])!.data.adaptContinuity?.status, 'unavailable');
  const editor = canvas.nodes.find(n => n.id === editorId)!.data;
  assert.equal(editor.adaptFilmReview?.status, 'unavailable');
  assert.ok(editor.outputAssets?.[0]);
});


test('a single opt-in correction replaces both active takes only after full review and preserves history', media, async () => {
  for (const retake of ['accepted', 'kept', 'failed', 'story'] as const) {
    const f = await fixture({ retake, frames: retake === 'accepted' });
    const idsToRun = f.graph.nodes.filter(n => n.type !== 'script').map(n => n.id);
    const canvas = await f.run(idsToRun);
    const editor = canvas.nodes.find(n => n.id === editorId)!.data;
    const vid = canvas.nodes.find(n => n.id === ids[1])!.data;
    const review = editor.adaptFilmReview!;
    const accepted = retake === 'accepted';
    assert.deepEqual(f.calls.filter(c => c.startsWith('retake')), retake === 'story' ? [] : ['retake1']);
    assert.equal(review.status, accepted ? 'passed' : 'issues');
    assert.equal(review.retake?.outcome, retake === 'story' ? undefined : retake);
    assert.equal(f.calls.filter(c => c === 'film').length, accepted || retake === 'kept' ? 2 : 1);
    assert.equal(review.assetId, editor.outputAssets![0].id);
    for (const data of [vid, editor]) {
      assert.equal(data.takeHistory!.length, accepted ? 2 : 1);
      assert.equal(data.activeTakeIndex, accepted ? 1 : 0);
      assert.equal(data.takeHistory!.at(-1)!.outputAssets![0].id, data.outputAssets![0].id);
      assert.ok((await probeMedia(await f.resolve(data.takeHistory![0].outputAssets![0].relativePath))).hasVideo);
    }
  }
});

test('an empty retake candidate keeps the charged cost and reports failure', media, async t => {
  const tracker = new OpenTvTracker({ spmA: null });
  const capture = t.mock.method(tracker, 'capture');
  const f = await fixture({ retake: 'empty', tracker });
  const canvas = await f.run([...ids, editorId]);
  assert.equal(canvas.nodes.find(n => n.id === editorId)!.data.adaptFilmReview?.retake?.outcome, 'failed');
  const videos = capture.mock.calls.filter(c => c.arguments[0] === 'generation_finished' && c.arguments[1]?.node_type === 'video');
  assert.equal(videos.length, 3);
  assert.equal(videos[2].arguments[1]?.estimated_cost_usd, 0.15);
  assert.equal(videos[2].arguments[1]?.outcome, 'failure');
});

test('an unpriced account retake never adds its own curated fallback', media, async () => {
  const f = await fixture({ retake: 'accepted', videoModel: 'opendesign:doubao-seedance-2-5-260628' });
  const canvas = await f.run([...ids, editorId]);
  const video = canvas.nodes.find(n => n.id === ids[1])!.data;
  assert.equal(video.activeTakeIndex, 1);
  assert.equal(video.takeHistory?.[1].costUsd, undefined);
  assert.equal(video.lastCostUsd, undefined);
});

test('accepted account retakes preserve the dispatch provider and restore unknown or zero cost on selection', media, async () => {
  for (const retake of [undefined, 0]) {
    const f = await fixture({ retake: 'accepted', videoCosts: { initial: 0.32, retake } });
    const canvas = await f.run([...ids, editorId]);
    const video = canvas.nodes.find(n => n.id === ids[1])!.data;
    const editor = canvas.nodes.find(n => n.id === editorId)!.data;
    assert.equal(video.providerId, undefined);
    assert.equal(video.activeTakeIndex, 1);
    assert.equal(video.takeHistory![1].providerId, 'opendesign-account');
    assert.equal(editor.takeHistory![1].providerId, undefined);
    assert.equal((await f.selectVideo(0)).node.data.lastCostUsd, 0.32);
    assert.equal((await f.selectVideo(1)).node.data.lastCostUsd, retake);
  }
});

test('automatic retake checks the latest video order after the film review', media, async () => {
  const blocked = await fixture({ retake: 'accepted', orderDuringReview: true });
  const reason = await blocked.run([...ids, editorId]).then(() => '', (e: Error) => e.message);
  assert.match(reason, /on the node/, blocked.calls.join(','));
  assert.deepEqual(blocked.calls.filter(call => call.startsWith('retake')), []);
  for (const orderDuringReview of [false, 'retired'] as const) {
    const clear = await fixture({ retake: 'accepted', orderDuringReview });
    await clear.run([...ids, editorId]);
    assert.deepEqual(clear.calls.filter(call => call.startsWith('retake')), ['retake1']);
    assert.ok(clear.videos[1].idempotencyKey?.endsWith(':retake:' + ids[1]));
  }
});

test('main frame takes require the full storyboard and observed continuity prompt', media, async () => {
  const { store, project, graph, executor, run } = await fixture({ frames: true });
  const canvasIds = [project.id, graph.id] as const;
  const frame = 'adapt-shot-2-img';
  await run(['adapt-shot-1-img', ids[0]]);
  await store.connectNodes(...canvasIds, { source: 'adapt-script', target: frame, sourceHandle: 'out_text', targetHandle: 'prompt' });
  const { node, canvas } = await executor.runNode(...canvasIds, frame);
  const snapshot = await captureRunInputs(store, project, canvas, node, undefined);
  const legacy = fingerprint({ ...snapshot, instructions: undefined });
  const [take] = node.data.takeHistory!;
  const prompt = take.prompt;
  assert.ok(prompt.endsWith('\n' + priorState(canvas, frame)!.prompt));
  Object.assign(take, await takeFingerprints(store, project.id, legacy, node.data.outputAssets!, undefined));
  const review = async (submitted: string) => {
    await store.updateNode(...canvasIds, frame, { data: { takeHistory: [{ ...take, prompt: submitted }] } });
    return (await reviewRun(store, ...canvasIds, { nodeIds: [frame] }, (await store.getCanvas(...canvasIds)).revision!,
      [], () => true, new ProviderService())).rows[0].state;
  };
  assert.equal(await review(prompt), 'reuse');
  assert.equal(await review(prompt.slice(0, -1)), 'run');
  const memo = canvas.nodes.find(n => n.id === ids[0])!.data.adaptContinuity!;
  await store.updateNode(...canvasIds, ids[0], { data: { adaptContinuity: { ...memo, ending: 'Changed ending' } } });
  assert.equal(await review(prompt), 'run');
});
