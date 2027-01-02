import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProviderService } from '../server/providers/store.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { isolateLocalWorkflows } from './helpers/local-workflows.ts';

const SaveVideo = { input: { required: { video: ['VIDEO'] } } };
const shared = { first_frame: ['IMAGE'], reference_image: ['IMAGE'] };
const builtIn = 'local/minimax-h3-ref2va';
const aliases = ['local-h3-ref', 'local/h3-ref2va'];
const generator = (required: object) => ({ output: ['VIDEO'], input: { required } });

async function fixture(t: TestContext, engine: string, nodes: object, customIds: string[] = [],
  rejectGenerator?: string) {
  isolateLocalWorkflows(t);
  const dir = await mkdtemp(join(tmpdir(), 'shared-ref2va-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = join(dir, 'frame.png');
  await writeFile(image, makeValidPng());
  const providerId = 'local-minimax-h3';
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({
    id: providerId, name: 'Test', kind: 'local-video', enabled: true,
    baseUrl: 'http://localhost:8188', notes: 'engine=' + engine,
    customModels: customIds.map(id => ({ id, name: id, displayName: id, modality: 'video', providerId,
      providerKind: 'local-video', categories: [], costTier: 'standard' })),
  });
  const calls: string[] = [];
  const prompts: Record<string, { class_type: string; inputs: Record<string, unknown> }>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json({ LoadImage: {}, SaveVideo, ...nodes });
    if (route === '/upload/image') return Response.json({ name: 'frame.png' });
    if (route === '/prompt') {
      const prompt = JSON.parse(String(init.body)).prompt as typeof prompts[number];
      prompts.push(prompt);
      if (Object.values(prompt).some(node => node.class_type === rejectGenerator &&
        ('first_frame' in node.inputs || 'reference_image' in node.inputs))) {
        return Response.json({ error: { message: 'Undeclared image input' } }, { status: 400 });
      }
      return Response.json({ prompt_id: 'job' });
    }
    if (route === '/history/job') return Response.json({ job: { outputs: { save: { videos: [{ filename: 'clip.mp4' }] } } } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail('Unexpected route ' + route);
  });
  const run = (model: string) => service.generateVideo({
    model, providerId, mode: 'image-to-video', prompt: 'test', image, referenceImages: [image],
    beforeDispatch: async () => { calls.push('dispatch'); },
  });
  return { run, calls, prompts };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const [excluded, fallback] of [
    [[['MiniMax-H3-FL2VA']], { model: ['STRING'] }],
    [['COMBO', { options: ['other'] }], {}],
  ] as const) {
    const field = 'model' in fallback ? 'free-text' : 'default';
    test(engine + ' keeps a compatible ' + field + ' checkpoint after a single-input Ref2VA mismatch', async t => {
      const { run, calls, prompts } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: excluded }),
        FreeVideoMiniMaxH3: generator({ ...shared, ...fallback }),
      });
      const result = await run('local-h3-ref');
      assert.equal(result.modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }

  test(engine + ' stops before upload when the only shared-image dropdown excludes Ref2VA', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: generator({ reference_image: ['IMAGE'], model: [['other']] }),
    });
    await assert.rejects(run(builtIn), { code: 'local_video_engine_not_ready' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const id of aliases) {
    test(engine + ' requires both sockets for a registered ' + id + ' model', async t => {
      const { run, calls } = await fixture(t, engine, {
        FreeVideoGenerate: generator({ first_frame: ['IMAGE'], model: ['STRING'] }),
      }, [id]);
      await assert.rejects(run(id), /reference_image/);
      assert.deepEqual(calls, ['/object_info']);
    });
  }
}

for (const engine of ['comfyui', 'freevideo']) {
  const checkpoint = 'MiniMax-H3-Ref2VA';
  const model = [[checkpoint]];
  const promptOnly = generator({ model, prompt: ['STRING'] });

  for (const sampler of [false, true]) {
    const name = sampler ? 'MiniMaxH3Sampler' : 'FreeVideoGenerate';
    test(engine + ' rejects a matching prompt-only ' + name + ' before upload', async t => {
      const nodes = sampler ? {
        MiniMaxH3Loader: { input: { required: { model_name: model } } },
        MiniMaxH3Sampler: generator({ model: ['H3_MODEL'], prompt: ['STRING'] }),
      } : { FreeVideoGenerate: promptOnly };
      const { run, calls } = await fixture(t, engine, nodes, [], name);
      await assert.rejects(run(builtIn), { code: 'local_video_invalid_request' });
      assert.deepEqual(calls, ['/object_info']);
    });
  }

  test(engine + ' rejects a matching generator with an optional prompt before upload', async t => {
    const { run, calls } = await fixture(t, engine, {
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model }, optional: { prompt: ['STRING'] } } },
    }, [], 'FreeVideoGenerate');
    await assert.rejects(run(builtIn), { code: 'local_video_invalid_request' });
    assert.deepEqual(calls, ['/object_info']);
  });

  for (const reversed of [false, true]) {
    test(engine + ' selects an image-capable alternative to a matching prompt-only generator' +
      (reversed ? ' (reversed)' : ''), async t => {
      const incompatible = { FreeVideoGenerate: promptOnly };
      const compatible = { FreeVideoMiniMaxH3: generator({ first_frame: ['IMAGE'], model: ['STRING'] }) };
      const nodes = reversed ? { ...compatible, ...incompatible } : { ...incompatible, ...compatible };
      const { run, calls, prompts } = await fixture(t, engine, nodes, [], 'FreeVideoGenerate');
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.equal(node.inputs.model, builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.equal(Object.hasOwn(node.inputs, 'reference_image'), false);
    });
  }

  for (const input of [undefined, { required: { model } }]) {
    test(engine + ' preserves a legacy catalog ' + (input ? 'with only a checkpoint' : 'without inputs'), async t => {
      const { run, calls, prompts } = await fixture(t, engine, {
        FreeVideoGenerate: { output: ['VIDEO'], input },
      });
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoGenerate');
      assert.ok(node);
      assert.equal(node.inputs.model, input ? checkpoint : builtIn);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }

  const entries: [string, object][] = [
    ['MiniMaxH3Generate', generator({ ...shared, model: [['other']] })],
    ['FreeVideoGenerate', promptOnly],
    ['FreeVideoMiniMaxH3', generator(shared)],
  ];
  const orderings = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ];
  for (const order of orderings) {
    const label = order.map(i => entries[i][0]).join(' -> ');
    test(engine + ' selects default image-capable generator over excluded checkpoint (' + label + ')', async t => {
      const nodes = Object.fromEntries(order.map(i => entries[i]));
      const { run, calls, prompts } = await fixture(t, engine, nodes, [], 'FreeVideoGenerate');
      assert.equal((await run(builtIn)).modelId, builtIn);
      assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image', '/prompt', '/history/job', '/view']);
      const node = Object.values(prompts[0]).find(n => n.class_type === 'FreeVideoMiniMaxH3');
      assert.ok(node);
      assert.deepEqual(node.inputs.first_frame, ['1', 0]);
      assert.deepEqual(node.inputs.reference_image, ['1', 0]);
    });
  }
}
