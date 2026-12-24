import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { NATIVE_AGENT_TOOLS } from '../server/agents/runtime.ts';
import { createServer as createStudio } from './fixtures/server.ts';
import { manageOpenDesignFixture, reloadSavedCanvas } from './opendesign-fixture.ts';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { missingAccountRequirement } from '../shared/account-models.ts';
import { validateCanvasNodeInputs } from '../shared/node-validation.ts';
import { findCuratedModel } from '../shared/model-presets.ts';
import type { CanvasNode } from '../shared/types.ts';
import { checkDirectorVoices, speechRows } from './fixtures/director-speech.ts';
import { NodeValidationError } from '../server/workflows/executor.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import {
  isModelAvailable,
  matchOpenDesignModel,
  modelMatchesMediaMode,
  pickPreferredOpenDesignModel,
  reconcileNodeParamsForModel,
  speechVoicePatch,
  speechVoiceState,
} from '../shared/model-capabilities.ts';
import { createLink } from '../server/agent-models/link.ts';
import {
  clearOpenDesignCaches,
  generateOpenDesignAudio,
  generateOpenDesignImage,
  generateOpenDesignVideo,
  normalizeOpenDesignRow,
} from '../server/providers/opendesign.ts';
import {
  createWorkflowProviderAdapter,
  loadLocalEnvOnce,
  MissingProviderCredentialsError,
  ModelUnavailableError,
  ProviderService,
} from '../server/providers/store.ts';

interface MockMediaRow {
  model: string;
  kind: string;
  display_name?: string;
  enabled?: boolean;
  available?: boolean;
  status?: string;
  disabled_reason?: string;
  capabilities?: Record<string, unknown>;
  input_schema?: Record<string, unknown>;
  limits?: Record<string, number>;
}

interface MockLinkRow {
  id: string;
  name?: string;
  default?: boolean;
  enabled?: boolean;
  available?: boolean;
  status?: string;
  disabled_reason?: string;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
}

async function createCatalogFixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-od-catalog-'));
  const runtime = manageOpenDesignFixture(t, home);
  const amr = path.join(home, '.amr');
  await mkdir(amr, { recursive: true });
  loadLocalEnvOnce(home);

  const originalEnv = process.env;
  runtime.setEnvironment({
    HOME: home,
    USERPROFILE: home,
    AMR_HOME: amr,
    LOCALAPPDATA: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    OPENTV_VELA_BIN: path.join(home, 'nonexistent-vela'),
    OPENTV_TELEMETRY: '0',
    NO_PROXY: '127.0.0.1,localhost',
    SystemRoot: originalEnv.SystemRoot,
    NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
  });
  clearOpenDesignCaches();

  const controlKey = randomUUID();
  const runtimeKey = randomUUID();
  const state: {
    mediaStatus: number;
    speechSchemaStatus: number;
    linkStatus: number;
    mediaModels: MockMediaRow[];
    linkModels: MockLinkRow[];
    atlasModels?: { model: string; type: string }[];
    chatModelsCalled: string[];
    requests: string[];
    uploads: Map<string, string>;
    videoTasks: Array<{ model: string; images?: Array<{ asset_id: string; role: string }> }>;
  } = {
    mediaStatus: 200,
    speechSchemaStatus: 200,
    linkStatus: 200,
    mediaModels: [
      {
        model: 'magi-2',
        kind: 'video',
        display_name: 'Magi-2',
        enabled: true,
        capabilities: {
          durations: { values: [5, 10], default: 5 },
          resolutions: { values: ['1080p'], default: '1080p' },
        },
      },
      {
        model: 'nano-banana-3',
        kind: 'image',
        display_name: 'Nano Banana 3',
        enabled: false,
        disabled_reason: 'Requires Pro plan',
      },
      {
        model: 'elevenlabs-v3',
        kind: 'audio_speech',
        display_name: 'ElevenLabs V3',
        enabled: false,
      },
    ],
    linkModels: [
      {
        id: 'claude-opus-4.8',
        name: 'Claude Opus 4.8',
        default: true,
        enabled: false,
        disabled_reason: 'Pro plan required',
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      },
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        default: true,
        enabled: true,
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      },
      {
        id: 'glm-5.4',
        name: 'GLM 5.4',
        enabled: true,
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      },
      {
        id: 'magi-2',
        name: 'Magi-2',
        enabled: true,
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['video'] },
      },
      {
        id: 'happywan-lite',
        name: 'HappyWan Lite',
        enabled: true,
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['video'] },
      },
      {
        id: 'nano-banana-3-lite',
        name: 'Nano Banana 3 Lite',
        enabled: true,
        architecture: { input_modalities: ['text'], output_modalities: ['image'] },
      },
    ],
    chatModelsCalled: [],
    requests: [],
    uploads: new Map(),
    videoTasks: [],
  };

  const audio: Array<{ path: string; key: string; payload: unknown }> = [];
  let videoTaskId = 0;
  const upstream = createServer(async (req, res) => {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const bearer = req.headers.authorization;
    state.requests.push(`${req.method} ${req.url}`);
    if (req.method === 'POST' && req.url === '/api/v1/media/uploads') {
      const assetId = randomUUID();
      return json({ asset_id: assetId, upload_url: `${apiUrl}/storage/${assetId}` });
    }
    if (req.method === 'PUT' && req.url?.startsWith('/storage/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      state.uploads.set(req.url.slice('/storage/'.length), Buffer.concat(chunks).toString('base64'));
      return json({});
    }
    if (req.url?.endsWith('/commit')) return json({});
    if (req.method === 'POST' && req.url === '/api/v1/media/images/edits') return json({ task_id: 'edit' });
    if (req.url === '/api/v1/media/images/tasks/edit') {
      return json({ status: 'succeeded', assets: [{ url: 'data:image/png;base64,' + makeValidPng(10, 20, 30).toString('base64') }] });
    }
    if (req.method === 'POST' && req.url === '/api/v1/media/videos/tasks') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      state.videoTasks.push(JSON.parse(raw));
      return json({ task_id: `video-${++videoTaskId}` });
    }
    if (req.url === `/api/v1/media/videos/tasks/video-${videoTaskId}`) return json({ status: 'succeeded' });
    if (req.url === `/api/v1/media/videos/tasks/video-${videoTaskId}/content`) return res.end('mock-video');
    if (req.url === '/atlas/api/v1/models') {
      return json({ data: state.atlasModels ?? [] });
    }
    if (req.url === '/api/v1/media/models?include_audio=true&expand=schema') {
      if (bearer !== `Bearer ${controlKey}`) return json({ error: 'unauthorized' }, 401);
      if (state.mediaStatus !== 200) return json({ error: 'upstream_media_error' }, state.mediaStatus);
      return json({ models: state.mediaModels });
    }
    if (req.url === '/api/v1/media/models/elevenlabs-v3/schema' && bearer === `Bearer ${controlKey}`) {
      if (state.speechSchemaStatus !== 200) return json({}, state.speechSchemaStatus);
      return json(speechRows[0].input_schema);
    }
    if (req.url === '/api/v1/media/models/unlisted-tts/schema' && bearer === `Bearer ${controlKey}`) {
      return json({ properties: { voice: { type: 'string' } } });
    }
    if (req.url?.startsWith('/api/v1/media/audio/')) {
      if (req.method === 'GET') return json({ status: 'succeeded', assets: [{ url: 'https://example.org/test.mp3' }] });
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      audio.push({ path: req.url, key: String(req.headers['idempotency-key']), payload });
      if (payload.parameters.text === 'reject') return json({ error: 'invalid_request' }, 400);
      return json({ task_id: `task-${audio.length}` }, 202);
    }
    if (req.url === '/link/v1/models') {
      if (bearer !== `Bearer ${runtimeKey}`) return json({ error: 'unauthorized' }, 401);
      if (state.linkStatus !== 200) return json({ error: { message: 'private link diagnostic' } }, state.linkStatus);
      return json({ data: state.linkModels });
    }
    if (req.url === '/link/v1/chat/completions') {
      if (bearer !== `Bearer ${runtimeKey}`) return json({ error: 'unauthorized' }, 401);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { model?: string };
      if (body.model) state.chatModelsCalled.push(body.model);
      return json({
        choices: [{ message: { content: `ok:${body.model ?? ''}` } }],
      });
    }
    return json({ error: 'not found' }, 404);
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  runtime.trackUpstream(upstream);
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const apiUrl = `http://127.0.0.1:${address.port}`;

  const signIn = async (opts: { withRuntimeKey?: boolean } = {}) => {
    const withRuntimeKey = opts.withRuntimeKey ?? true;
    const prod = {
      apiUrl,
      linkUrl: `${apiUrl}/link`,
      controlKey,
      ...(withRuntimeKey ? { runtimeKey } : {}),
      user: { id: 'go-user-1', email: 'go-tester@example.com', name: 'Go Tester' },
    };
    await writeFile(path.join(amr, 'config.json'), JSON.stringify({ profiles: { prod } }));
    clearOpenDesignCaches();
  };

  const signOut = async () => {
    await rm(path.join(amr, 'config.json'), { force: true });
    clearOpenDesignCaches();
  };

  const providers = new ProviderService(path.join(home, 'config.json'));
  await providers.upsertProvider({
    id: 'atlascloud',
    kind: 'atlascloud',
    enabled: true,
    baseUrl: `${apiUrl}/atlas`,
    apiKey: '',
  });

  return { home, runtime, apiUrl, state, providers, signIn, signOut, audio };
}

test('media models expose only declared positive character limits for the main prompt', () => {
  const limit = (kind: string, row: Record<string, unknown>) =>
    normalizeOpenDesignRow({ kind, model: 'example', ...row })?.capabilities?.maxTextLength;
  assert.equal(limit('video', { limits: { max_prompt_length: 2000 } }), 2000);
  assert.equal(limit('image', { input_schema: { properties: { prompt: { maxLength: 800 } } } }), 800);
  assert.equal(limit('audio_music', {
    input_schema: { properties: { parameters: { properties: { prompt: { maxLength: 600 } } } } },
  }), 600);
  assert.equal(limit('audio_speech', {
    input_schema: { properties: { parameters: { properties: { text: { maxLength: 512 } } } } },
    limits: { max_prompt_length: 1024 },
  }), 512);
  assert.equal(limit('audio_sound_effects', { limits: { max_prompt_length: 250 } }), 250);
  assert.equal(limit('image', { input_schema: { properties: { negative_prompt: { maxLength: 50 } } } }), undefined);
  for (const value of [undefined, null, 0, -2, 3.5, '500']) {
    assert.equal(limit('video', { limits: { max_prompt_length: value } }), undefined);
  }
});

test('OPEND-7433: director shots persist the model default and blank legacy shots pass voice preflight', async t => {
  const { state, signIn, providers, home } = await createCatalogFixture(t);
  state.mediaModels = [speechRows[1], speechRows[0]];
  await signIn();
  await checkDirectorVoices(providers, home);
});

test('OPEND-7130: model picker reconciles both voice fields using speech schemas and catalog defaults', () => {
  const [eleven, byteplus] = speechRows.map(row => normalizeOpenDesignRow(row)!);
  assert.deepEqual(eleven.capabilities?.voices, ['el1', 'el2']);
  assert.equal(eleven.defaultParams?.voice, undefined);
  assert.deepEqual(byteplus.paramSpecs?.find(spec => spec.key === 'voice')?.options, ['bp1', 'bp2']);
  assert.deepEqual(reconcileNodeParamsForModel('audio', {}, eleven), {});
  assert.equal(speechVoiceState(eleven, {}).blocked, true);
  const initial = reconcileNodeParamsForModel('audio', {}, byteplus);
  assert.deepEqual(initial, { voiceId: 'bp2', speakerVoice: 'bp2', voiceSource: 'default' });
  assert.deepEqual(reconcileNodeParamsForModel('audio', initial, byteplus), {});
  const old = { model: byteplus.id, voiceId: 'bp1', speakerVoice: 'bp1' };
  const switched = { ...speechVoicePatch(old, { model: eleven.id }, eleven), model: eleven.id };
  assert.equal(switched.voiceId, 'bp1');
  assert.equal(speechVoiceState(eleven, switched).blocked, true);
  const confirm = { ...switched, ...speechVoicePatch(switched, { voiceId: 'el2' }, eleven) };
  assert.equal(confirm.voiceSource, 'selected');
  assert.equal(speechVoicePatch(confirm, { model: byteplus.id }, byteplus).voiceId, 'bp1');
  assert.equal(speechVoiceState(findCuratedModel('gemini-tts'), {}).blocked, true);
  assert.equal(speechVoiceState(byteplus, {
    takeHistory: [{ id: 'before', prompt: '原台词', createdAt: '2026-01-01' }],
  }).blocked, true);
  assert.equal(speechVoiceState(byteplus, { voiceId: 'bp1', speakerVoice: 'bp2' }).blocked, true);
});

test('OPEND-7124: parallel speech, music and SFX keep independent keys, text and model-specific voices', async t => {
  const { state, signIn, audio } = await createCatalogFixture(t);
  state.mediaModels = speechRows;
  await signIn();
  const lines = ['列车即将进站', '芯片绝不能出港。告诉他们，三分钟足够我赶到。', '小心，码头已经布满暗哨，交易就在集装箱后！', '东西留下。今晚，谁也别想带走这枚芯片。'];
  const voices = [undefined, 'el1', 'bp1', ' el2 '];
  await Promise.all([
    ...lines.map((text, index) => generateOpenDesignAudio({
      model: `opendesign:${speechRows[1 - index % 2].model}`, prompt: ` ${text}\n`, voice: voices[index],
      idempotencyKey: `workflow:dialogue-${index}`,
    })),
    generateOpenDesignAudio({ model: 'elevenlabs-music-v2', prompt: '配乐', duration: 10, voice: 'Puck' }),
    generateOpenDesignAudio({ model: 'elevenlabs-sound-v3', categories: ['TEXT-TO-SFX'], prompt: '雨声', voice: 'Kore' }),
  ]);
  assert.equal(audio.length, 6);
  assert.equal(new Set(audio.map(call => call.key)).size, 6);
  lines.forEach((text, index) => {
    const call = audio.find(item => item.key === `workflow:dialogue-${index}`);
    assert.equal(call?.path, '/api/v1/media/audio/speech');
    assert.deepEqual(call?.payload, {
      model: speechRows[1 - index % 2].model, voice: ['bp2', 'el1', 'bp1', 'el2'][index], parameters: { text },
    });
  });
  assert.deepEqual(audio.find(call => call.path.endsWith('/music'))?.payload,
    { model: 'elevenlabs-music-v2', parameters: { prompt: '配乐', music_length_ms: 10000 } });
  assert.deepEqual(audio.find(call => call.path.endsWith('/sound-effects'))?.payload,
    { model: 'elevenlabs-sound-v3', parameters: { text: '雨声' } });
});

test('OPEND-7130: incomplete speech rows use the individual schema and preserve catalog text limits', async t => {
  const { state, signIn, audio, providers } = await createCatalogFixture(t);
  state.mediaModels = [
    { model: 'elevenlabs-v3', kind: 'audio_speech', limits: { max_prompt_length: 2 } },
    { model: 'unlisted-tts', kind: 'audio_speech' },
    { model: 'byteplus-tts-2', kind: 'audio_speech' },
  ];
  await signIn();
  const catalog = await providers.listModels({ providerId: 'opendesign-account', modality: 'audio' });
  const entry = catalog.find(item => item.id === 'opendesign:elevenlabs-v3');
  assert.deepEqual(speechVoiceState(entry, {}).voices, ['el1', 'el2']);
  assert.equal(speechVoiceState(entry, {}).blocked, true);
  assert.equal(speechVoiceState(entry, { voiceId: ' el2 ' }).voice, 'el2');
  assert.equal(speechVoiceState(entry, { voiceId: 'missing' }).blocked, true);
  assert.equal(audio.length, 0);
  const speak = (voice?: string, model = 'elevenlabs-v3', prompt = '对白') =>
    generateOpenDesignAudio({ model, prompt, voice });
  await speak(' el2 ');
  await assert.rejects(speak('Zephyr'), /no supported voice/);
  await assert.rejects(speak(), /no supported voice/);
  assert.deepEqual(audio.map(call => (call.payload as { voice: string }).voice), ['el2']);
  await assert.rejects(speak('el2', 'elevenlabs-v3', '超长了'), /parameters.text.*2/);
  await assert.rejects(speak('Puck', 'unlisted-tts'), /no supported voice/);
  await assert.rejects(speak(undefined, 'unknown-tts'), /no supported voice/);
  await assert.rejects(speak('bp1', 'byteplus-tts-2'), /voice schema unavailable/);
  assert.equal(audio.length, 1);
});

test('OPEND-7130: an empty account catalog defers a new shot to the schema without replacing historical voices', async t => {
  const { state, signIn, audio, providers } = await createCatalogFixture(t);
  const model = 'elevenlabs-v3';
  state.mediaModels = [{ model, kind: 'audio_speech' }];
  state.speechSchemaStatus = 503;
  await signIn();
  const [partial] = await providers.listModels({ providerId: 'opendesign-account', modality: 'audio' });
  const fresh = speechVoiceState(partial, {});
  assert.equal(fresh.blocked, false);
  assert.equal(fresh.pendingVerification, true);
  assert.equal(fresh.voice, undefined);
  assert.deepEqual(reconcileNodeParamsForModel('audio', {}, partial), {});
  const required = { ...partial, capabilities: { voiceRequired: true } };
  assert.equal(speechVoiceState(required, {}).blocked, true);
  assert.equal(speechVoiceState(required, { voiceId: ' el1 ' }).pendingVerification, true);
  const target: CanvasNode = {
    id: 'speech', type: 'audio', position: { x: 0, y: 0 },
    data: { label: 'Voice', nodeType: 'audio', status: 'idle', mode: 'text-to-speech',
      model: partial.id, providerId: partial.providerId, prompt: '对白' },
  };
  const adapter = createWorkflowProviderAdapter(providers);
  await assert.rejects(adapter.validateMediaBindings([target]), /voice schema unavailable/);
  const previousVoice = { model: 'opendesign:old', providerId: partial.providerId, voiceId: 'old', source: 'selected' } as const;
  for (const history of [
    { voiceSource: 'unconfirmed' as const },
    { takeHistory: [{ id: 'take', prompt: '对白', createdAt: '2026-01-01' }] },
    { voiceId: 'old', previousVoice },
  ]) {
    const data = { ...target.data, ...history };
    assert.equal(speechVoiceState(partial, data).blocked, true);
    await assert.rejects(adapter.validateMediaBindings([{ ...target, data }]), ModelUnavailableError);
  }
  await assert.rejects(generateOpenDesignAudio({ model, prompt: '对白' }), /voice schema unavailable/);
  state.speechSchemaStatus = 200;
  await assert.rejects(generateOpenDesignAudio({ model, prompt: '对白' }), /no supported voice/);
  assert.equal(audio.length, 0);
  await generateOpenDesignAudio({ model, prompt: '对白', voice: ' el1 ' });
  assert.deepEqual(audio.map(call => (call.payload as { voice: string }).voice), ['el1']);
});

test('OPEND-7130: a stale catalog retains speech choices resolved before the outage', async t => {
  const { state, signIn, providers, audio } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech' }];
  await signIn();
  const list = (refresh: boolean) => providers.listModelsWithWarnings({ providerId: 'opendesign-account', modality: 'audio', refresh });
  assert.deepEqual((await list(false)).models[0].capabilities?.voices, ['el1', 'el2']);
  state.mediaStatus = state.speechSchemaStatus = 503;
  const stale = await list(true);
  assert.equal(stale.warnings[0].code, 'media_catalog_failed');
  assert.deepEqual(stale.models[0].capabilities?.voices, ['el1', 'el2']);
  assert.equal(state.requests.filter(url => url.endsWith('/schema')).length, 1);
  assert.equal(audio.length, 0);
});

test('OPEND-7130: an unverified voice stops the entire workflow before any upstream generation', async t => {
  const { state, signIn, providers, runtime, home } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech' }, { model: 'nano-banana-3', kind: 'image' }];
  state.speechSchemaStatus = 503;
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Speech guard' });
  const providerId = 'opendesign-account';
  await studio.store.addNode(project.id, canvas.id, {
    id: 'image', type: 'image', data: { model: 'opendesign:nano-banana-3', providerId, prompt: 'Rain' },
  });
  await studio.store.addNode(project.id, canvas.id, {
    id: 'speech', type: 'audio', data: { model: 'opendesign:elevenlabs-v3', providerId, prompt: '对白',
      mode: 'text-to-speech', voiceId: 'old', previousVoice: { model: 'opendesign:old', providerId, voiceId: 'old', source: 'selected' } },
  });
  const run = () => studio.executor.runWorkflow(project.id, canvas.id, { all: true });
  await assert.rejects(run(), /supported voice/);
  // Legacy projects can have the inherited ID without previousVoice metadata.
  await studio.store.updateNode(project.id, canvas.id, 'speech', { data: { previousVoice: undefined } });
  await assert.rejects(run(), /voice schema unavailable/);
  assert.equal(studio.executor.listJobs(project.id).length, 0);
  assert.deepEqual(state.requests.filter(url => url.startsWith('POST ')), []);
});

test('OPEND-7130: a default alone is not an exhaustive voice list', async t => {
  const { state, signIn, audio, providers } = await createCatalogFixture(t);
  const model = 'elevenlabs-v3';
  state.mediaModels = [{ model, kind: 'audio_speech', capabilities: { default_voice: 'el2' } }];
  await signIn();
  const [entry] = await providers.listModels({ providerId: 'opendesign-account', modality: 'audio' });
  assert.equal(speechVoiceState(entry, { voiceId: ' el1 ' }).voice, 'el1');
  assert.equal(speechVoiceState(entry, {}).voice, 'el2');
  assert.equal(speechVoiceState(entry, { voiceSource: 'unconfirmed' }).blocked, true);
  assert.equal(audio.length, 0);
  await generateOpenDesignAudio({ model, prompt: '对白', voice: ' el1 ' });
  await generateOpenDesignAudio({ model, prompt: '对白' });
  assert.deepEqual(audio.map(call => (call.payload as { voice: string }).voice), ['el1', 'el2']);
  assert.ok(state.requests.includes(`GET /api/v1/media/models/${model}/schema`));
});

test('OPEND-7130: partial catalogs preserve an unverified voice and retry the schema on refresh', async t => {
  const { state, signIn, audio, providers } = await createCatalogFixture(t);
  const model = 'elevenlabs-v3';
  state.mediaModels = [{ model, kind: 'audio_speech', capabilities: { default_voice: 'el2' } }];
  state.speechSchemaStatus = 503;
  await signIn();
  const list = (refresh = false) => providers.listModels({ providerId: 'opendesign-account', modality: 'audio', refresh });
  const [partial] = await list();
  const original = { voiceId: ' el1 ' };
  const pending = speechVoiceState(partial, original);
  assert.equal(pending.voice, 'el1');
  assert.equal(pending.pendingVerification, true);
  assert.equal(pending.blocked, false);
  await assert.rejects(generateOpenDesignAudio({ model, prompt: '对白', voice: pending.voice }), /voice schema unavailable/);
  assert.equal(audio.length, 0);
  state.speechSchemaStatus = 200;
  const [available] = await list(true);
  assert.equal(speechVoiceState(available, original).pendingVerification, false);
  assert.deepEqual(speechVoiceState(available, original).voices, ['el1', 'el2']);
  assert.equal(speechVoiceState(available, { voiceId: 'removed' }).blocked, true);
  assert.equal(audio.length, 0);
});

test('OPEND-7130: a disabled or removed audio provider cannot redirect dialogue to a second provider', async t => {
  const { providers, apiUrl, state } = await createCatalogFixture(t);
  for (const id of ['private-a', 'private-b']) {
    await providers.upsertProvider({
      id, kind: 'openai-compatible', enabled: id === 'private-b', baseUrl: `${apiUrl}/${id}`, defaultAudioModel: 'custom-tts',
      customModels: [{
        id: 'custom-tts', name: 'Custom TTS', displayName: 'Custom TTS', providerId: id,
        providerKind: 'openai-compatible', modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard',
      }],
    });
  }
  await providers.upsertProvider({
    id: 'openai', kind: 'openai-compatible', enabled: true, apiKey: '', baseUrl: `${apiUrl}/openai`,
  });
  for (const providerId of ['private-a', 'removed', 'openai']) {
    const request = { model: 'custom-tts', providerId };
    const graphMedia = await providers.mediaCatalog([request]);
    const binding = await providers.resolveNodeModelBinding({ nodeType: 'audio', ...request, graphMedia });
    assert.deepEqual(binding, { model: 'custom-tts', providerId });
    if (providerId !== 'removed') {
      await assert.rejects(providers.resolveNodeModelBinding({ nodeType: 'audio', ...request }), MissingProviderCredentialsError);
    }
    await assert.rejects(providers.generateAudio({ ...binding, prompt: '对白' }),
      MissingProviderCredentialsError);
  }
  assert.ok(!state.requests.some(request => request.startsWith('POST /private-b/')));
  assert.equal((await providers.resolveModel('custom-tts', 'audio', 'private-b')).provider.id, 'private-b');
});

test('OPEND-7130: a catalog outage uses the individual schema without trusting unknown voices or retrying auth errors', async t => {
  const { state, signIn, audio } = await createCatalogFixture(t);
  state.mediaStatus = 503;
  await signIn();
  const speak = (voice: string, model = 'elevenlabs-v3') => generateOpenDesignAudio({ model, prompt: '对白', voice });
  await speak(' el2 ');
  await assert.rejects(speak('Fenrir'), /no supported voice/);
  assert.deepEqual(audio.map(call => (call.payload as { voice: string }).voice), ['el2']);
  await assert.rejects(speak('Zephyr', 'byteplus-tts-2'), /voice schema unavailable/);
  state.mediaStatus = 403;
  await assert.rejects(speak('el2'), /403/);
  assert.equal(audio.length, 1);
});

test('OPEND-7130: expired voice catalogs cannot override a permission error or the current schema', async t => {
  const { state, signIn, providers, audio } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech', capabilities: { voices: ['el1'] } }];
  await signIn();
  await providers.listModels({ providerId: 'opendesign-account', modality: 'audio' });
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 16 * 60_000);
  const speak = () => generateOpenDesignAudio({ model: 'elevenlabs-v3', prompt: '对白', voice: 'el2' });
  state.mediaStatus = 403;
  await assert.rejects(speak(), /403/);
  assert.equal(audio.length, 0);
  state.mediaStatus = 503;
  await speak();
  assert.equal((audio[0].payload as { voice: string }).voice, 'el2');
});

test('OPEND-7124: invalid text fails locally and bare 400 is actionable without resubmitting', async t => {
  const { state, signIn, audio } = await createCatalogFixture(t);
  state.mediaModels = speechRows;
  await signIn();
  const speak = (prompt: string) => generateOpenDesignAudio({ model: 'byteplus-tts-2', prompt });
  await assert.rejects(speak('  '), /parameters.text/);
  await assert.rejects(speak('文'.repeat(1025)), /parameters.text.*1024/);
  assert.equal(audio.length, 0);
  await assert.rejects(speak('reject'), /400.*byteplus-tts-2.*voice.*parameters.text/);
  assert.equal(audio.length, 1);
});

test('OPEND-7130: editing either voice field via MCP replaces the previous picker selection', async t => {
  const { home, providers } = await createCatalogFixture(t);
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(home, 'projects'), configPath: providers.configPath });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Voice edit' });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, {
    type: 'audio', data: { label: 'VO', model: 'opendesign:byteplus-tts-2', voiceId: 'bp1', speakerVoice: 'bp1' },
  });
  const ids = { projectId: project.id, canvasId: canvas.id, nodeId: node.id };
  for (const [patch, expected] of [[{ voiceId: 'bp2' }, 'bp2'], [{ data: { speakerVoice: 'bp1' } }, 'bp1']] as const) {
    const result = await callOpenTvMcpTool('opentv_update_node', { ...ids, ...patch }, deps);
    assert.ok(!result.isError);
    const updated = (await deps.projectStore.getCanvas(project.id, canvas.id)).nodes[0].data;
    assert.deepEqual([updated.voiceId, updated.speakerVoice], [expected, expected]);
  }
});

test('OPEND-7130: registered native canvas tools create and replace a speech voice', async t => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech', capabilities: { default_voice: 'el2' } }];
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Agent voice' });
  const session = await studio.agentRuntime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });
  const run = (name: string, args: Record<string, unknown>) => studio.agentRuntime.executeNativeTool(session, name, args);
  await run('create_canvas_node', { type: 'audio', title: 'VO', model: 'opendesign:elevenlabs-v3', voiceId: 'el1' });
  const [created] = (await studio.store.getCanvas(project.id, canvas.id)).nodes;
  await run('update_canvas_node', { nodeId: created.id, voiceId: 'el2' });
  const [updated] = (await studio.store.getCanvas(project.id, canvas.id)).nodes;
  assert.deepEqual([created.data.voiceId, updated.data.voiceId, updated.data.speakerVoice], ['el1', 'el2', 'el2']);
  for (const name of ['create_canvas_node', 'update_canvas_node']) {
    const params = NATIVE_AGENT_TOOLS.find(tool => tool.function.name === name)?.function.parameters;
    assert.ok(Object.hasOwn(params?.properties ?? {}, 'voiceId'));
  }
});

test('OPEND-7130: native and MCP model updates reconcile speech voices across models and providers', async t => {
  const { home, runtime, providers, state, signIn, apiUrl } = await createCatalogFixture(t);
  state.mediaModels = [
    ...speechRows,
    { model: 'elevenlabs-music-v2', kind: 'audio_music' },
    { model: 'elevenlabs-sound-v3', kind: 'audio_sound_effects' },
  ];
  await signIn();
  await providers.upsertProvider({
    id: 'byok', kind: 'openai-compatible', enabled: true, baseUrl: `${apiUrl}/byok`, apiKey: randomUUID(),
    customModels: ['custom-voice', 'private-voice'].map(id => ({
      id, name: id, displayName: id, providerId: 'byok',
      providerKind: 'openai-compatible', modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard',
    })),
  });
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Voice switch' });
  const session = await studio.agentRuntime.createSession(project.id, { canvasId: canvas.id, mode: 'auto' });
  const run = (name: string, args: Record<string, unknown>) => studio.agentRuntime.executeNativeTool(session, name, args);
  const deps = { projectStore: studio.store, providers, executor: studio.executor };
  const byteplus = 'opendesign:byteplus-tts-2';
  const eleven = 'opendesign:elevenlabs-v3';
  const gemini = 'google/gemini-2.5-flash-tts';
  const account = 'opendesign-account';
  for (const tool of ['update_canvas_node', 'update_node', 'opentv_update_node']) {
    const { nodeId } = await run('create_canvas_node', {
      type: 'audio', title: tool, model: byteplus, voiceId: 'bp1',
    }) as { nodeId: string };
    const check = async (patch: Record<string, unknown>, model: string, provider: string, voice?: string) => {
      if (tool === 'opentv_update_node') {
        const result = await callOpenTvMcpTool(tool, { projectId: project.id, canvasId: canvas.id, nodeId, ...patch }, deps);
        assert.ok(!result.isError);
      } else {
        await run(tool, { nodeId, ...patch });
      }
      const { nodes } = await studio.store.getCanvas(project.id, canvas.id);
      const data = nodes.find(node => node.id === nodeId)!.data;
      assert.deepEqual([data.model, data.providerId, data.voiceId, data.speakerVoice],
        [model, provider, voice, voice], `${tool} → ${model}`);
      return data;
    };
    await check({ model: eleven }, eleven, account, 'bp1');
    await check({ data: { model: byteplus } }, byteplus, account, 'bp1');
    await check({ data: { model: eleven, speakerVoice: 'el2' } }, eleven, account, 'el2');
    await check({ mode: 'text-to-music', audioTrackKind: 'bgm' }, 'opendesign:elevenlabs-music-v2', account);
    await check({ mode: 'text-to-speech', audioTrackKind: 'voiceover' }, eleven, account, 'el2');
    const score = await check({ audioTrackKind: 'bgm' }, 'opendesign:elevenlabs-music-v2', account);
    assert.deepEqual([score.mode, score.audioTrackKind], ['text-to-music', 'bgm']);
    const fromMusic = await check({ audioTrackKind: 'voiceover' }, eleven, account, 'el2');
    assert.deepEqual([fromMusic.mode, fromMusic.audioTrackKind], ['text-to-speech', 'voiceover']);
    await check({ audioTrackKind: 'bgm' }, 'opendesign:elevenlabs-music-v2', account);
    const effect = await check({ audioTrackKind: 'sfx' }, 'opendesign:elevenlabs-sound-v3', account);
    assert.deepEqual([effect.mode, effect.audioTrackKind], ['text-to-sfx', 'sfx']);
    const fromEffect = await check({ data: { audioTrackKind: 'voiceover' } }, eleven, account, 'el2');
    assert.deepEqual([fromEffect.mode, fromEffect.audioTrackKind], ['text-to-speech', 'voiceover']);
    await check({ audioTrackKind: 'bgm' }, 'opendesign:elevenlabs-music-v2', account);
    const spoken = await check({ model: byteplus, mode: 'text-to-speech', dialogueText: '你好！' }, byteplus, account, 'el2');
    assert.deepEqual([spoken.mode, spoken.audioTrackKind], ['text-to-speech', 'voiceover']);
    await check({ model: 'opendesign:elevenlabs-music-v2' }, 'opendesign:elevenlabs-music-v2', account);
    const dialogue = await check({ data: { model: eleven } }, eleven, account, 'el2');
    assert.deepEqual([dialogue.mode, dialogue.audioTrackKind], ['text-to-speech', 'voiceover']);
    await providers.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: randomUUID() });
    await check({ model: gemini }, gemini, 'atlascloud', 'el2');
    await providers.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: '' });
    await check({ model: 'custom-voice', providerId: 'byok' }, 'custom-voice', 'byok', 'el2');
    await check({ model: byteplus, voiceId: 'bp1' }, byteplus, account, 'bp1');
    await check({ model: 'custom-voice', providerId: 'byok', voiceId: 'custom-nova' }, 'custom-voice', 'byok', 'custom-nova');
    await check({ model: 'private-voice' }, 'private-voice', 'byok', 'custom-nova');
    if (tool === 'opentv_update_node') {
      const takeHistory = [{ modelId: eleven }, { modelId: 'private-voice', providerId: 'byok' }];
      await check({ activeTakeIndex: 0, data: { takeHistory } }, eleven, account);
      await check({ activeTakeIndex: 1 }, 'private-voice', 'byok');
    }
  }
});

test('OPEND-7130: MCP take metadata cannot override a different target model or provider', async t => {
  const { home, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech' }, speechRows[1],
    { model: 'elevenlabs-music-v2', kind: 'audio_music' }];
  await signIn();
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(home, 'projects'), configPath: providers.configPath });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Take overrides' });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, {
    type: 'audio', data: { label: 'VO', model: 'opendesign:byteplus-tts-2', providerId: 'opendesign-account' },
  });
  const update = async (args: Record<string, unknown>) => {
    const result = await callOpenTvMcpTool('opentv_update_node', {
      projectId: project.id, canvasId: canvas.id, nodeId: node.id, ...args,
    }, deps);
    assert.ok(!result.isError);
    return (await deps.projectStore.getCanvas(project.id, canvas.id)).nodes[0].data;
  };
  const takeHistory = [
    { modelId: 'google/gemini-2.5-flash-tts', providerId: 'atlascloud', voiceId: 'Kore' },
    { modelId: 'opendesign:elevenlabs-music-v2', providerId: 'opendesign-account', outputAssets: [{ role: 'bgm' }] },
    { modelId: 'custom', providerId: 'byok-a', voiceId: 'private' },
  ];
  const eleven = await update({ activeTakeIndex: 0, data: { takeHistory, model: 'opendesign:elevenlabs-v3' } });
  assert.deepEqual([eleven.model, eleven.voiceId, eleven.speakerVoice], ['opendesign:elevenlabs-v3', undefined, undefined]);
  const custom = await update({ activeTakeIndex: 2, model: 'custom', providerId: 'byok-b' });
  assert.deepEqual([custom.providerId, custom.voiceId, custom.speakerVoice], ['byok-b', undefined, undefined]);
  const music = await update({ activeTakeIndex: 1 });
  assert.deepEqual([music.mode, music.audioTrackKind], ['text-to-music', 'bgm']);
  const dialogue = await update({ model: 'opendesign:byteplus-tts-2', mode: 'text-to-speech', dialogueText: '你好！' });
  assert.deepEqual([dialogue.model, dialogue.audioTrackKind, dialogue.voiceId], ['opendesign:byteplus-tts-2', 'voiceover', undefined]);
});

test('OPEND-7130: catalog failure during a canvas switch keeps the original canvas and custom provider', async t => {
  const { home, providers, apiUrl } = await createCatalogFixture(t);
  await providers.upsertProvider({
    id: 'byok', kind: 'openai-compatible', enabled: true, baseUrl: `${apiUrl}/byok`,
    customModels: [{
      id: 'byteplus-tts-2', name: 'Private TTS', displayName: 'Private TTS', providerId: 'byok',
      providerKind: 'openai-compatible', modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard',
    }],
  });
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(home, 'projects'), configPath: providers.configPath });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Voice edit' });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, {
    type: 'audio', data: { label: 'VO', model: 'private-a', providerId: 'byok', voiceId: 'old', speakerVoice: 'old' },
  });
  t.mock.method(deps.providers, 'listModels', async () => {
    await deps.projectStore.duplicateCanvas(project.id, canvas.id);
    throw new Error('catalog unavailable');
  });
  const result = await callOpenTvMcpTool('opentv_update_node', {
    projectId: project.id, nodeId: node.id, model: 'byteplus-tts-2',
  }, deps);
  assert.ok(!result.isError);
  const original = (await deps.projectStore.getCanvas(project.id, canvas.id)).nodes[0].data;
  const copy = (await deps.projectStore.getCanvas(project.id)).nodes[0].data;
  assert.deepEqual([original.model, original.providerId, original.voiceId, original.speakerVoice],
    ['byteplus-tts-2', 'byok', 'old', 'old']);
  assert.deepEqual([copy.model, copy.providerId, copy.voiceId, copy.speakerVoice], ['private-a', 'byok', 'old', 'old']);
});

async function startCatalogCanvas(runtime: ReturnType<typeof manageOpenDesignFixture>, home: string, providers: ProviderService, executablePath: string) {
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Catalog models' });
  const { url } = await studio.listen(0, '127.0.0.1');
  const browser = await runtime.launchBrowser({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', request => new URL(request.url()).pathname === '/api/agents'
    ? request.respond({ contentType: 'application/json', body: '{"agents":[]}' })
    : request.continue());
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(8000);
  const choose = async (selector: string, match: string) => {
    await page.waitForSelector(selector);
    await page.$$eval(selector, (items, text) => {
      const item = items.find(element => element.textContent?.includes(text));
      if (!(item instanceof HTMLElement)) throw new Error(`Missing ${text}`);
      item.click();
    }, match);
  };
  return { studio, project, canvas, page, choose, canvasUrl: `${url}/projects/${project.id}/canvas/${canvas.id}` };
}

test('OPEND-7130: quick-connect persists a speech voice only for the voiceover input', async t => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and local Chrome');
  const { state, signIn, providers, home, runtime } = await createCatalogFixture(t);
  state.mediaModels = [
    { model: 'elevenlabs-music-v2', kind: 'audio_music' },
    { model: 'elevenlabs-sound-v3', kind: 'audio_sound_effects' },
    speechRows[1],
  ];
  await signIn();
  await providers.updateUserSettings({ defaultModels: { audio: 'opendesign:elevenlabs-music-v2' } });
  const { studio, project, canvas, page, choose, canvasUrl } = await startCatalogCanvas(runtime, home, providers, executablePath);
  await studio.store.addNode(project.id, canvas.id, { type: 'editor', data: { label: 'Editor' } });
  await page.goto(canvasUrl, { waitUntil: 'networkidle2' });
  const checkTrack = async (label: string, role: string, model?: string, voice?: string) => {
    await page.keyboard.press('Escape');
    await page.waitForSelector('.otv-handle-left');
    await page.$eval('.otv-handle-left', (el) => {
      (el as HTMLElement).click();
    });
    await Promise.all([
      page.waitForResponse(response => response.request().method() === 'PUT' &&
        response.request().postData()?.includes(`"audioTrackKind":"${role}"`) === true),
      choose('.otv-quick-connect-item', label),
    ]);
    const { nodes } = await studio.store.getCanvas(project.id, canvas.id);
    const track = nodes.at(-1)?.data;
    assert.equal(track?.audioTrackKind, role);
    assert.deepEqual([track?.model, track?.providerId, track?.voiceId, track?.speakerVoice],
      [model && `opendesign:${model}`, model && 'opendesign-account', voice, voice], label);
  };
  await checkTrack('TTS', 'voiceover', 'byteplus-tts-2', 'bp2');
  await checkTrack('BGM', 'bgm', 'elevenlabs-music-v2');
  await checkTrack('SFX', 'sfx', 'elevenlabs-sound-v3');
  state.mediaModels = [speechRows[1]];
  await signIn();
  await page.reload({ waitUntil: 'networkidle2' });
  await checkTrack('BGM', 'bgm');
});

test('OPEND-7130: voiceover templates ignore a music default and the dock switches model voices', async t => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and local Chrome');
  const { state, signIn, providers, home, runtime, apiUrl } = await createCatalogFixture(t);
  // The list omits the ElevenLabs choices. Only its individual schema carries the enum.
  state.mediaModels = [{ model: 'elevenlabs-v3', kind: 'audio_speech' }, speechRows[1], { model: 'elevenlabs-music-v2', kind: 'audio_music' }];
  await signIn();
  await providers.upsertProvider({
    id: 'byok', kind: 'openai-compatible', enabled: true, baseUrl: `${apiUrl}/byok`, apiKey: randomUUID(),
    customModels: [{
      id: 'byteplus-tts-2', name: 'Private TTS', displayName: 'Private TTS', providerId: 'byok',
      providerKind: 'openai-compatible', modality: 'audio', categories: ['TEXT-TO-SPEECH'], costTier: 'standard',
    }],
  });
  await providers.updateUserSettings({ defaultModels: { audio: 'opendesign:elevenlabs-music-v2' } });
  const { studio, project, canvas, page, choose, canvasUrl } = await startCatalogCanvas(runtime, home, providers, executablePath);
  await page.goto(canvasUrl, { waitUntil: 'networkidle2' });
  await choose('.otv-rail-btn', '全部功能');
  await choose('.otv-menu-node-item', 'Lip-Sync');
  await page.keyboard.press('Escape');
  await page.waitForNetworkIdle();
  await choose('.react-flow__node', '角色对白配音');
  const paramsButton = '[data-testid="dock-params-btn"]';
  const popoverButtons = '.otv-dock-popover-params button';
  assert.match(await page.locator(paramsButton).map(button => button.textContent).wait(), /选择音色/);
  assert.ok(await page.$('[data-testid="dock-run-btn"]:disabled'));
  await page.click(paramsButton);
  await choose(popoverButtons, 'el2');
  await choose(popoverButtons, '取消');
  assert.match(await page.$eval(paramsButton, button => button.textContent), /选择音色/);
  await page.click(paramsButton);
  await choose(popoverButtons, 'el2');
  await choose(popoverButtons, '确认音色');
  assert.match(await page.$eval(paramsButton, button => button.textContent), /el2/);
  await page.locator('[data-testid="dock-models-btn"]').click();
  await choose('.otv-dock-popover-models .otv-mention-item', 'opendesign:byteplus-tts-2');
  await page.click('[data-testid="dock-params-btn"]');
  await page.waitForSelector('.otv-dock-popover-params [title="bp2"]');
  assert.equal(await page.$('.otv-dock-popover-params .active[title]'), null);
  assert.ok(await page.$('[data-testid="dock-run-btn"]:disabled'));
  assert.deepEqual(await page.$$eval('.otv-dock-popover-params .otv-chip[title]', items =>
    items.map(item => item.getAttribute('title'))), ['bp1', 'bp2']);
  await choose(popoverButtons, '恢复原模型');
  assert.match(await page.$eval(paramsButton, button => button.textContent), /el2/);
  assert.equal(state.requests.some(request => request.startsWith('POST /api/v1/media/audio/')), false);
  await page.click('[data-testid="dock-models-btn"]');
  await choose('.otv-dock-popover-models .otv-mention-item', 'opendesign:elevenlabs-music-v2');
  assert.match(await page.$eval('[data-testid="dock-modes-btn"]', button => button.textContent), /背景音乐/);
  await page.click('[data-testid="dock-models-btn"]');
  await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT' &&
      response.request().postData()?.includes('"providerId":"byok"') === true),
    choose('.otv-dock-popover-models .otv-mention-item', 'Private TTS'),
  ]);
  const track = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find(item => item.type === 'audio')!;
  assert.deepEqual([track.data.model, track.data.providerId, track.data.mode, track.data.voiceId, track.data.speakerVoice],
    ['byteplus-tts-2', 'byok', 'text-to-speech', 'el2', 'el2']);
  assert.match(await page.$eval('[data-testid="dock-params-btn"]', button => button.textContent), /选择音色/);
  await page.click(paramsButton);
  await choose(popoverButtons, '使用内置音色');
  assert.match(await page.$eval(paramsButton, button => button.textContent), /内置音色/);
  assert.equal(await page.$('[data-testid="dock-run-btn"]:disabled'), null);
  await page.waitForNetworkIdle();
  const confirmed = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find(item => item.id === track.id)!;
  assert.deepEqual([confirmed.data.voiceId, confirmed.data.speakerVoice, confirmed.data.voiceSource,
    confirmed.data.previousVoice?.voiceId], [undefined, undefined, 'built-in', 'el2']);
  assert.equal(state.requests.some(request => request.startsWith('POST /api/v1/media/audio/')), false);
  const chooseMode = async (label: string) => {
    await page.click('[data-testid="dock-modes-btn"]');
    await choose('.otv-dock-popover-modes .otv-mention-item', label);
  };
  await chooseMode('语音配音');
  await page.click('[data-testid="dock-models-btn"]');
  const activeModel = '.otv-dock-popover-models .otv-mention-item.active';
  await page.waitForSelector(activeModel);
  assert.match(await page.$eval(activeModel, item => item.textContent), /Private TTS/);
  await page.click('[data-testid="dock-models-btn"]');
  await providers.upsertProvider({ id: 'byok', enabled: false });
  await reloadSavedCanvas(page);
  await choose('.react-flow__node', '角色对白配音');
  await page.waitForSelector('[data-testid="dock-modes-btn"]');
  await chooseMode('语音配音');
  await page.click('[data-testid="dock-models-btn"]');
  await page.waitForSelector('.otv-dock-popover-models .otv-mention-item');
  assert.equal(await page.$(activeModel), null);
  await page.click('[data-testid="dock-models-btn"]');
  const checkMode = async (label: string, mode: string, model?: string, voice?: string) => {
    await Promise.all([
      page.waitForResponse(response => response.request().method() === 'PUT' &&
        response.request().postData()?.includes(`"mode":"${mode}"`) === true),
      chooseMode(label),
    ]);
    const { nodes } = await studio.store.getCanvas(project.id, canvas.id);
    const data = nodes.find(item => item.id === track.id)!.data;
    assert.deepEqual([data.mode, data.model, data.providerId, data.voiceId, data.speakerVoice],
      [mode, model && `opendesign:${model}`, model && 'opendesign-account', voice, voice], label);
  };
  await checkMode('背景音乐', 'text-to-music', 'elevenlabs-music-v2');
  await checkMode('场景音效', 'text-to-sfx');
  await checkMode('语音配音', 'text-to-speech', 'elevenlabs-v3', 'el2');
  await providers.upsertProvider({ id: 'atlascloud', apiKey: randomUUID() });
  await reloadSavedCanvas(page);
  await choose('.react-flow__node', '角色对白配音');
  await page.waitForSelector('[data-testid="dock-models-btn"]');
  await page.click('[data-testid="dock-models-btn"]');
  await choose('.otv-dock-popover-models .otv-mention-item', 'google/gemini-2.5-flash-tts');
  await page.click('[data-testid="dock-params-btn"]');
  await page.waitForSelector('.otv-dock-popover-params [title="Zephyr"]');
  assert.equal(await page.$('.otv-dock-popover-params .active[title]'), null);
  assert.deepEqual(await page.$$eval('.otv-dock-popover-params .otv-chip[title]', items =>
    items.map(item => item.getAttribute('title'))), ['Zephyr', 'Puck', 'Kore', 'Fenrir', 'Aoede']);
});

const extensionModel = {
  model: 'happywan',
  kind: 'video',
  capabilities: {
    max_input_videos: 10,
    ratios: { values: ['16:9', '9:16', 'adaptive'], default: '16:9' },
    resolutions: { values: ['480p', '720p', '1080p'], default: '720p' },
  },
  input_schema: { properties: { omni_reference_task_type: { type: 'string', enum: ['auto', 'reference', 'edit', 'extend'] } } },
};

async function checkExtensionBinding(t: TestContext, mediaStatus: number) {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and local Chrome');
  const { state, signIn, providers, home, runtime } = await createCatalogFixture(t);
  state.mediaModels = [extensionModel];
  await signIn();
  await providers.upsertProvider({ id: 'atlascloud', apiKey: randomUUID() });
  await providers.updateUserSettings({ defaultModels: { video: 'opendesign:happywan' } });
  await providers.listModels({ providerId: 'opendesign-account', modality: 'video' });
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 16 * 60_000);
  state.mediaStatus = mediaStatus;
  const { studio, project, canvas, page, choose, canvasUrl } = await startCatalogCanvas(runtime, home, providers, executablePath);
  await page.goto(canvasUrl, { waitUntil: 'networkidle2' });
  await choose('.otv-rail-btn', '全部功能');
  await page.waitForSelector('.otv-tool-list .otv-menu-item-title');
  const tools = await page.$$eval('.otv-tool-list .otv-menu-item-title', titles => titles.map(el => el.textContent?.trim()));
  assert.equal(tools.filter(title => title === '视频续写').length, 1, 'Show one Extend action in All Tools');
  await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT' &&
      response.request().postData()?.includes('"mode":"video-extend"') === true),
    choose('.otv-menu-node-item', '视频续写'),
  ]);
  const [created] = (await studio.store.getCanvas(project.id, canvas.id)).nodes;
  const deps = createDefaultMcpDeps({ projectsRoot: path.join(home, 'projects'), configPath: providers.configPath });
  const result = await callOpenTvMcpTool('opentv_update_node', {
    projectId: project.id, canvasId: canvas.id, nodeId: created.id, mode: 'extend',
  }, deps);
  assert.ok(!result.isError);
  const [updated] = (await deps.projectStore.getCanvas(project.id, canvas.id)).nodes;
  const binding = ['opendesign:happywan', 'opendesign-account'];
  assert.deepEqual([created, updated].map(node => [node.data.model, node.data.providerId]), [binding, binding]);
  if (mediaStatus === 503) {
    await assert.rejects(providers.resolveModel(updated.data.model, 'video', updated.data.providerId, undefined, updated.data), ModelUnavailableError);
  }
}

test('OPEND-7190: the Extend tool and MCP keep the OpenDesign binding with Atlas configured', t => checkExtensionBinding(t, 200));
test('OPEND-7190: the Extend tool and MCP cannot switch to Atlas during a catalog outage', t => checkExtensionBinding(t, 503));

test('OPEND-7190: picking HappyWan preserves extension, its source edge and the saved ratio for other modes', async t => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and local Chrome');
  const { state, signIn, providers, home, runtime } = await createCatalogFixture(t);
  state.mediaModels = [extensionModel, { ...extensionModel, model: 'regular-only', input_schema: undefined }];
  await signIn();
  const { studio, project, canvas, page, choose, canvasUrl } = await startCatalogCanvas(runtime, home, providers, executablePath);
  await studio.store.updateCanvas(project.id, canvas.id, {
    nodes: [
      { id: 'source', type: 'video', position: { x: 0, y: 0 }, data: { nodeType: 'video', label: 'Source', status: 'idle' } },
      { id: 'target', type: 'video', position: { x: 500, y: 0 }, data: {
        nodeType: 'video', label: 'Train', status: 'idle', model: 'alibaba/happywan/video-extend', mode: 'video-extend', aspectRatio: '16:9',
      } },
    ],
    edges: [{ id: 'clip', source: 'source', target: 'target', targetHandle: 'video' }],
  });
  await page.goto(canvasUrl, { waitUntil: 'networkidle2' });
  await choose('.react-flow__node', 'Train');
  await page.click('[data-testid="dock-models-btn"]');
  const picker = '.otv-dock-popover-models .otv-mention-item';
  await page.waitForSelector(picker);
  assert.doesNotMatch(await page.$$eval(picker, items => items.map(item => item.textContent).join()), /regular-only/);
  await Promise.all([
    page.waitForResponse(response => response.request().method() === 'PUT' &&
      response.request().postData()?.includes('"model":"opendesign:happywan"') === true),
    choose('.otv-dock-popover-models .otv-mention-item', 'opendesign:happywan'),
  ]);
  const saved = await studio.store.getCanvas(project.id, canvas.id);
  const target = saved.nodes.find(node => node.id === 'target')!.data;
  assert.equal(target.mode, 'video-extend');
  assert.equal(target.aspectRatio, '16:9');
  assert.deepEqual(saved.edges.map(edge => edge.id), ['clip']);
  assert.match(await page.$eval('[data-testid="dock-params-btn"]', button => button.textContent), /跟随原片/);
  await page.click('[data-testid="dock-params-btn"]');
  const params = await page.$eval('[data-testid="dock-params-popover"]', panel => panel.textContent);
  assert.doesNotMatch(params, /16:9|9:16/);
  assert.match(params, /1080P/);
  await page.click('[data-testid="dock-modes-btn"]');
  await choose('.otv-dock-popover-modes .otv-mention-item', '文生视频');
  assert.match(await page.$eval('[data-testid="dock-params-btn"]', button => button.textContent), /16:9/);
  await page.click('[data-testid="dock-models-btn"]');
  await choose(picker, 'opendesign:regular-only');
});

test('OPEND-7190: extension requires video input and an explicit schema enum, even for HappyWan presets', () => {
  const preset = 'alibaba/happywan/video-extend';
  const ordinary = normalizeOpenDesignRow({ ...extensionModel, input_schema: undefined })!;
  const noVideo = normalizeOpenDesignRow({
    ...extensionModel, capabilities: { max_input_videos: 0 }, recommended_capabilities: ['video-to-video'],
  })!;
  const extension = normalizeOpenDesignRow({ ...extensionModel, model: 'happywan-lite' })!;
  const request = { mode: 'video-extend', preferredModelId: ordinary.id };
  for (const model of [ordinary, noVideo]) {
    assert.equal(pickPreferredOpenDesignModel('video', [model], request), undefined);
    assert.equal(matchOpenDesignModel(model.id, model.id, 'video', [model], request), undefined);
    assert.equal(matchOpenDesignModel('extend', preset, 'video', [model], request), undefined);
  }
  const mixed = [ordinary, extension];
  assert.equal(pickPreferredOpenDesignModel('video', mixed, request), extension);
  assert.equal(matchOpenDesignModel(preset, preset, 'video', mixed, request), extension);
  assert.equal(matchOpenDesignModel(extension.id, extension.id, 'video', mixed, request), extension);
  assert.equal(pickPreferredOpenDesignModel('video', mixed, { hasVideoInput: true }), ordinary);
  assert.equal(pickPreferredOpenDesignModel('video', mixed, { mode: 'video-to-video' }), ordinary);
  assert.equal(matchOpenDesignModel(preset, preset, 'video', mixed, { mode: 'video-to-video' }), ordinary);
  assert.equal(matchOpenDesignModel('extend', preset, 'video', [ordinary]), undefined);
  assert.equal(modelMatchesMediaMode({ ...ordinary, categories: ['VIDEO-EXTEND'] }, 'video', 'extend'), false);
  assert.equal(missingAccountRequirement('video', { model: preset, mode: 'video-to-video' }, [ordinary], []), undefined);
  assert.equal(missingAccountRequirement('video', { model: preset }, [ordinary], []), undefined);
  assert.equal(missingAccountRequirement('video', { model: preset, mode: 'video-extend' }, [ordinary], []), 'specialized');
});

test('OPEND-7190: an incompatible OpenDesign extension pin cannot fall back to configured AtlasCloud', async t => {
  const { state, providers, signIn } = await createCatalogFixture(t);
  state.mediaModels = [{ ...extensionModel, input_schema: undefined }];
  await signIn();
  await providers.upsertProvider({ id: 'atlascloud', apiKey: randomUUID() });
  const pin = { model: 'opendesign:happywan', providerId: 'opendesign-account' };
  assert.deepEqual(await providers.resolveNodeModelBinding({ nodeType: 'video', ...pin, mode: 'extend' }), pin);
  await assert.rejects(() => providers.resolveModel(pin.model, 'video', pin.providerId, undefined, { mode: 'extend' }), ModelUnavailableError);
});

test('OPEND-7190: unsupported or unavailable catalogs block extension before uploading the source', async t => {
  const { state, signIn, providers } = await createCatalogFixture(t);
  state.mediaModels = [{ ...extensionModel, input_schema: undefined }];
  await signIn();
  const request = { model: 'opendesign:happywan', mode: 'video-extend', prompt: 'train', video: VALID_MP4_BUFFER };
  await assert.rejects(() => generateOpenDesignVideo(request), /video-extend/);
  for (const model of [request.model, 'alibaba/happywan/video-extend', undefined]) {
    await assert.rejects(() => providers.generateVideo({ ...request, model }), ModelUnavailableError);
  }
  state.mediaStatus = 503;
  clearOpenDesignCaches();
  await assert.rejects(() => providers.resolveModel(request.model, 'video', undefined, undefined, request), ModelUnavailableError);
  await assert.rejects(() => providers.generateVideo(request), /video-extend/);
  assert.ok(!state.requests.includes('POST /api/v1/media/uploads'));
  assert.deepEqual(state.videoTasks, []);
});

test('OPEND-7190: an expired catalog cannot authorize extension when refresh fails', async t => {
  const { state, signIn, providers } = await createCatalogFixture(t);
  state.mediaModels = [extensionModel];
  await signIn();
  const request = { model: 'opendesign:happywan', mode: 'video-extend', prompt: 'train', video: VALID_MP4_BUFFER };
  const resolve = (mode: string) => providers.resolveModel(request.model, 'video', undefined, undefined, { mode });
  await resolve(request.mode);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 16 * 60_000);
  state.mediaStatus = 503;
  await assert.rejects(resolve(request.mode), ModelUnavailableError);
  await assert.rejects(generateOpenDesignVideo(request), /video-extend/);
  assert.ok(!state.requests.includes('POST /api/v1/media/uploads'));
  assert.equal((await resolve('video-to-video')).model.id, request.model);
  state.mediaStatus = 200;
  assert.equal((await resolve(request.mode)).model.id, request.model);
});

test('OPEND-7190: only explicit video extension with catalog support sends the OpenDesign task type', async (context) => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(context);
  state.mediaModels = [extensionModel];
  await signIn();
  await assert.rejects(() => generateOpenDesignVideo({
    model: 'opendesign:happywan', mode: 'video-extend', prompt: 'train',
  }), /source video/);
  assert.deepEqual(state.requests, []);

  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Video extension' });
  const source = await studio.store.saveAssetBuffer(project.id, {
    buffer: VALID_MP4_BUFFER, filename: 'train.mp4', kind: 'video', category: 'video', role: 'clip',
  });
  const upstream: CanvasNode = {
    id: 'source', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Source', status: 'completed', outputAssets: [source] },
  };
  for (const [model, mode, resolution = '720p', supportsExtension = true] of [
    ['alibaba/happywan/video-extend', 'video-to-video', '720p', false],
    ['alibaba/happywan/video-extend', undefined, '720p', false],
    ['alibaba/happywan/video-extend', 'video-to-video'],
    ['alibaba/happywan/video-extend', undefined],
    ['alibaba/happywan/video-extend', 'video-extend', '480p'],
    ['opendesign:happywan', 'video-extend', '1080p'],
    ['opendesign:happywan', 'video-to-video'],
  ] as const) {
    state.mediaModels = supportsExtension ? [extensionModel] : [{ ...extensionModel, input_schema: undefined }];
    clearOpenDesignCaches();
    state.uploads.clear();
    state.videoTasks.length = 0;
    await studio.store.updateCanvas(project.id, canvas.id, {
      nodes: [upstream, {
        id: 'video', type: 'video', position: { x: 500, y: 0 },
        data: { nodeType: 'video', label: 'Train', status: 'idle', model, mode, prompt: 'train', aspectRatio: '16:9', resolution },
      }],
      edges: [{ id: 'clip', source: upstream.id, target: 'video', targetHandle: 'video' }],
    });
    await studio.executor.runNode(project.id, canvas.id, 'video');
    assert.deepEqual([...state.uploads.values()], [VALID_MP4_BUFFER.toString('base64')]);
    const [assetId] = state.uploads.keys();
    assert.deepEqual(state.videoTasks, [{
      model: 'happywan', prompt: 'train', videos: [{ asset_id: assetId, role: 'reference' }],
      duration: 5, resolution, generate_audio: false,
      ...(mode === 'video-extend' ? { omni_reference_task_type: 'extend', ratio: 'adaptive' } : { ratio: '16:9' }),
    }], `${model} / ${mode}`);
  }
});

test('OPEND-7114 / OPEND-7117: video roles from canvas through OpenDesign HTTP', async (t) => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels.push({ model: 'happywan', kind: 'video', capabilities: { max_input_images: 50 } });
  state.mediaModels.push({ model: 'single', kind: 'video', capabilities: { max_input_images: 1 } });
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { store, executor } = studio;
  const { project, canvas } = await store.createProject({ name: 'Video image roles' });
  const sampleImages = {
    person: makeValidPng(200, 10, 10),
    bridge: makeValidPng(10, 200, 10),
    scene: makeValidPng(10, 10, 200),
    actor: makeValidPng(200, 200, 10),
    one: makeValidPng(10, 200, 200),
    two: makeValidPng(200, 10, 200),
  };
  const saveImage = (name: 'person' | 'bridge') => store.saveAssetBuffer(project.id, {
    buffer: sampleImages[name], filename: `${name}.png`, kind: 'image', category: 'image',
  });
  const first = await saveImage('person');
  const second = await saveImage('bridge');
  await store.updateProject(project.id, {
    entities: [{ id: 'actor', name: 'Actor', kind: 'character', description: '', visualPrompt: '', refAssetPath: second.relativePath }],
  });
  const setup = async (model: string, mode: string, count = 2, locked = false) => {
    const sources: CanvasNode[] = [first, second].slice(0, count).map((asset, index) => ({
      id: asset.id, position: { x: 0, y: 300 * index }, type: 'image',
      data: { nodeType: 'image', label: asset.name, status: 'completed', outputAssets: [asset], prompt: 'source' },
    }));
    await store.updateCanvas(project.id, canvas.id, {
      nodes: [...sources, {
        id: 'video', type: 'video', position: { x: 500, y: 0 },
        data: { nodeType: 'video', status: 'idle', label: 'Video', model: `opendesign:${model}`, mode, prompt: 'walk' },
      }],
      edges: sources.map(({ id }) => ({ id: `edge-${id}`, source: id, target: 'video' })),
      consistencyLock: { locked, characterIds: locked ? ['actor'] : [] },
    });
    state.requests.length = 0;
    state.uploads.clear();
    state.videoTasks.length = 0;
  };
  const run = () => executor.runNode(project.id, canvas.id, 'video');
  await t.test('direct provider rejects distinct references even without a cached catalog', async () => {
    state.requests.length = 0;
    await assert.rejects(() => generateOpenDesignVideo({
      model: 'opendesign:happywan', prompt: 'walk', image: sampleImages.person,
      referenceImages: [sampleImages.person, sampleImages.bridge],
    }), /HappyWan.*首帧.*参考图/);
    assert.deepEqual(state.requests, []);
  });
  await t.test('single-image adapters keep one reference and reject multiple before submission', async (context) => {
    for (const [kind, field] of [['fal', 'image_url'], ['wavespeed', 'image'], ['local-video', 'input_reference']] as const) {
      const provider = { id: kind, name: kind, kind, enabled: true, apiKey: 'mock', notes: 'engine=sglang' };
      const model = { id: `${kind}:video` };
      context.mock.method(providers, 'resolveModel', async () => ({ provider, model }));
      const bodies: Record<string, string>[] = [];
      context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
        bodies.push(JSON.parse(String(options.body)));
        return new Response('{}', { status: 400 });
      });
      const request = { mode: 'reference-to-video', prompt: 'walk', referenceImages: [sampleImages.scene] };
      await assert.rejects(() => providers.generateVideo(request), /400/);
      assert.ok(bodies[0][field].includes(sampleImages.scene.toString('base64')));
      await assert.rejects(() => providers.generateVideo({
        ...request, referenceImages: [...request.referenceImages, sampleImages.actor],
        beforeDispatch: async () => assert.fail('invalid references must not mark the job as submitted'),
      }), { code: 'video_ref_single_image' });
      assert.equal(bodies.length, 1);
      context.mock.restoreAll();
    }
    for (const engine of ['comfyui', 'freevideo']) {
      const provider = { kind: 'local-video', notes: `engine=${engine}` };
      context.mock.method(providers, 'resolveModel', async () => ({ provider, model: { id: 'local/minimax-h3-ref2va' } }));
      context.mock.method(globalThis, 'fetch', () => assert.fail('must reject before uploading'));
      await assert.rejects(() => providers.generateVideo({
        mode: 'reference-to-video', prompt: 'walk', referenceImages: [sampleImages.one, sampleImages.two],
      }), { code: 'video_ref_single_image' });
      context.mock.restoreAll();
    }
  });
  await t.test('AtlasCloud reference mode never falls back to start and end URLs', async (context) => {
    const model = { id: 'test/atlas-multi-reference' };
    const provider = { kind: 'atlascloud', apiKey: 'mock' };
    context.mock.method(providers, 'resolveModel', async () => ({ provider, model }));
    const bodies: Record<string, string[]>[] = [];
    context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (options.method === 'POST') {
        bodies.push(JSON.parse(String(options.body)));
        return new Response('{}', { status: 400 });
      }
      return Response.json(url.endsWith('.json')
        ? { properties: { start_image_url: {}, end_image_url: {}, reference_images: {} } } : { data: [] });
    });
    await assert.rejects(() => providers.generateVideo({
      mode: 'reference_to_video', prompt: 'walk', referenceImages: [sampleImages.one, sampleImages.two],
    }), /400/);
    assert.equal(bodies[0].reference_images.length, 2);
    assert.equal(bodies[0].start_image_url, undefined);
    assert.equal(bodies[0].end_image_url, undefined);
  });
  for (const locked of [false, true]) {
    await t.test(`HappyWan rejects ${locked ? 'consistency' : 'upstream'} references locally`, async () => {
      await setup('happywan', 'image-to-video', locked ? 1 : 2, locked);
      await assert.rejects(run, (error) => {
        assert.ok(error instanceof NodeValidationError);
        assert.match(error.message, /HappyWan.*首帧.*参考图.*角色一致性.*Magi-2/);
        return true;
      });
      assert.deepEqual(state.requests, []);
    });
  }
  await t.test('workflow preflight catches planned images before generating upstream nodes', async () => {
    await setup('happywan', 'image-to-video');
    await assert.rejects(() => executor.runWorkflow(project.id, canvas.id, { all: true }), /HappyWan.*首帧.*参考图/);
    assert.deepEqual(state.requests, []);
  });
  await t.test('a single-image model rejects extra references before uploading', async () => {
    await providers.listModels({ providerId: 'opendesign-account', refresh: true });
    state.requests.length = 0;
    await assert.rejects(() => generateOpenDesignVideo({
      model: 'opendesign:single', prompt: 'walk', image: sampleImages.person,
      referenceImages: [sampleImages.actor],
    }), /single.*首帧.*参考图/);
    await assert.rejects(() => generateOpenDesignVideo({
      model: 'opendesign:single', prompt: 'walk', referenceImages: [sampleImages.one, sampleImages.two],
    }), /最多支持 1 张/);
    assert.deepEqual(state.requests, []);
  });
  await t.test('a catalog rejection leaves the guarded video node available for a corrected request', async () => {
    await setup('single', 'reference-to-video');
    const guardedRun = () => executor.runNode(project.id, canvas.id, 'video', {
      requiredProviderIds: { video: 'opendesign-account' }, idempotencyKey: 'guarded:video',
    });
    await assert.rejects(guardedRun, /最多支持 1 张/);
    assert.equal(state.uploads.size, 0);
    assert.equal(state.videoTasks.length, 0);
    await setup('single', 'reference-to-video', 1);
    assert.equal((await guardedRun()).job.status, 'completed');
    assert.equal(state.videoTasks.length, 1);
  });
  for (const [model, mode, expected] of [
    ['magi-2', 'reference-to-video', ['reference', 'reference']],
    ['happywan', 'image-to-video', ['first_frame']],
    ['magi-2', 'first-last-frame', ['first_frame', 'last_frame']],
    ['magi-2', 'text-to-video', []],
  ] as const) {
    await t.test(`${model} ${mode} submits only the intended inputs`, async () => {
      await setup(model, mode, expected.length || 2);
      const result = await run();
      assert.equal(result.job.status, 'completed', result.job.error);
      assert.equal(state.videoTasks.length, 1);
      assert.equal(state.videoTasks[0].model, model);
      assert.equal(state.uploads.size, expected.length);
      const images = state.videoTasks[0].images ?? [];
      assert.deepEqual(images.map((image) => image.role), expected);
      assert.deepEqual(
        images.map((image) => state.uploads.get(image.asset_id)),
        [sampleImages.person.toString('base64'), sampleImages.bridge.toString('base64')].slice(0, expected.length),
      );
    });
  }
});

test('OpenDesign rechecks consent after reference uploads and before each media submission', async t => {
  const { state, providers, signIn } = await createCatalogFixture(t);
  state.mediaModels.push(
    { model: 'picture', kind: 'image', capabilities: { edits: true } },
    { ...speechRows[0], model: 'voice' },
  );
  await signIn();
  const guard = {
    requiredProviderId: 'opendesign-account', prompt: 'test',
    beforeDispatch: async () => { throw new Error('stale revision'); },
  };
  await assert.rejects(providers.generateImage({
    ...guard, model: 'opendesign:picture', referenceImages: [makeValidPng(10, 10, 200)],
  }), /stale revision/);
  await assert.rejects(providers.generateVideo({
    ...guard, model: 'opendesign:magi-2', image: makeValidPng(200, 10, 10),
  }), /stale revision/);
  await assert.rejects(providers.generateAudio({ ...guard, model: 'opendesign:voice', voice: 'el1' }), /stale revision/);
  assert.equal(state.uploads.size, 2);
  assert.equal(state.requests.some(path => /^POST .*\/media\/(images|videos|audio)\//.test(path)), false);
});

test('normalizeOpenDesignRow retains unavailable media models with available=false and disabledReason', () => {
  const disabledByFlag = normalizeOpenDesignRow({
    model: 'nano-banana-3',
    kind: 'image',
    display_name: 'Nano Banana 3',
    enabled: false,
    disabled_reason: 'Requires Pro plan',
  });
  assert.ok(disabledByFlag);
  assert.equal(disabledByFlag.id, 'opendesign:nano-banana-3');
  assert.equal(disabledByFlag.modality, 'image');
  assert.equal(disabledByFlag.available, false);
  assert.equal(disabledByFlag.disabledReason, 'Requires Pro plan');
  assert.equal(isModelAvailable(disabledByFlag), false);

  const disabledByStatus = normalizeOpenDesignRow({
    model: 'seedream-5.5',
    kind: 'image',
    status: 'restricted',
    unavailable_reason: 'Plan upgrade needed',
  });
  assert.ok(disabledByStatus);
  assert.equal(disabledByStatus.available, false);
  assert.equal(disabledByStatus.disabledReason, 'Plan upgrade needed');

  const enabledRow = normalizeOpenDesignRow({
    model: 'magi-2',
    kind: 'video',
    display_name: 'Magi-2',
    enabled: true,
  });
  assert.ok(enabledRow);
  assert.equal(enabledRow.available, undefined);
  assert.equal(isModelAvailable(enabledRow), true);

  assert.equal(normalizeOpenDesignRow({ model: 'tripo-3.0', kind: '3d_generations' }), null);
});

test('Go catalog filters non-text Link models, prevents Magi-2 duplicates across refreshes, and passes through disabled flags', async (t) => {
  const { providers, state, signIn } = await createCatalogFixture(t);
  await signIn();

  const first = await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  assert.equal(first.warnings.length, 0);

  const byId = new Map(first.models.map((m) => [m.id, m]));
  assert.equal(first.models.filter((m) => m.id === 'opendesign:magi-2').length, 1);
  assert.equal(byId.get('opendesign:magi-2')?.modality, 'video');
  assert.equal(isModelAvailable(byId.get('opendesign:magi-2')), true);

  // Disabled media and text models are preserved with available: false.
  assert.equal(byId.get('opendesign:nano-banana-3')?.modality, 'image');
  assert.equal(byId.get('opendesign:nano-banana-3')?.available, false);
  assert.equal(byId.get('opendesign:nano-banana-3')?.disabledReason, 'Requires Pro plan');
  assert.equal(byId.get('opendesign:elevenlabs-v3')?.modality, 'audio');
  assert.equal(byId.get('opendesign:elevenlabs-v3')?.available, false);
  assert.equal(byId.get('opendesign:claude-opus-4.8')?.modality, 'text');
  assert.equal(byId.get('opendesign:claude-opus-4.8')?.available, false);
  assert.equal(byId.get('opendesign:claude-opus-4.8')?.isDefault, undefined);

  // Non-text Link entries never leak into text modality.
  assert.equal(byId.has('opendesign:happywan-lite'), false);
  assert.equal(byId.has('opendesign:nano-banana-3-lite'), false);

  // Agent-models CLI catalog only offers enabled text models (no disabled, status=restricted, or video/image models).
  state.linkModels.push({
    id: 'restricted-llm',
    name: 'Restricted LLM',
    enabled: true,
    status: 'restricted',
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  });
  clearOpenDesignCaches();
  const cliCatalog = await createLink().load('codex');
  assert.deepEqual(
    cliCatalog.models.map((m) => m.id),
    ['deepseek-v4.1-flash', 'glm-5.4'],
  );
  state.linkModels.pop();
  clearOpenDesignCaches();

  // Explicit modality=text query excludes Magi-2 even when Link omits architecture metadata.
  state.linkModels = [
    ...state.linkModels.filter((m) => m.id !== 'magi-2'),
    { id: 'magi-2', name: 'Magi-2', enabled: true },
  ];
  const textOnly = await providers.listModels({
    providerId: 'opendesign-account',
    modality: 'text',
    refresh: true,
  });
  assert.deepEqual(
    textOnly.map((m) => m.id).sort(),
    ['opendesign:claude-opus-4.8', 'opendesign:deepseek-v4.1-flash', 'opendesign:glm-5.4'],
  );

  // Repeated refresh does not duplicate Magi-2.
  const second = await providers.listModels({ providerId: 'opendesign-account', refresh: true });
  assert.equal(second.filter((m) => m.id === 'opendesign:magi-2').length, 1);
  assert.equal(second.length, 6);
});

test('routing and fallback skip unavailable models, reject explicit disabled requests, and recover from stale defaults', async (t) => {
  const { providers, state, signIn } = await createCatalogFixture(t);
  await signIn();

  // Auto-selection skips disabled claude-opus-4.8 even though it is listed first with default: true.
  const autoText = await providers.resolveModel(undefined, 'text');
  assert.equal(autoText.provider.kind, 'opendesign-account');
  assert.equal(autoText.model.id, 'opendesign:deepseek-v4.1-flash');

  // Explicit request for a disabled text or media model is rejected, even with mismatched providerId.
  await assert.rejects(
    () => providers.resolveModel('opendesign:claude-opus-4.8', 'text'),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:claude-opus-4.8',
  );
  await assert.rejects(
    () => providers.resolveModel('opendesign:nano-banana-3', 'image'),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:nano-banana-3',
  );
  await assert.rejects(
    () => providers.resolveModel('opendesign:nano-banana-3', 'image', 'atlascloud'),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:nano-banana-3',
  );

  // Cold-start text fallback ignores untyped media IDs like magi-2.
  state.linkModels = [
    { id: 'magi-2', name: 'Magi-2', enabled: true },
    { id: 'glm-5.4', name: 'GLM 5.4', enabled: true },
  ];
  clearOpenDesignCaches();
  const coldStartText = await providers.resolveModel(undefined, 'text');
  assert.equal(coldStartText.model.id, 'opendesign:glm-5.4');

  // Restore full Link models for remaining assertions.
  state.linkModels = [
    {
      id: 'claude-opus-4.8',
      name: 'Claude Opus 4.8',
      default: true,
      enabled: false,
      disabled_reason: 'Pro plan required',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      default: true,
      enabled: true,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
    {
      id: 'glm-5.4',
      name: 'GLM 5.4',
      enabled: true,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
  ];
  clearOpenDesignCaches();

  // Curated template mapping never matches a disabled OpenDesign model.
  const allOd = await providers.listModels({ providerId: 'opendesign-account' });
  assert.equal(
    matchOpenDesignModel('google/nano-banana-3/text-to-image', 'google/nano-banana-3/text-to-image', 'image', allOd),
    undefined,
  );
  await assert.rejects(
    () => providers.resolveModel('google/nano-banana-3/text-to-image', 'image'),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:nano-banana-3',
  );

  // Explicit request for an OpenDesign model under the wrong modality is rejected.
  await assert.rejects(
    () => providers.resolveModel('opendesign:glm-5.4', 'image'),
    /Invalid model modality/,
  );

  // When only disabled OpenDesign text models exist, explicit non-prefixed request returns ModelUnavailableError (not generic 500).
  state.linkModels = [
    {
      id: 'claude-opus-4.8',
      name: 'Claude Opus 4.8',
      enabled: false,
      disabled_reason: 'Pro plan required',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
  ];
  clearOpenDesignCaches();
  await assert.rejects(
    () => providers.resolveModel('claude-opus-4.8', 'text'),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:claude-opus-4.8',
  );

  // Restore full Link models for remaining assertions.
  state.linkModels = [
    {
      id: 'claude-opus-4.8',
      name: 'Claude Opus 4.8',
      default: true,
      enabled: false,
      disabled_reason: 'Pro plan required',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      default: true,
      enabled: true,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
    {
      id: 'glm-5.4',
      name: 'GLM 5.4',
      enabled: true,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
  ];
  clearOpenDesignCaches();

  // Stale saved default that later became disabled falls back cleanly on implicit generateText (with or without providerId).
  await providers.updateUserSettings({ defaultModels: { text: 'opendesign:claude-opus-4.8' } });
  const textResult = await providers.generateText({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(textResult.modelId, 'opendesign:deepseek-v4.1-flash');
  const pinnedFallback = await providers.generateText({
    providerId: 'opendesign-account',
    messages: [{ role: 'user', content: 'hi again' }],
  });
  assert.equal(pinnedFallback.modelId, 'opendesign:deepseek-v4.1-flash');
  assert.deepEqual(state.chatModelsCalled, ['deepseek-v4.1-flash', 'deepseek-v4.1-flash']);
});

test('signed-out OpenDesign media and disabled providers report missing credentials', async (t) => {
  const { providers, signOut } = await createCatalogFixture(t);
  await signOut();
  for (const generate of [generateOpenDesignImage, generateOpenDesignVideo, generateOpenDesignAudio]) {
    await assert.rejects(generate({ model: 'opendesign:test', prompt: 'test' }), {
      name: 'MissingProviderCredentialsError',
    });
  }
  const disabled = (await providers.listProviders()).map((p) => ({ ...p, enabled: false }));
  await writeFile(providers.configPath, JSON.stringify({ providers: disabled }));
  await assert.rejects(providers.resolveModel('opendesign:test', 'image'), MissingProviderCredentialsError);
  await assert.rejects(providers.resolveModel('opendesign:test', 'text'), MissingProviderCredentialsError);
});

test('missing runtimeKey and Link failures emit safe warnings while preserving media models and signed-out silence', async (t) => {
  const { providers, state, signIn, signOut } = await createCatalogFixture(t);

  // Signed out -> empty models, zero warnings.
  await signOut();
  const signedOut = await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  assert.deepEqual(signedOut.models, []);
  assert.deepEqual(signedOut.warnings, []);

  // Signed in without runtimeKey -> media models still load, missing_runtime_key warning emitted.
  await signIn({ withRuntimeKey: false });
  const missingKey = await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  assert.ok(missingKey.models.some((m) => m.id === 'opendesign:magi-2' && m.modality === 'video'));
  assert.equal(missingKey.models.filter((m) => m.modality === 'text').length, 0);
  assert.equal(missingKey.warnings.length, 1);
  assert.equal(missingKey.warnings[0].code, 'missing_runtime_key');

  // Signed in with runtimeKey, Link 503 -> media models preserved, sanitized text_catalog_failed warning emitted.
  await signIn({ withRuntimeKey: true });
  state.linkStatus = 503;
  const linkFailed = await providers.listModelsWithWarnings({ providerId: 'opendesign-account', refresh: true });
  assert.ok(linkFailed.models.some((m) => m.id === 'opendesign:magi-2'));
  assert.equal(linkFailed.warnings.length, 1);
  assert.equal(linkFailed.warnings[0].code, 'text_catalog_failed');
  assert.doesNotMatch(linkFailed.warnings[0].message, /private link diagnostic/);

  // Signed in with runtimeKey, media catalog 503 -> untyped Link entries fail closed and text-only query surfaces media_catalog_failed warning.
  state.linkStatus = 200;
  state.mediaStatus = 503;
  state.linkModels = [
    { id: 'magi-2', name: 'Magi-2', enabled: true },
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      enabled: true,
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    },
  ];
  clearOpenDesignCaches();
  const degradedText = await providers.listModelsWithWarnings({
    providerId: 'opendesign-account',
    modality: 'text',
    refresh: true,
  });
  assert.deepEqual(
    degradedText.models.map((m) => m.id),
    ['opendesign:deepseek-v4.1-flash'],
  );
  assert.ok(degradedText.warnings.some((w) => w.code === 'media_catalog_failed'));
});

test('Settings API rejects disabled default models and persists valid OpenDesign defaults', async (t) => {
  const { home, runtime, providers, signIn } = await createCatalogFixture(t);
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');

  // Persisted stale disabled image default must NOT deadlock updating the text default.
  await providers.updateUserSettings({ defaultModels: { image: 'opendesign:nano-banana-3' } });

  const badRes = await fetch(`${url}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultModels: { text: 'opendesign:claude-opus-4.8' } }),
  });
  assert.equal(badRes.status, 400);

  const wrongModalityRes = await fetch(`${url}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultModels: { image: 'opendesign:glm-5.4' } }),
  });
  assert.equal(wrongModalityRes.status, 400);

  const okRes = await fetch(`${url}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      defaultModels: { text: 'opendesign:glm-5.4', image: 'opendesign:nano-banana-3' },
    }),
  });
  assert.equal(okRes.status, 200);

  const reloaded = (await (await fetch(`${url}/api/settings`)).json()) as {
    settings: { defaultModels?: { text?: string } };
  };
  assert.equal(reloaded.settings.defaultModels?.text, 'opendesign:glm-5.4');
});

test('OPEND-7328: default model search stays within the requested output modality', async t => {
  const executablePath = process.env.CHROME_PATH;
  if (!executablePath || !existsSync('web/dist/index.html')) return t.skip('Requires npm run build and CHROME_PATH');
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.atlasModels = Array.from({ length: 204 }, (_, i) => ({ model: `example/chat-${i}`, type: 'llm' }));
  // Legacy Link rows without output metadata arrive in the text catalog.
  state.linkModels.push(
    { id: 'gpt-image-2', name: 'GPT Image 2' },
    { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' },
    { id: 'gemini-3-pro-image-preview', name: 'Gemini 3 Pro Image' },
  );
  await signIn();
  const { page, canvasUrl } = await startCatalogCanvas(runtime, home, providers, executablePath);
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(new URL('/settings/defaults', canvasUrl).href, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="default-model-text"][data-value*="deepseek"]');

  for (const [kind, query, id] of [
    ['text', 'GLM', 'glm-5.4'],
    ['image', 'opendesign:nano', 'nano-banana-3'],
    ['video', 'opendesign:MAGI', 'magi-2'],
    ['audio', 'opendesign:elevenlabs', 'elevenlabs-v3'],
  ]) {
    await page.click(`[data-testid="default-model-${kind}"]`);
    const options = `[data-testid^="default-model-${kind}-option-"]`;
    if (kind === 'text') {
      await page.waitForSelector(options);
      const rows = await page.$$eval(options, items => items.map(item => item.getAttribute('data-testid')));
      assert.deepEqual(rows.filter(id => id?.includes('image')), []);
      assert.equal(rows.length, 2);
      await page.click('[data-testid="default-model-text-unavailable"]');
      await page.waitForSelector('[data-testid="default-model-text-option-atlascloud:example/chat-203"][data-disabled]');
    }
    await page.waitForSelector('.otv-model-picker input:focus:placeholder-shown');
    await page.keyboard.type(query);
    const expected = `default-model-${kind}-option-opendesign-account:opendesign:${id}`;
    await page.waitForFunction((selector, target) => {
      const items = document.querySelectorAll(selector);
      return items.length === 1 && items[0].getAttribute('data-testid') === target;
    }, {}, options, expected);
    if (kind === 'text') {
      await page.click('.otv-model-picker .otv-search-wrap button');
      await page.keyboard.type('gpt-image');
      await page.waitForSelector('.otv-model-empty:not(:empty)');
      assert.equal((await page.$$(options)).length, 0);
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('.otv-model-picker', { hidden: true });
  }
});

test('headless browser verifies greyed-out disabled models, modality counts, default persistence across reload, and missing runtimeKey warning', async (t) => {
  const executablePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const captureDir = process.env.OPENTV_CAPTURE_DIR;
  if (!existsSync(executablePath) || !existsSync('web/dist/index.html')) {
    return t.skip('Requires npm run build and local Chrome');
  }

  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const browser = await runtime.launchBrowser({
    executablePath,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  const { url } = await studio.listen(0, '127.0.0.1');
  const page = await browser.newPage();
  await page.setViewport({ width: 1360, height: 860 });
  page.setDefaultTimeout(10_000);

  const capture = async (name: string) => {
    if (!captureDir) return;
    await mkdir(captureDir, { recursive: true });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.screenshot({ path: path.join(captureDir, `${name}.png`) });
  };

  // 1. Open Settings -> Model Providers (OpenDesign is selected by default).
  await page.goto(`${url}/settings/providers`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-model-id="opendesign:deepseek-v4.1-flash"]');
  await page.waitForSelector('[data-model-id="opendesign:claude-opus-4.8"][data-available="false"]');
  await page.waitForSelector('[data-model-id="opendesign:nano-banana-3"][data-available="false"]');

  // Verify Magi-2 appears once and disabled rows have disabled "Set default" buttons.
  const initialCheck = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>('.otv-sc-model-row'));
    const ids = rows.map((r) => r.dataset.modelId);
    const disabledOpusBtn = document.querySelector<HTMLButtonElement>(
      '[data-model-id="opendesign:claude-opus-4.8"] .otv-sc-default-btn',
    );
    const disabledImgBtn = document.querySelector<HTMLButtonElement>(
      '[data-model-id="opendesign:nano-banana-3"] .otv-sc-default-btn',
    );
    const counts = Array.from(document.querySelectorAll('.otv-sc-seg-count')).map((el) => el.textContent?.trim());
    return {
      ids,
      magiCount: ids.filter((id) => id === 'opendesign:magi-2').length,
      opusDisabled: Boolean(disabledOpusBtn?.disabled),
      imgDisabled: Boolean(disabledImgBtn?.disabled),
      counts,
    };
  });
  assert.equal(initialCheck.magiCount, 1);
  assert.equal(initialCheck.opusDisabled, true);
  assert.equal(initialCheck.imgDisabled, true);
  assert.deepEqual(initialCheck.counts, ['6', '3', '1', '1', '1']);
  await capture('01-providers-opendesign-all');

  // 2. Click "Sync models" twice and confirm Magi-2 is still not duplicated.
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        /同步模型|Sync models/.test(b.textContent ?? ''),
      );
      btn?.click();
    });
    await new Promise((r) => setTimeout(r, 250));
  }
  const magiAfterSync = await page.$$eval('[data-model-id="opendesign:magi-2"]', (els) => els.length);
  assert.equal(magiAfterSync, 1);

  // 3. Switch to "Text" tab -> Magi-2 must NOT appear; set GLM 5.4 as default.
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
      /文本|Text/.test(el.textContent ?? ''),
    );
    tab?.click();
  });
  await page.waitForFunction(() => !document.querySelector('[data-model-id="opendesign:magi-2"]'));
  await page.click('[data-model-id="opendesign:glm-5.4"] .otv-sc-default-btn');
  await page.waitForSelector('[data-model-id="opendesign:glm-5.4"] .otv-sc-default-btn[data-default="true"]');

  // 4. Open Settings -> Default Agent & Models, check dropdown options, change default, and verify persistence after reload.
  await page.click('[data-testid="settings-nav-defaults"]');
  await page.waitForSelector('[data-testid="default-model-text"][data-value="opendesign-account:opendesign:glm-5.4"]');
  await page.click('[data-testid="default-model-text"]');
  await page.waitForSelector('[data-testid="default-model-text-option-opendesign-account:opendesign:deepseek-v4.1-flash"]', {
    visible: true,
  });

  await page.click('[data-testid="default-model-text-unavailable"]');
  const dropdownState = await page.evaluate(() => {
    const opusOpt = document.querySelector<HTMLElement>(
      '[data-testid="default-model-text-option-opendesign-account:opendesign:claude-opus-4.8"]',
    );
    const magiOpt = document.querySelector<HTMLElement>(
      '[data-testid="default-model-text-option-opendesign-account:opendesign:magi-2"]',
    );
    return {
      opusPresent: Boolean(opusOpt),
      opusDisabled: Boolean(opusOpt?.hasAttribute('data-disabled') || opusOpt?.getAttribute('aria-disabled') === 'true'),
      magiPresent: Boolean(magiOpt),
    };
  });
  assert.equal(dropdownState.opusPresent, true);
  assert.equal(dropdownState.opusDisabled, true);
  assert.equal(dropdownState.magiPresent, false);
  await page.click('.otv-model-picker > .otv-model-provider');
  await capture('02-defaults-text-dropdown');

  // Switch default to DeepSeek V4.1 Flash and reload page to verify persistence.
  await page.click('[data-testid="default-model-text-option-opendesign-account:opendesign:deepseek-v4.1-flash"]');
  await page.waitForSelector('[data-testid="default-model-text"][data-value="opendesign-account:opendesign:deepseek-v4.1-flash"]');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="default-model-text"][data-value="opendesign-account:opendesign:deepseek-v4.1-flash"]');

  // 4b. A disabled saved default falls back to the available workspace default without replacing the saved preference.
  state.mediaModels.push(
    { model: 'workspace-image', kind: 'image', enabled: true },
    { model: 'workspace-speech', kind: 'audio_speech', enabled: true },
  );
  clearOpenDesignCaches();
  await providers.updateUserSettings({
    defaultModels: { text: 'opendesign:claude-opus-4.8', image: 'opendesign:nano-banana-3' },
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="default-model-text"][data-value="opendesign-account:opendesign:deepseek-v4.1-flash"]');
  await page.waitForSelector('[data-testid="default-model-video"][data-value="opendesign-account:opendesign:magi-2"]');
  await page.waitForSelector('[data-testid="default-model-image"][data-value="opendesign-account:opendesign:workspace-image"]');
  await page.waitForSelector('[data-testid="default-model-audio"][data-value="opendesign-account:opendesign:workspace-speech"]');
  assert.equal((await providers.getUserSettings()).defaultModels?.text, 'opendesign:claude-opus-4.8');

  // 5. Missing runtimeKey surfaces visible warning banner in Providers view without breaking media models.
  await signIn({ withRuntimeKey: false });
  await page.click('[data-testid="settings-nav-models"]');
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /同步模型|Sync models/.test(b.textContent ?? ''),
    );
    btn?.click();
  });
  await page.waitForSelector('[data-testid="provider-catalog-warning"]');
  await page.waitForSelector('[data-model-id="opendesign:magi-2"]');
  await capture('03-providers-missing-runtime-key-warning');
});

test('OPEND-7130: REST take switch restores the audio provider and reconciles both voices on disk', async t => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [...speechRows, { model: 'minimax-music', kind: 'audio_music' }];
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'),
    configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'),
    enableWatcher: false,
    writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { url } = await studio.listen(0, '127.0.0.1');
  const { project, canvas } = await studio.store.createProject({ name: 'REST take switch' });

  const eleven = 'opendesign:elevenlabs-v3';
  const byteplus = 'opendesign:byteplus-tts-2';
  const gemini = 'google/gemini-2.5-flash-tts';
  const { node: audioNode } = await studio.store.addNode(project.id, canvas.id, {
    type: 'audio',
    data: {
      label: 'VO',
      model: gemini,
      providerId: 'atlascloud',
      voiceId: 'Zephyr',
      speakerVoice: 'Zephyr',
      activeTakeIndex: 1,
      takeHistory: [
        { id: 'take-el', createdAt: '2026-01-01T00:00:00.000Z', modelId: eleven, providerId: 'opendesign-account', prompt: 'el' },
        { id: 'take-gemini', createdAt: '2026-01-01T00:00:01.000Z', modelId: gemini, providerId: 'atlascloud', prompt: 'gemini' },
        { id: 'take-bp', createdAt: '2026-01-01T00:00:02.000Z', modelId: byteplus, providerId: 'opendesign-account', prompt: 'bp' },
        { id: 'take-private', createdAt: '2026-01-01T00:00:03.000Z', modelId: gemini, providerId: 'byok', prompt: 'private' },
        { id: 'legacy-private', createdAt: '2026-01-01T00:00:04.000Z', modelId: gemini, prompt: 'private' },
        { id: 'music', createdAt: '2026-01-01T00:00:05.000Z', modelId: 'opendesign:minimax-music', providerId: 'opendesign-account', prompt: 'music',
          outputAssets: [{ id: 'score', name: 'score', relativePath: 'score.mp3', kind: 'audio', role: 'bgm', createdAt: new Date().toISOString() }] },
        { id: 'dialogue', createdAt: '2026-01-01T00:00:06.000Z', modelId: eleven, providerId: 'opendesign-account', prompt: 'el', voiceId: 'el2',
          outputAssets: [{ id: 'voice', name: 'voice', relativePath: 'voice.mp3', kind: 'audio', role: 'voiceover', createdAt: new Date().toISOString() }] },
      ],
    },
  });
  const { node: imageNode } = await studio.store.addNode(project.id, canvas.id, {
    type: 'image',
    data: {
      label: 'Shot',
      model: 'google/nano-banana-3/text-to-image',
      providerId: 'atlascloud',
      activeTakeIndex: 0,
      takeHistory: [
        { id: 'img-1', createdAt: new Date().toISOString(), prompt: 'one', modelId: 'google/nano-banana-3-lite/text-to-image', providerId: 'byok' },
      ],
    },
  });

  const canvasPath = path.join(project.rootDir, project.canvases.find(item => item.id === canvas.id)!.file);
  const postTake = async (nodeId: string, index: number) => {
    const res = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${nodeId}/takes/${index}`, {
      method: 'POST',
    });
    assert.equal(res.status, 200);
    const result = await res.json() as { node: CanvasNode; canvas: { nodes: CanvasNode[] } };
    const disk = JSON.parse(await readFile(canvasPath, 'utf8')) as { nodes: CanvasNode[] };
    assert.equal(result.node.data.activeTakeIndex, index);
    assert.deepEqual(result.canvas.nodes.find(node => node.id === nodeId), result.node);
    assert.deepEqual(disk.nodes.find(node => node.id === nodeId), result.node);
    return result.node.data;
  };
  const assertAudio = async (index: number, model: string, provider: string, voice?: string) => {
    const data = await postTake(audioNode.id, index);
    assert.deepEqual([data.model, data.providerId, data.voiceId, data.speakerVoice], [model, provider, voice, voice]);
  };
  await assertAudio(0, eleven, 'opendesign-account');
  await assertAudio(1, gemini, 'atlascloud');
  await assertAudio(3, gemini, 'byok');
  await assertAudio(4, gemini, 'byok');
  const score = await postTake(audioNode.id, 5);
  assert.deepEqual([score.mode, score.audioTrackKind, score.voiceId, score.speakerVoice], ['text-to-music', 'bgm', undefined, undefined]);
  const dialogue = await postTake(audioNode.id, 6);
  assert.deepEqual([dialogue.mode, dialogue.audioTrackKind, dialogue.voiceId, dialogue.speakerVoice], ['text-to-speech', 'voiceover', 'el2', 'el2']);
  await assertAudio(2, byteplus, 'opendesign-account');
  await assertAudio(0, eleven, 'opendesign-account');
  const imageData = await postTake(imageNode.id, 0);
  assert.equal(imageData.model, 'google/nano-banana-3/text-to-image');
  assert.equal(imageData.providerId, 'atlascloud');
  assert.equal(imageData.takeHistory?.[0]?.modelId, 'google/nano-banana-3-lite/text-to-image');
  assert.equal(imageData.takeHistory?.[0]?.providerId, 'byok');
});

test('OpenDesign family matching and capability pools honor requested sub-modality modes', async (t) => {
  const { providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [
    { model: 'nano-banana-3', kind: 'image', capabilities: {} },
    { model: 'happywan', kind: 'video', capabilities: { max_input_images: 1 } },
    { model: 'text-only-video', kind: 'video', capabilities: {} },
    { model: 'magi-2', kind: 'video', capabilities: { max_input_images: 2 } },
    { model: 'byteplus-tts-2', kind: 'audio_speech', capabilities: {} },
    { model: 'minimax-music', kind: 'audio_music', capabilities: {} },
  ];
  await signIn();
  const models = await providers.listModels({ providerId: 'opendesign-account' });
  const images = models.filter((m) => m.modality === 'image');
  const videos = models.filter((m) => m.modality === 'video');
  const musicOnly = models.filter((m) => m.id === 'opendesign:minimax-music');
  const ttsOnly = models.filter((m) => m.id === 'opendesign:byteplus-tts-2');
  const audioAll = models.filter((m) => m.modality === 'audio');

  // Strict sub-modality capability pools never fall back to an incompatible model.
  assert.equal(pickPreferredOpenDesignModel('image', images, { mode: 'image-to-image' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('image', images, { mode: 'i2i' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('image', images, { mode: 'image-upscale' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('video', videos, { mode: 'lip_sync' }), undefined);
  assert.equal(
    pickPreferredOpenDesignModel('video', videos.filter((m) => m.id === 'opendesign:happywan'), { mode: 'flf' }),
    undefined,
  );
  assert.equal(pickPreferredOpenDesignModel('audio', audioAll, { mode: 'bgm' })?.id, 'opendesign:minimax-music');
  assert.equal(pickPreferredOpenDesignModel('audio', ttsOnly, { mode: 'bgm' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('audio', musicOnly, { mode: 'voiceover' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('audio', musicOnly, { mode: 'text-to-speech' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('audio', musicOnly, { audioTrackKind: 'voiceover' }), undefined);
  assert.equal(pickPreferredOpenDesignModel('audio', musicOnly)?.id, 'opendesign:minimax-music');
  assert.equal(
    pickPreferredOpenDesignModel('video', videos.filter((m) => m.id === 'opendesign:happywan'), {
      mode: 'first-last-frame',
    }),
    undefined,
  );
  assert.equal(
    pickPreferredOpenDesignModel('video', videos.filter((m) => m.id === 'opendesign:text-only-video'), {
      mode: 'reference-to-video',
    }),
    undefined,
  );
  assert.equal(
    pickPreferredOpenDesignModel('video', videos, { mode: 'first-last-frame' })?.id,
    'opendesign:magi-2',
  );

  // Family matches obey the requested mode instead of bypassing capability checks.
  assert.equal(
    matchOpenDesignModel(
      'google/nano-banana-3/text-to-image',
      'google/nano-banana-3/text-to-image',
      'image',
      images,
      { mode: 'upscale' },
    ),
    undefined,
  );
  assert.equal(
    matchOpenDesignModel(
      'alibaba/happywan/text-to-video',
      'alibaba/happywan/text-to-video',
      'video',
      videos,
      { mode: 'video-extend' },
    ),
    undefined,
  );
  const lipsync = normalizeOpenDesignRow({ model: 'lipsync-v3', kind: 'video' });
  assert.ok(lipsync);
  assert.equal(
    matchOpenDesignModel('sync/lipsync-v3', 'sync/lipsync-v3', 'video', [lipsync], { mode: 'lipsync' })?.id,
    'opendesign:lipsync-v3',
  );

  await assert.rejects(
    () =>
      providers.resolveModel('google/nano-banana-3/text-to-image', 'image', undefined, undefined, {
        mode: 'upscale',
      }),
    ModelUnavailableError,
  );
  await assert.rejects(
    () =>
      providers.resolveModel('alibaba/happywan/text-to-video', 'video', undefined, undefined, {
        mode: 'video-extend',
      }),
    ModelUnavailableError,
  );
  // Exact / opendesign:-prefixed IDs must also reject incompatible requested modes.
  await assert.rejects(
    () =>
      providers.resolveModel('opendesign:nano-banana-3', 'image', undefined, undefined, {
        mode: 'upscale',
      }),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:nano-banana-3',
  );
  await assert.rejects(
    () =>
      providers.resolveModel('opendesign:happywan', 'video', undefined, undefined, {
        mode: 'video-extend',
      }),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:happywan',
  );
  await assert.rejects(
    () =>
      providers.resolveModel('opendesign:happywan', 'video', undefined, undefined, {
        mode: 'first-last-frame',
      }),
    (err: unknown) => err instanceof ModelUnavailableError && err.modelId === 'opendesign:happywan',
  );

  const imgBinding = await providers.resolveNodeModelBinding({
    nodeType: 'image',
    model: 'google/nano-banana-3/text-to-image',
    mode: 'upscale',
  });
  assert.notEqual(imgBinding.model, 'opendesign:nano-banana-3');
  const vidBinding = await providers.resolveNodeModelBinding({
    nodeType: 'video',
    model: 'alibaba/happywan/text-to-video',
    mode: 'video-extend',
  });
  assert.notEqual(vidBinding.model, 'opendesign:happywan');
  const flfBinding = await providers.resolveNodeModelBinding({
    nodeType: 'video',
    model: 'sand-ai/magi-2/image-to-video',
    mode: 'first-last-frame',
  });
  assert.equal(flfBinding.model, 'opendesign:magi-2');
  assert.equal(flfBinding.providerId, 'opendesign-account');
});

test('unusable explicit OpenDesign provider rejects instead of falling back to keyless AtlasCloud', async (t) => {
  const { providers, state, signIn, signOut } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'nano-banana-3', kind: 'image', capabilities: {} }];
  await signIn();

  await providers.upsertProvider({ id: 'opendesign-account', kind: 'opendesign-account', enabled: false });
  for (const model of ['google/nano-banana-3/text-to-image', undefined]) {
    await assert.rejects(
      () => providers.resolveModel(model, 'image', 'opendesign-account'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /OpenDesign is disabled/i.test(err.message),
    );
  }

  await providers.upsertProvider({ id: 'opendesign-account', kind: 'opendesign-account', enabled: true });
  await signOut();
  for (const model of ['google/nano-banana-3/text-to-image', undefined]) {
    await assert.rejects(
      () => providers.resolveModel(model, 'image', 'opendesign-account'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /not signed in/i.test(err.message),
    );
  }

  await providers.upsertProvider({ id: 'fal', kind: 'fal', enabled: true, apiKey: '' });
  await assert.rejects(
    () => providers.resolveModel('minimax/h3-developer/image-to-video', 'video', 'fal'),
    (err: unknown) =>
      err instanceof MissingProviderCredentialsError &&
      !/AtlasCloud API key is missing/i.test(err.message),
  );
});

test('TV-60: dynamic text-only images reject references in HTTP, MCP and workflow preflight', async t => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [
    { model: 'nano-banana-3', kind: 'image', enabled: true, capabilities: { max_input_images: 0 } },
    { model: 'reference-edit', kind: 'image', enabled: true, capabilities: { edits: true } },
  ];
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Catalog image input' });
  const source = await studio.store.saveAssetBuffer(project.id, {
    buffer: makeValidPng(10, 20, 30), filename: 'source.png', kind: 'image', category: 'image', role: 'reference',
  });
  const model = 'opendesign:nano-banana-3';
  const providerId = 'opendesign-account';
  const target: CanvasNode = {
    id: 'ref', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Ref', nodeType: 'image', status: 'idle', mode: 'text-to-image',
      model, providerId, prompt: 'red coat', inputAssets: [source] },
  };
  await studio.store.updateCanvas(project.id, canvas.id, { nodes: [target], edges: [] });
  const reason = 'image_reference_model_conflict';
  const url = `/api/projects/${project.id}/canvases/${canvas.id}/nodes/ref/run?wait=1`;
  const blocked = await studio.app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await blocked.json() as { reason: string }).reason, reason);
  assert.equal(blocked.status, 400);
  const mcp = await callOpenTvMcpTool('opentv_run_node', {
    projectId: project.id, canvasId: canvas.id, nodeId: target.id,
  }, { projectStore: studio.store, providers: studio.providers, executor: studio.executor, templateStore: studio.templateStore });
  assert.equal(mcp.structuredContent?.reason, reason);
  await assert.rejects(studio.executor.runWorkflow(project.id, canvas.id, { all: true }), { code: reason });
  assert.equal(studio.executor.listJobs(project.id).length, 0);
  await assert.rejects(providers.generateImage({ model, providerId, prompt: 'red coat', mode: 'text-to-image',
    referenceImages: [source.relativePath] }), { code: reason });
  const adapter = createWorkflowProviderAdapter(providers);
  await adapter.validateMediaBindings([target], undefined, new Map([['ref', { mode: 'text-to-image', hasReferenceImages: false }]]));
  const edit = { ...target, data: { ...target.data, model: 'opendesign:reference-edit', mode: 'image-to-image' } };
  await adapter.validateMediaBindings([edit], undefined, new Map([['ref', { mode: 'image-to-image', hasReferenceImages: true }]]));
  assert.ok(state.requests.some(request => request.startsWith('GET /api/v1/media/models')));
  assert.deepEqual(state.requests.filter(request => /^(POST|PUT) /.test(request)), []);
});

test('#223 preflights bare media catalog image IDs before upstream work', async t => {
  const { providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'text-only', kind: 'image', enabled: true, capabilities: { max_input_images: 0 } }];
  await signIn();
  const target: CanvasNode = {
    id: 'ref', type: 'image', position: { x: 0, y: 0 },
    data: { label: 'Ref', nodeType: 'image', status: 'idle', mode: 'text-to-image', model: 'text-only' },
  };
  const adapter = createWorkflowProviderAdapter(providers);
  await assert.rejects(adapter.validateMediaBindings([target], undefined,
    new Map([['ref', { mode: 'text-to-image', hasReferenceImages: true }]])), { code: 'image_reference_model_conflict' });
});

test('#223 resolves legacy Atlas presets to account editing capabilities before rejecting references', async t => {
  const { home, runtime, providers, state, signIn } = await createCatalogFixture(t);
  state.mediaModels = [{ model: 'nano-banana-3', kind: 'image', enabled: true, capabilities: { edits: true } }];
  await signIn();
  const studio = await createStudio({
    projectsDir: path.join(home, 'projects'), configPath: providers.configPath,
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
  });
  runtime.trackStudio(studio);
  const { project, canvas } = await studio.store.createProject({ name: 'Legacy image input' });
  const source = await studio.store.saveAssetBuffer(project.id, {
    buffer: makeValidPng(10, 20, 30), filename: 'source.png', kind: 'image', role: 'reference',
  });
  for (const model of ['google/nano-banana-3/text-to-image', 'nano-banana-3']) {
    const target: CanvasNode = {
      id: 'ref', type: 'image', position: { x: 0, y: 0 },
      data: { label: 'Ref', nodeType: 'image', status: 'idle', mode: 'text-to-image',
        model, providerId: 'atlascloud', prompt: 'red coat', inputAssets: [source] },
    };
    await studio.store.updateCanvas(project.id, canvas.id, { nodes: [target], edges: [] });
    const binding = await providers.resolveModel(model, 'image', 'atlascloud', undefined, { mode: 'text-to-image', hasReferenceImages: true });
    assert.equal(binding.model.id, 'opendesign:nano-banana-3');
    assert.equal(validateCanvasNodeInputs(canvas, target, { models: [binding.model] }), null);
    const before = state.uploads.size;
    await studio.executor.runNode(project.id, canvas.id, target.id);
    assert.equal(state.uploads.size, before + 1);
  }
});
