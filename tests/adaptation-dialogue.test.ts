import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LIVE_ACTION_STYLE, configureProduction, readProduction, preferDirectScene } from '../shared/adapt-production.ts';
import { preferredSceneModel, planShotTiming, supportsSceneTakes } from '../shared/adapt-timing.ts';
import { editedLines, lineProblem, dialogueText } from '../shared/scene-dialogue.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { AdaptService } from '../server/remake/adapt.ts';
import { parseScenes } from '../server/remake/scene-plan.ts';
import { ProjectStore } from '../server/projects/store.ts';
import type { ProviderService } from '../server/providers/store.ts';
import type { RemakeService } from '../server/remake/service.ts';
import { buildSrtFromShots } from '../server/media/ffmpeg.ts';

const video = { id: 'opendesign:demo', modality: 'video', supportedModes: ['text-to-video'],
  supportsAudioOutput: true, capabilities: { durations: [5, 10, 20] } } as ModelDescriptor;
const lines = [
  { startSec: 1, endSec: 3, text: '还开船吗？', speakerName: '旅客' },
  { startSec: 5.5, endSec: 8, text: '只等你一个了。', speakerName: '船长' },
];
const shot = { title: '最后一班', sceneId: 'pier', characterIds: ['a','b'], durationSec: 20, camera: '跟随',
  visualPrompt: '船尾', motionPrompt: '他跳上甲板，回身把缆绳收起来。', lines };
const plan = {
  adaptedTitle: '渡口', logline: '旅客赶到渡口，发现船还在等他。',
  characters: [{ id: 'a', name: '旅客', visualPrompt: '绿外套' }, { id: 'b', name: '船长', visualPrompt: '蓝色帽子' }],
  scenes: [{ id: 'pier', name: '码头', visualPrompt: '江边水汽' }], shots: [shot],
};

test('scene timing prefers eligible Seedance 2.6 models after Wan and before 2.5', () => {
  const wan = { ...video, id: 'opendesign:wan-2.7' };
  const standard = { ...video, id: 'opendesign:doubao-seedance-2-6-261215' };
  const flash = { ...video, id: 'opendesign:doubao-seedance-2-6-flash-261215' };
  const older = { ...video, id: 'opendesign:doubao-seedance-2-5-260628' };
  assert.equal(preferredSceneModel([older, flash, standard, wan]), wan);
  assert.equal(preferredSceneModel([older, flash, standard]), standard);
  assert.equal(preferredSceneModel([older, flash, { ...standard, available: false }]), flash);
});

test('scene capability requires a real duration list, text input and native sound', () => {
  const noSound = { ...video, supportsAudioOutput: false };
  assert.equal(preferredSceneModel([noSound, video]), video);
  assert.equal(supportsSceneTakes({ ...video, available: false }), false);
  assert.equal(supportsSceneTakes({ ...video, supportedModes: [] }), false);
  assert.equal(supportsSceneTakes({ ...video, capabilities: undefined }), false);
  const timing = planShotTiming({ ...shot, dialogue: dialogueText(lines) }, video);
  assert.equal(timing.durationSec, 20);
  assert.equal(timing.speechSec, 3);
});

test('scene planning rejects overlapping or over-limit segments and retains ordered turns', () => {
  assert.ok(parseScenes(plan, [5,20]).value);
  assert.ok(parseScenes(plan, [5]).error);
  assert.ok(parseScenes({ ...plan, shots: Array(4).fill(shot) }, [20]).error);
  assert.ok(lineProblem([lines[1], lines[0]], 20));
  assert.ok(lineProblem(lines, 6));
  assert.deepEqual(editedLines('',lines,20), []);
  assert.deepEqual(editedLines('旅客：没开船？\n船长：别急。',lines,20)[1], { ...lines[1], text: '别急。' });
  assert.throws(() => editedLines('人：' + '字'.repeat(100),lines,5), /精简台词/);
});

test('each line gets only its own subtitle window after previous clips, and no speaker names', () => {
  const srt = buildSrtFromShots([{ dialogue: '' }, { dialogue: dialogueText(lines), lines }], [3,20]);
  assert.match(srt, /00:00:04,000 --> 00:00:06,000/);
  assert.match(srt, /00:00:08,500 --> 00:00:11,000/);
  assert.ok(!srt.includes('船长') && srt.includes(lines[1].text));
});

test('one continuous scene compiles to one native job with multiple speakers, no duplicate TTS and no forced portraits', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-scenes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const short = { ...video, id: 'short', capabilities: { durations: [2,5] } } as ModelDescriptor;
  const providers = { listModels: async () => [short, video] } as unknown as ProviderService;
  const remake = { capabilities: async () => ({}) } as unknown as RemakeService;
  const service = new AdaptService(store, providers, remake, {
    async generate() { return { modelUsed: 'test', data: plan }; },
  });
  const { analysis } = await service.analyzeReference({ storyText: '一名旅客在港口奔跑，赶到时发现船长一直在等他。' });
  const draft = await service.draftScript({ analysisId: analysis.id, targetStyle: LIVE_ACTION_STYLE });
  assert.equal(draft.recommendedVideoModel, video.id);
  assert.deepEqual(draft.shots[0].lines, lines);
  await assert.rejects(service.buildWorkflow({ analysisId: analysis.id, draft, videoModel: short.id }), /原时长/);
  draft.shots[0].dialogue = '旅客：没开船？\n船长：别急。';
  const wf = await service.buildWorkflow({ analysisId: analysis.id, draft, videoModel: video.id });
  const canvas = await store.getCanvas(wf.projectId, wf.canvasId);
  const vid = canvas.nodes.find(n => n.type === 'video')!;
  assert.equal(wf.directVideo, true);
  assert.equal(vid.data.mode, 'text-to-video');
  assert.equal(vid.data.durationSec, 20);
  assert.ok(vid.data.generateAudio && !canvas.edges.some(e => e.target === vid.id));
  assert.equal(canvas.nodes.filter(n => n.type === 'audio').length, 0);
  assert.match(vid.data.prompt!, /江边水汽.*1–3秒 旅客.*没开船.*5.5–8秒 船长.*别急/s);
  assert.doesNotMatch(vid.data.prompt!, /只等你一个了|不加任何屏幕文字/);
  assert.match(vid.data.prompt!, /道具文字和数字/);
  assert.throws(() => configureProduction(canvas, wf, { ...readProduction(canvas.nodes), videoModel: short.id }, short), /连续表演/);
});

test('a same-location edit can change framing inside one generated take without losing speaker times', () => {
  const half = { ...shot, durationSec: 10 };
  const read = (next: typeof half & { timeJump?: boolean }, times = [10, 20]) =>
    parseScenes({ ...plan, shots: [half, next] }, times).value!.shots;
  const shots = read({ ...half, camera: '从栏杆反打' });
  assert.equal(shots.length, 1);
  assert.equal(shots[0].durationSec, 20);
  assert.equal(shots[0].lines[2].startSec, 11);
  assert.match(shots[0].motionPrompt, /从栏杆反打/);
  assert.equal(read({ ...half, timeJump: true }).length, 2);
  assert.equal(read(half,[10]).length, 2);
});


test('recurring performers keep a portrait across renders, even after locations change', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-anchored-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const long = { ...video, id: 'opendesign:doubao-seedance-2-5-260628',
    supportedModes: ['text-to-video','image-to-video'], capabilities: { durations: [5,10,20,30] } } as ModelDescriptor;
  const wan = { ...long, id: 'opendesign:wan-2.7', capabilities: { durations: [5,10,15] } } as ModelDescriptor;
  assert.equal(preferredSceneModel([long,wan])?.id, wan.id);
  assert.equal(preferredSceneModel([long,{ ...wan, available: false }])?.id,long.id);
  assert.equal(preferDirectScene([shot],wan), true);
  assert.equal(preferDirectScene([shot,shot],wan), false);
  assert.equal(preferDirectScene([shot,shot],video), true);
  const providers = { listModels: async () => [long,wan] } as unknown as ProviderService;
  const remake = { capabilities: async () => ({ imageModel: 'opendesign:nano-banana-2' }) } as unknown as RemakeService;
  const service = new AdaptService(store, providers, remake, {
    async generate() { return { modelUsed: 'test', data: { ...plan, shots: [
      { ...shot, takeId: 'one', durationSec: 10, handoff: 'reset' },
      { ...shot, takeId: 'two', durationSec: 10, handoff: 'reverse' },
    ] } }; },
  });
  const { analysis } = await service.analyzeReference({ storyText: '船长对旅客点点头，旅客回过头招手让家人跟上。' });
  const args = { analysisId: analysis.id, targetStyle: LIVE_ACTION_STYLE };
  await assert.rejects(service.draftScript({ ...args, videoModelMode: 'fixed' }), /先指定视频模型/);
  const planned = await service.buildWorkflow({ ...args, videoModelMode: 'auto', videoModel: long.id });
  assert.equal(planned.videoModel, wan.id);
  assert.ok(!planned.directVideo);
  const draft = await service.draftScript({ ...args, videoModelMode: 'auto' });
  assert.equal(draft.videoModelMode, 'auto');
  await assert.rejects(service.buildWorkflow({ analysisId: analysis.id, draft,
    videoModelMode: 'fixed', videoModel: 'missing' }), /视频模型当前不可用/);
  await assert.rejects(service.buildWorkflow({ ...args, draft, videoModelMode: 'auto', videoModel: long.id }),
    { code: 'PORTRAIT_INPUT_REVIEW' });
  const pinned = await service.buildWorkflow({ ...args, draft, videoModelMode: 'fixed', videoModel: long.id });
  assert.equal(pinned.videoModel, long.id);
  assert.ok(!pinned.directVideo);
  const directPlan = await service.buildWorkflow({ ...args, draft, videoModelMode: 'auto', directVideo: true, videoModel: long.id });
  assert.equal(directPlan.videoModel, long.id);
  const wf = await service.buildWorkflow({ analysisId: analysis.id, draft });
  assert.equal(wf.videoModelMode, 'auto');
  const canvas = await store.getCanvas(wf.projectId, wf.canvasId);
  assert.equal(wf.videoModel, wan.id);
  assert.ok(!wf.directVideo);
  assert.equal(wf.autoFilmReview, true);
  assert.equal(wf.autoRetake, false);
  assert.equal(canvas.nodes.find(n => n.id === 'adapt-script')?.data.scriptShots?.[1]?.handoff,'reverse');
  for (const n of [1,2]) {
    const opening = canvas.nodes.find(node => node.id === 'adapt-shot-' + n + '-img')!.data.prompt!;
    assert.match(opening, /旅客：绿外套/);
    assert.match(opening, /船长：蓝色帽子/);
    assert.match(opening, /开场：船尾/);
    assert.ok(canvas.edges.some(e => e.source === 'adapt-char-1' && e.target === 'adapt-shot-' + n + '-img'));
    assert.ok(canvas.edges.some(e => e.source === 'adapt-shot-' + n + '-img' && e.target === 'adapt-shot-' + n + '-vid'));
  }
  const done = canvas.nodes.find(n => n.id === 'adapt-shot-1-vid')!;
  const next = canvas.nodes.find(n => n.id === 'adapt-shot-2-vid')!;
  done.data.status = 'completed';
  Object.assign(next.data, { status: 'error', errorCode: 'tier_limit_exceeded', errorMessage: '套餐不含此模型' });
  configureProduction(canvas, wf, { ...readProduction(canvas.nodes), videoModel: long.id, videoModelMode: 'fixed' }, long);
  assert.equal(readProduction(canvas.nodes).videoModelMode, 'fixed');
  assert.equal(done.data.model, wan.id);
  assert.equal(next.data.model, long.id);
  assert.equal(next.data.status, 'idle');
  assert.equal(next.data.errorCode, undefined);
  const direct = await service.buildWorkflow({analysisId: analysis.id, draft, directVideo: true});
  assert.equal(direct.directVideo,true);
});
