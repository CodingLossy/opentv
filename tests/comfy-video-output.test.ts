import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { operationFailure } from '../server/workflows/http-jobs.ts';
import { localDiagnostics } from '../server/providers/local-diagnostics.ts';
import { probeVideoNodes } from '../server/providers/local-video-preflight.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

async function submit(t: TestContext, info: unknown, engine = 'comfyui', spec = '',
  frames?: Buffer[], model = 'local/minimax-h3-fl2va', image?: Buffer) {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: spec };
  const sequence: string[] = [];
  const prompts: Graph[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    if (route === '/object_info') {
      sequence.push('probe');
      return info instanceof Response ? info : Response.json(info);
    }
    if (route === '/upload/image') {
      sequence.push('upload');
      return Response.json({ name: sequence.length + '.png' });
    }
    if (route === '/prompt') {
      sequence.push('prompt');
      prompts.push(JSON.parse(String(init.body)).prompt);
      return Response.json({ prompt_id: 'job' });
    }
    if (route === '/history/job') return Response.json({ job: {
      outputs: { 4: { images: [{ filename: 'clip.mp4', type: 'output' }] } },
    } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail('Unexpected route ' + route);
  });
  const result = await generateLocalVideo({
    notes: 'engine=' + engine, model, prompt: 'test', duration: 2, seed: 42,
    ...(model === 'local/minimax-h3-ref2va' ? { image, referenceImages: frames } :
      { image: frames?.[0], lastImage: frames?.[1] }),
    beforeDispatch: async () => { sequence.push('dispatch'); },
  });
  assert.deepEqual(result.outputs[0].buffer, VALID_MP4_BUFFER);
  assert.deepEqual(sequence, spec ? ['dispatch', 'prompt'] : ['probe', 'dispatch', ...(frames ?? []).map(() => 'upload'), 'prompt']);
  assert.equal(prompts.length, 1);
  return prompts[0];
}

const SaveVideo = { input: { required: { video: ['VIDEO'], format: ['COMFY_DYNAMICCOMBO_V3'] } } };
const CreateVideo = { input: { required: { images: ['IMAGE'], fps: ['FLOAT'] }, optional: { audio: ['AUDIO'] } } };
const h3 = { MiniMaxH3Loader: {}, MiniMaxH3Sampler: { output: ['IMAGE'] } };

const framesOnly = { FreeVideoGenerate: { output: ['IMAGE'] } };
const direct = { FreeVideoMiniMaxH3: { output: ['AUDIO', 'VIDEO'] } };
for (const listed of [true, false]) {
  test('prefers declared frame inputs with ' + (listed ? 'matching checkpoints' : 'free-text model fields'), async t => {
    const model = listed ? [['MiniMax-H3-FL2VA']] : ['STRING'];
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model, prompt: ['STRING'] } } },
      MiniMaxH3Loader: { input: { required: { model_name: model } } },
      MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { frames: ['INT'] }, optional: { first_frame: ['IMAGE'], last_frame: ['IMAGE'] } } },
    }, 'comfyui', '', [VALID_PNG_BUFFER, Buffer.from(VALID_PNG_BUFFER)]);
    assert.equal(graph[4].class_type, 'MiniMaxH3Sampler');
    assert.deepEqual(graph[4].inputs.first_frame, ['1', 0]);
    assert.deepEqual(graph[4].inputs.last_frame, ['2', 0]);
  });
}

test('keeps a legacy generator when no node advertises frame inputs', async t => {
  const graph = await submit(t, {
    LoadImage: {}, SaveVideo, ...direct,
    MiniMaxH3Generate: { output: ['VIDEO'] },
  }, 'freevideo', '', [VALID_PNG_BUFFER]);
  assert.equal(graph[2].class_type, 'FreeVideoMiniMaxH3');
  assert.deepEqual(graph[2].inputs.first_frame, ['1', 0]);
});

for (const engine of ['comfyui', 'freevideo']) {
  for (const sampler of [false, true]) {
    const generator = sampler ? 'MiniMaxH3Sampler' : 'FreeVideoGenerate';
    for (const slot of ['reference_image', 'first_frame']) {
      test(engine + ' reuses the Ref2VA image on ' + generator + ' with only ' + slot, async t => {
        const graph = await submit(t, {
          LoadImage: {}, SaveVideo, ...(sampler ? { MiniMaxH3Loader: {} } : {}),
          [generator]: { output: ['VIDEO'], input: { required: { [slot]: ['IMAGE'] } } },
        }, engine, '', [VALID_PNG_BUFFER], 'local/minimax-h3-ref2va', VALID_PNG_BUFFER);
        const nodes = Object.values(graph);
        assert.equal(nodes.filter(n => n.class_type === 'LoadImage').length, 1);
        const { inputs } = nodes.find(n => n.class_type === generator)!;
        assert.deepEqual(inputs[slot], ['1', 0]);
        const other = slot === 'first_frame' ? 'reference_image' : 'first_frame';
        assert.equal(Object.hasOwn(inputs, other), false);
      });
    }
  }

  test(engine + ' preserves both Ref2VA links when a later generator lists the model', async t => {
    const checkpoint = 'MiniMax-H3-Ref2VA';
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { optional: { reference_image: ['IMAGE'] } } },
      FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { required: {
        model: [[checkpoint]], first_frame: ['IMAGE'], reference_image: ['IMAGE'],
      } } },
    }, engine, '', [VALID_PNG_BUFFER], 'local/minimax-h3-ref2va', VALID_PNG_BUFFER);
    assert.equal(graph[2].class_type, 'FreeVideoMiniMaxH3');
    assert.equal(graph[2].inputs.model, checkpoint);
    assert.deepEqual(graph[2].inputs.first_frame, ['1', 0]);
    assert.deepEqual(graph[2].inputs.reference_image, ['1', 0]);
  });

  test(engine + ' requires separate image sockets for distinct Ref2VA inputs before upload', async t => {
    const calls: string[] = [];
    let slot: string;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(new URL(url).pathname);
      return Response.json({ LoadImage: {}, SaveVideo,
        FreeVideoGenerate: { output: ['VIDEO'], input: { optional: { [slot]: ['IMAGE'] } } } });
    });
    for (slot of ['reference_image', 'first_frame']) {
      await assert.rejects(generateLocalVideo({
        notes: 'engine=' + engine, model: 'local/minimax-h3-ref2va', prompt: 'test',
        image: VALID_PNG_BUFFER, referenceImages: [Buffer.from(VALID_PNG_BUFFER)],
        beforeDispatch: async () => { calls.push('dispatch'); },
      }, {}), slot === 'first_frame' ? /reference_image/ : /first_frame/);
      assert.deepEqual(calls.splice(0), ['/object_info']);
    }
  });

  test(engine + ' rejects a custom fallback without a model input before dispatch', async t => {
    const calls: string[] = [];
    let alternative: object;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(new URL(url).pathname);
      return Response.json({ ...framesOnly, SaveVideo, LoadImage: {}, FreeVideoMiniMaxH3: alternative });
    });
    for (const input of [undefined, { required: { prompt: ['STRING'] } }, { optional: { first_frame: ['IMAGE'] } }]) {
      alternative = { output: ['VIDEO'], input };
      await assert.rejects(generateLocalVideo({
        notes: 'engine=' + engine, model: 'custom-video', prompt: 'test', image: VALID_PNG_BUFFER,
        beforeDispatch: async () => { calls.push('dispatch'); },
      }, {}), /CreateVideo/);
      assert.deepEqual(calls.splice(0), ['/object_info']);
    }
  });

  for (const category of ['required', 'optional']) {
    test(engine + ' passes the custom ID through a fallback ' + category + ' STRING field', async t => {
      const graph = await submit(t, {
        ...framesOnly, SaveVideo, FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { [category]: { model: ['STRING'] } } },
      }, engine, '', undefined, 'custom-video');
      assert.equal(graph[1].class_type, 'FreeVideoMiniMaxH3');
      assert.equal(graph[1].inputs.model, 'custom-video');
    });
  }

  test(engine + ' keeps a working custom model over an alternative with only frame metadata', async t => {
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] } } },
      FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { optional: { first_frame: ['IMAGE'] } } },
    }, engine, '', [VALID_PNG_BUFFER], 'custom-video');
    assert.equal(graph[2].class_type, 'FreeVideoGenerate');
    assert.equal(graph[2].inputs.model, 'custom-video');
  });

  test(engine + ' still accepts a lone legacy generator without model metadata', async t => {
    const graph = await submit(t, { ...direct, SaveVideo }, engine, '', undefined, 'custom-video');
    assert.equal(graph[1].class_type, 'FreeVideoMiniMaxH3');
    assert.equal(graph[1].inputs.model, 'custom-video');
  });

  for (const reversed of [false, true]) {
    const order = reversed ? 'reversed' : 'original';
    const ordered = (a: object, b: object) => reversed ? { ...b, ...a } : { ...a, ...b };
    const widget = { FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { required: { steps: ['INT'] } } } };
    const sampler = { MiniMaxH3Sampler: { output: ['VIDEO'] } };

    test(engine + ' preserves the first custom model failure in ' + order + ' order', async t => {
      const calls: string[] = [];
      let catalog: object;
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        calls.push(new URL(url).pathname);
        return Response.json(catalog);
      });
      for (const [nodes, error] of [
        [framesOnly, /CreateVideo/], [widget, /FreeVideoMiniMaxH3/],
        [ordered(framesOnly, widget), reversed ? /FreeVideoMiniMaxH3/ : /CreateVideo/],
      ] as const) {
        for (const required of [{}, { model_name: ['STRING'] }, { model_name: [['minimax-h3-fl2va']] }]) {
          const pair = { ...sampler, MiniMaxH3Loader: { input: { required } } };
          catalog = { LoadImage: {}, SaveVideo, ...ordered(nodes, pair) };
          await assert.rejects(generateLocalVideo({
            notes: 'engine=' + engine, model: 'custom-video', prompt: 'test', image: VALID_PNG_BUFFER,
            beforeDispatch: async () => { calls.push('dispatch'); },
          }, {}), error);
          assert.deepEqual(calls.splice(0), ['/object_info']);
        }
      }
    });

    test(engine + ' accepts a confirmed custom checkpoint after failures in ' + order + ' order', async t => {
      const graph = await submit(t, {
        LoadImage: {}, SaveVideo, ...ordered(framesOnly, widget),
        MiniMaxH3Loader: { input: { required: { model_name: [['minimax-h3-fl2va', 'custom-video']] } } },
        MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { first_frame: ['IMAGE'] } } },
      }, engine, '', [VALID_PNG_BUFFER], 'custom-video');
      assert.equal(graph[2].inputs.model_name, 'custom-video');
      assert.deepEqual(graph[3].inputs.model, ['2', 0]);
      assert.deepEqual(graph[3].inputs.first_frame, ['1', 0]);
    });

    for (const slots of [['first_frame'], ['first_frame', 'last_frame'], ['reference_image']]) {
      const checkpoint = slots[0] === 'reference_image' ? 'minimax-h3-ref2va' : 'minimax-h3-fl2va';
      const optional = Object.fromEntries(slots.map(name => [name, ['IMAGE']]));
      const unknown = { FreeVideoGenerate: { output: ['VIDEO'], input: { optional } } };
      const text = { FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { optional: { ...optional, model: ['STRING'] } } } };
      const pair = { ...sampler, MiniMaxH3Loader: { input: { required: { model_name: [[checkpoint]] } } } };
      for (const [nodes, expected, scenario] of [
        [ordered(unknown, pair), 'FreeVideoGenerate', 'declared images'],
        [ordered(unknown, text), 'FreeVideoMiniMaxH3', 'explicit model'],
        [{ ...ordered(unknown, text), ...pair }, 'FreeVideoMiniMaxH3', 'explicit model with sampler'],
      ] as const) {
        test([engine, 'prefers', scenario, order, ...slots].join(' '), async t => {
          const graph = await submit(t, { LoadImage: {}, SaveVideo, ...nodes }, engine, '',
            slots.map(() => Buffer.from(VALID_PNG_BUFFER)), 'local/' + checkpoint);
          const generator = graph[slots.length + 1];
          assert.equal(generator.class_type, expected);
          assert.equal(generator.inputs.model, 'local/' + checkpoint);
          for (const [index, name] of slots.entries()) {
            assert.deepEqual(generator.inputs[name], [String(index + 1), 0]);
            assert.equal(graph[index + 1].inputs.image, (index + 3) + '.png');
          }
        });
      }
    }
  }

  for (const listed of [false, true]) {
    test(engine + ' submits the selected custom model with a ' + (listed ? 'matching' : 'built-in-only') + ' loader', async t => {
      const options = ['minimax-h3-fl2va', 'minimax-h3-ref2va'];
      if (listed) options.push('custom-video');
      const graph = await submit(t, {
        SaveVideo,
        FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] } } },
        MiniMaxH3Loader: { input: { required: { model_name: [options] } } },
        MiniMaxH3Sampler: { output: ['VIDEO'] },
      }, engine, '', undefined, 'custom-video');
      assert.equal(graph[1].class_type, listed ? 'MiniMaxH3Loader' : 'FreeVideoGenerate');
      assert.equal(graph[1].inputs[listed ? 'model_name' : 'model'], 'custom-video');
    });
  }

  test(engine + ' keeps a custom model when a sampler declares frames but its loader has no checkpoint list', async t => {
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] } } },
      MiniMaxH3Loader: { input: { required: { model_name: ['STRING'] } } },
      MiniMaxH3Sampler: { output: ['VIDEO'], input: { optional: { first_frame: ['IMAGE'] } } },
    }, engine, '', [VALID_PNG_BUFFER], 'custom-video');
    assert.equal(graph[2].inputs.model, 'custom-video');
    assert.deepEqual(graph[2].inputs.first_frame, ['1', 0]);
  });

  for (const slots of [['first_frame'], ['first_frame', 'last_frame'], ['reference_image']]) {
    test(engine + ' keeps declared ' + slots.join(' and ') + ' ahead of a sampler with no image slots', async t => {
      const variant = slots[0] === 'reference_image' ? 'ref2va' : 'fl2va';
      const model = 'local/minimax-h3-' + variant;
      const optional = Object.fromEntries(slots.map(name => [name, ['IMAGE']]));
      const graph = await submit(t, {
        LoadImage: {}, SaveVideo,
        FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] }, optional } },
        MiniMaxH3Loader: { input: { required: { model_name: [['minimax-h3-' + variant]] } } },
        MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { model: ['MODEL'] } } },
      }, engine, '', slots.map(() => Buffer.from(VALID_PNG_BUFFER)), model);
      const generator = graph[slots.length + 1];
      assert.equal(generator.class_type, 'FreeVideoGenerate');
      assert.equal(generator.inputs.model, model);
      for (const [index, name] of slots.entries()) {
        assert.deepEqual(generator.inputs[name], [String(index + 1), 0]);
        assert.equal(graph[index + 1].inputs.image, (index + 3) + '.png');
      }
    });
  }

  test(engine + ' keeps both frames when a matching sampler only takes the first', async t => {
    const first = { first_frame: ['IMAGE'] };
    const info = {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: {
        required: { model: ['STRING'], ...first }, optional: { last_frame: ['IMAGE'] },
      } },
      MiniMaxH3Loader: { input: { required: { model_name: [['MiniMax-H3-FL2VA']] } } },
      MiniMaxH3Sampler: { output: ['VIDEO'], input: { optional: first } },
    };
    const graph = await submit(t, info, engine, '', [VALID_PNG_BUFFER, Buffer.from(VALID_PNG_BUFFER)]);
    assert.equal(graph[3].class_type, 'FreeVideoGenerate');
    assert.deepEqual(graph[3].inputs.first_frame, ['1', 0]);
    assert.deepEqual(graph[3].inputs.last_frame, ['2', 0]);
  });
}

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' skips a generator whose required steps widget is missing from the graph', async t => {
    const model = [['MiniMax-H3-FL2VA']];
    const required = { model, first_frame: ['IMAGE'], num_frames: ['INT'] };
    const steps = ['INT', { default: 20 }];
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { ...required, steps } } },
      FreeVideoMiniMaxH3: { output: ['VIDEO'], input: { required, optional: { steps } } },
    }, engine, '', [VALID_PNG_BUFFER]);
    assert.equal(graph[2].class_type, 'FreeVideoMiniMaxH3');
    assert.deepEqual(graph[2].inputs.first_frame, ['1', 0]);
    assert.equal(graph[2].inputs.num_frames, 48);
  });
}

for (const node of ['MiniMaxH3Loader', 'MiniMaxH3Sampler']) {
  test(node + ' with an extra required input cannot win on checkpoint alone', async t => {
    const loader = { model_name: [['MiniMax-H3-FL2VA']], ...(node === 'MiniMaxH3Loader' && { precision: ['STRING'] }) };
    const sampler = { frames: ['INT'], ...(node === 'MiniMaxH3Sampler' && { steps: ['INT'] }) };
    const graph = await submit(t, {
      SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] } } },
      MiniMaxH3Loader: { input: { required: loader } },
      MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: sampler } },
    });
    assert.equal(graph[1].class_type, 'FreeVideoGenerate');
  });
}

test('a missing required conditioning input stops the shot before dispatch or upload', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json({
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { first_frame: ['IMAGE'], conditioning: ['CONDITIONING'] } } },
    });
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local/minimax-h3-fl2va', prompt: 'test', image: VALID_PNG_BUFFER,
    beforeDispatch: async () => { calls.push('dispatch'); },
  }, {}), { code: 'local_video_invalid_request' });
  assert.deepEqual(calls, ['/object_info']);
});

test('a text-only shot skips a generator that requires a frame', async t => {
  const node = { output: ['VIDEO'], input: { required: { first_frame: ['IMAGE'] } } };
  const graph = await submit(t, { FreeVideoGenerate: node, ...direct, SaveVideo });
  assert.equal(graph[1].class_type, 'FreeVideoMiniMaxH3');
});

test('a reference with no compatible image input stops before dispatch or upload', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json({
      FreeVideoGenerate: { output: ['VIDEO'], input: { optional: { reference_image: ['STRING'] } } },
      LoadImage: {}, SaveVideo,
    });
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=freevideo', model: 'local/minimax-h3-ref2va', prompt: 'test', referenceImages: [VALID_PNG_BUFFER],
    beforeDispatch: async () => { calls.push('dispatch'); },
  }, {}), /reference_image/);
  assert.deepEqual(calls, ['/object_info']);
  assert.equal(await probeVideoNodes('http://localhost:8188', {}, new AbortController().signal), undefined);
});

for (const engine of ['comfyui', 'freevideo']) {
  for (const directFirst of [false, true]) {
    test(engine + ' uses the native video output with the direct generator listed ' + (directFirst ? 'first' : 'last'), async t => {
      const nodes = directFirst ? { ...direct, ...framesOnly } : { ...framesOnly, ...direct };
      const graph = await submit(t, { ...nodes, SaveVideo }, engine);
      assert.equal(graph[1].class_type, 'FreeVideoMiniMaxH3');
      assert.deepEqual(graph[2].inputs.video, ['1', 1]);
      assert.equal(await probeVideoNodes('http://localhost:8188', {}, new AbortController().signal), undefined);
    });
  }
}

test('keeps the first usable generator when both can save video', async t => {
  const graph = await submit(t, { ...framesOnly, ...direct, CreateVideo, SaveVideo });
  assert.equal(graph[1].class_type, 'FreeVideoGenerate');
  assert.equal(graph[2].class_type, 'CreateVideo');
});

test('uses the standard H3 pair when only its loader offers the requested checkpoint', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['IMAGE'], input: { required: { model: [['MiniMax-H3-Ref2VA']] } } },
    ...h3, MiniMaxH3Loader: { input: { required: { model_name: [['MiniMax-H3-FL2VA']] } } },
    CreateVideo, SaveVideo,
  });
  assert.equal(graph[1].class_type, 'MiniMaxH3Loader');
  assert.equal(graph[1].inputs.model_name, 'MiniMax-H3-FL2VA');
  assert.deepEqual(graph[3].inputs.images, ['2', 0]);
});

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' prefers a listed checkpoint to an unlisted default', async t => {
    const id = 'MiniMax-H3-FL2VA/model.safetensors';
    const graph = await submit(t, {
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: [['custom']] } } },
      MiniMaxH3Generate: { output: ['AUDIO', 'VIDEO'], input: { required: { model: ['COMBO', { options: [id] }] } } },
      SaveVideo,
    }, engine);
    assert.equal(graph[1].class_type, 'MiniMaxH3Generate');
    assert.equal(graph[1].inputs.model, id);
    assert.deepEqual(graph[2].inputs.video, ['1', 1]);
  });
}

test('a generator without a model list does not hide a matching standard loader', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['VIDEO'] },
    MiniMaxH3Loader: { input: { required: { model_name: [['MiniMax-H3-FL2VA']] } } },
    MiniMaxH3Sampler: { output: ['AUDIO', 'VIDEO'] }, SaveVideo,
  }, 'freevideo');
  assert.equal(graph[1].inputs.model_name, 'MiniMax-H3-FL2VA');
  assert.deepEqual(graph[3].inputs.video, ['2', 1]);
});

test('a generator with a free-text model defers to a confirmed checkpoint', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: ['STRING'] } } },
    MiniMaxH3Generate: { output: ['VIDEO'], input: { optional: { model: [['MiniMax-H3-FL2VA']] } } },
    SaveVideo,
  });
  assert.equal(graph[1].class_type, 'MiniMaxH3Generate');
  assert.equal(graph[1].inputs.model, 'MiniMax-H3-FL2VA');
});

test('ambiguous generator choices do not hide a matching standard loader', async t => {
  const choices = ['MiniMax-H3-FL2VA-4bit', 'MiniMax-H3-FL2VA-8bit'];
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: [choices] } } },
    MiniMaxH3Loader: { input: { required: { model_name: [['MiniMax-H3-FL2VA']] } } },
    MiniMaxH3Sampler: { output: ['VIDEO'] }, SaveVideo,
  });
  assert.equal(graph[1].inputs.model_name, 'MiniMax-H3-FL2VA');
  assert.deepEqual(graph[3].inputs.video, ['2', 0]);
});

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' uses a text model input when the first dropdown excludes the requested alias', async t => {
    const model = engine === 'comfyui' ? [['other']] : ['COMBO', { options: ['other'] }];
    const optional = { first_frame: ['IMAGE'], last_frame: ['IMAGE'] };
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model }, optional } },
      MiniMaxH3Generate: { output: ['VIDEO'], input: { required: { model: ['STRING'] }, optional } },
    }, engine, '', [VALID_PNG_BUFFER, Buffer.from(VALID_PNG_BUFFER)]);
    assert.equal(graph[3].class_type, 'MiniMaxH3Generate');
    assert.equal(graph[3].inputs.model, 'local/minimax-h3-fl2va');
    assert.deepEqual(graph[3].inputs.first_frame, ['1', 0]);
    assert.deepEqual(graph[3].inputs.last_frame, ['2', 0]);
  });
}

test('preserves the original alias fallback when no generator confirms the model', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['VIDEO'], input: { required: { model: [['custom']] } } },
    MiniMaxH3Generate: { output: ['VIDEO'], input: { required: { model: [['MiniMax-H3-Ref2VA']] } } },
    SaveVideo,
  });
  assert.equal(graph[1].class_type, 'FreeVideoGenerate');
  assert.equal(graph[1].inputs.model, 'local/minimax-h3-fl2va');
});

test('an unlisted alternative checkpoint cannot override a missing model or converter before upload', async t => {
  const info = {
    FreeVideoGenerate: { output: ['IMAGE'], input: { required: { model: [['MiniMax-H3-Ref2VA']] } } },
    MiniMaxH3Generate: { output: ['VIDEO'], input: { required: { model: [['custom']] } } },
    SaveVideo, LoadImage: {},
  };
  let catalog: object = { ...info, CreateVideo };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json(catalog);
  });
  const run = () => generateLocalVideo({
    notes: 'engine=comfyui', model: 'local/minimax-h3-fl2va', prompt: 'test', image: VALID_PNG_BUFFER,
    beforeDispatch: async () => { calls.push('dispatch'); },
  }, {});
  await assert.rejects(run(), /FL2VA/);
  assert.deepEqual(calls, ['/object_info']);
  catalog = info;
  await assert.rejects(run(), /CreateVideo/);
  assert.deepEqual(calls, ['/object_info', '/object_info']);
});

test('keeps the original warning when no other generator has a usable output', async t => {
  const info = { ...framesOnly, MiniMaxH3Generate: { output: ['LATENT'] }, SaveVideo };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(info));
  const warning = await probeVideoNodes('http://localhost:8188', {}, new AbortController().signal);
  assert.deepEqual(warning?.missingVideoNodes, ['CreateVideo']);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const engine of ['comfyui', 'freevideo']) {
  test(engine + ' connects the sampler to the matching loader output before saving video', async t => {
    const graph = await submit(t, {
      LoadImage: {}, SaveVideo,
      MiniMaxH3Loader: { output: ['CLIP', 'H3_MODEL'] },
      MiniMaxH3Sampler: { output: ['AUDIO', 'VIDEO'], input: {
        required: { model: ['MODEL, H3_MODEL'], first_frame: ['IMAGE'] },
      } },
    }, engine, '', [VALID_PNG_BUFFER]);
    assert.deepEqual(graph[3].inputs.model, ['2', 1]);
    assert.deepEqual(graph[3].inputs.first_frame, ['1', 0]);
    assert.deepEqual(graph[4].inputs.video, ['3', 1]);
  });
}

function matchType(template_id: string, allowed_types: string) {
  return ['COMFY_MATCHTYPE_V3', { template: { template_id, allowed_types } }];
}

test('V3 frame inputs accept images and skip a mask-only generator', async t => {
  const generator = (first: string) => ({ output: ['VIDEO'], input: {
    required: { first_frame: matchType('first', first) }, optional: { last_frame: matchType('last', '*') },
  } });
  const graph = await submit(t, {
    LoadImage: {}, SaveVideo,
    FreeVideoGenerate: generator('MASK'), MiniMaxH3Generate: generator('MASK, IMAGE'),
  }, 'freevideo', '', [VALID_PNG_BUFFER, Buffer.from(VALID_PNG_BUFFER)]);
  assert.equal(graph[3].class_type, 'MiniMaxH3Generate');
  assert.deepEqual(graph[3].inputs.first_frame, ['1', 0]);
  assert.deepEqual(graph[3].inputs.last_frame, ['2', 0]);
});

test('a V3 sampler model restriction selects the matching loader output', async t => {
  const graph = await submit(t, {
    SaveVideo, MiniMaxH3Loader: { output: ['CLIP', 'H3_MODEL'] },
    MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { model: matchType('model', 'H3_MODEL') } } },
  });
  assert.deepEqual(graph[2].inputs.model, ['1', 1]);
});

test('a listed checkpoint cannot displace a working generator when the loader and sampler disagree', async t => {
  const graph = await submit(t, {
    ...direct, SaveVideo,
    MiniMaxH3Loader: { output: ['CLIP'], input: { required: { model_name: [['MiniMax-H3-FL2VA']] } } },
    MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { model: ['H3_MODEL'] } } },
  });
  assert.equal(graph[1].class_type, 'FreeVideoMiniMaxH3');
});

test('incompatible loader outputs stop the shot before dispatch or upload', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json({
      LoadImage: {}, SaveVideo,
      MiniMaxH3Loader: { output: ['CLIP', 'VAE'] },
      MiniMaxH3Sampler: { output: ['VIDEO'], input: { required: { model: ['H3_MODEL'], first_frame: ['IMAGE'] } } },
    });
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local/minimax-h3-fl2va', prompt: 'test', image: VALID_PNG_BUFFER,
    beforeDispatch: async () => { calls.push('dispatch'); },
  }, {}), { code: 'local_video_invalid_request' });
  assert.deepEqual(calls, ['/object_info']);
});

test('ComfyUI turns sampler frames into a video before passing them to native SaveVideo', async t => {
  const graph = await submit(t, { ...h3, CreateVideo, SaveVideo });
  assert.equal(graph[1].class_type, 'MiniMaxH3Loader');
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
  assert.deepEqual(graph[2].inputs.model, ['1', 0]);
  assert.equal(graph[2].inputs.frames, 48);
  assert.deepEqual(graph[3], { class_type: 'CreateVideo', inputs: { images: ['2', 0], fps: 24 } });
  assert.deepEqual(graph[4], { class_type: 'SaveVideo', inputs: {
    video: ['3', 0], filename_prefix: 'opentv_h3', format: 'mp4', 'format.codec': 'h264',
  } });
});

test('FreeVideo connects the declared frame and audio slots and keeps the generator frame rate', async t => {
  const graph = await submit(t, {
    FreeVideoMiniMaxH3: { output: ['AUDIO', 'IMAGE'] }, CreateVideo, SaveVideo,
  }, 'freevideo');
  assert.equal(graph[1].inputs.num_frames, 48);
  assert.equal(graph[1].inputs.seed, 42);
  assert.equal(graph[1].inputs.prompt, 'test');
  assert.deepEqual(graph[2], { class_type: 'CreateVideo', inputs: {
    images: ['1', 1], fps: graph[1].inputs.fps, audio: ['1', 0],
  } });
  assert.deepEqual(graph[3].inputs.video, ['2', 0]);
});

test('a native VIDEO output goes straight to SaveVideo with the older flat codec input', async t => {
  const graph = await submit(t, {
    FreeVideoGenerate: { output: ['IMAGE', 'VIDEO'] },
    SaveVideo: { input: { required: { video: ['VIDEO'], format: [['auto', 'mp4']], codec: [['auto', 'h264']] } } },
  }, 'freevideo');
  assert.equal(Object.keys(graph).length, 2);
  assert.deepEqual(graph[2], { class_type: 'SaveVideo', inputs: {
    video: ['1', 1], filename_prefix: 'opentv_h3', format: 'mp4', codec: 'h264',
  } });
});

test('uses VHS when native SaveVideo cannot take frames and CreateVideo is unavailable', async t => {
  const graph = await submit(t, { ...h3, SaveVideo, VHS_VideoCombine: {} });
  assert.deepEqual(graph[3], { class_type: 'VHS_VideoCombine', inputs: {
    images: ['2', 0], frame_rate: 24, filename_prefix: 'opentv_h3', format: 'video/h264-mp4',
    loop_count: 0, pingpong: false, save_output: true,
  } });
});

test('a custom SaveVideo that takes images keeps the legacy frame inputs', async t => {
  const graph = await submit(t, { ...h3, CreateVideo, SaveVideo: { input: { required: { images: ['IMAGE'] } } } });
  assert.deepEqual(graph[3], { class_type: 'SaveVideo', inputs: {
    images: ['2', 0], frame_rate: 24, filename_prefix: 'opentv_h3', format: 'video/h264-mp4',
  } });
});

test('unavailable node discovery cancels the body and keeps the legacy frame workflow', async t => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const graph = await submit(t, new Response(body, { status: 404 }));
  assert.equal(cancelled, true);
  assert.equal(graph[3].class_type, 'VHS_VideoCombine');
  assert.deepEqual(graph[3].inputs.images, ['2', 0]);
});

test('an array of node schemas is not a ComfyUI catalog', async t => {
  const graph = await submit(t, [SaveVideo, CreateVideo]);
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
  assert.equal(graph[3].class_type, 'VHS_VideoCombine');
});

test('a response without node schemas keeps the legacy workflow', async t => {
  const graph = await submit(t, {});
  assert.equal(graph[2].class_type, 'MiniMaxH3Sampler');
});

test('custom workflows skip built-in video discovery', async t => {
  const spec = { 1: { class_type: 'CustomVideo', inputs: { prompt: '{{PROMPT}}' } } };
  const graph = await submit(t, { SaveVideo }, 'comfyui', JSON.stringify(spec));
  assert.deepEqual(graph, { 1: { class_type: 'CustomVideo', inputs: { prompt: 'test' } } });
});

for (const [engine, info, missing] of [
  ['comfyui', { MiniMaxH3Sampler: h3.MiniMaxH3Sampler, CreateVideo, SaveVideo }, 'loader'],
  ['comfyui', { MiniMaxH3Loader: {}, CreateVideo, SaveVideo }, 'sampler'],
  ['comfyui', { ...h3, SaveVideo }, 'converter'],
  ['comfyui', h3, 'saver'],
  ['freevideo', { FreeVideoGenerate: { output: ['VIDEO'] }, VHS_VideoCombine: {} }, 'native saver'],
  ['freevideo', { FreeVideoGenerate: { output: ['VIDEO'] } }, 'saver for video-only output'],
] as const) {
  test(engine + ' rejects a missing ' + missing + ' before dispatch or reference uploads', async t => {
    const runtime = t.mock.property(process, 'env');
    runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const route = new URL(url).pathname;
      calls.push(init.method + ' ' + route);
      return Response.json(route === '/object_info' ? { ...info, LoadImage: {} } : { name: 'uploaded.png' });
    });
    await assert.rejects(generateLocalVideo({
      notes: 'engine=' + engine, model: 'local/minimax-h3-fl2va', prompt: 'test',
      image: VALID_PNG_BUFFER, lastImage: VALID_PNG_BUFFER, referenceImages: [VALID_PNG_BUFFER],
      beforeDispatch: async () => { calls.push('dispatch'); },
    }), error => {
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_endpoint_unsupported' });
      assert.deepEqual(localDiagnostics(engine, error, true), {
        local_engine: engine, local_failure_source: 'endpoint_unsupported', local_missing_resource: 'node',
      });
      if (missing === 'converter') assert.match(String(error), /CreateVideo/);
      if (engine === 'freevideo') assert.match(String(error), /SaveVideo/);
      if (missing === 'loader') assert.match(String(error), /MiniMaxH3Loader/);
      if (missing === 'sampler') assert.match(String(error), /MiniMaxH3Sampler/);
      return true;
    });
    assert.deepEqual(calls, ['GET /object_info']);
  });
}

test('a generator without visual output is invalid even when the saver is missing', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const calls: string[] = [];
  const generator = { FreeVideoGenerate: { output: ['AUDIO', 'LATENT'] } };
  let info: Record<string, unknown>;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json(info);
  });
  for (const saver of [{}, { SaveVideo }]) {
    info = { ...generator, ...saver };
    await assert.rejects(generateLocalVideo({
      notes: 'engine=freevideo', model: 'local/minimax-h3-fl2va', prompt: 'test',
      beforeDispatch: async () => { calls.push('dispatch'); },
    }), error => {
      assert.deepEqual(operationFailure(error), { status: 400, code: 'local_video_invalid_request' });
      assert.deepEqual(localDiagnostics('freevideo', error, true), {
        local_engine: 'freevideo', local_failure_source: 'invalid_request',
      });
      assert.doesNotMatch(String(error), /SaveVideo/);
      return true;
    });
  }
  assert.deepEqual(calls, ['/object_info', '/object_info']);
});

test('cancellation at dispatch reaches the upload signal and stops before the prompt', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const controller = new AbortController();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json({ ...h3, LoadImage: {}, CreateVideo, SaveVideo });
    init.signal?.throwIfAborted();
    assert.fail('unexpected request after cancellation');
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', image: VALID_PNG_BUFFER,
    signal: controller.signal, beforeDispatch: async () => { calls.push('dispatch'); controller.abort(); },
  }), error => error === controller.signal.reason);
  assert.deepEqual(calls, ['/object_info', 'dispatch', '/upload/image']);
});

test('a cancelled video probe never consumes the dispatch guard or falls back to a submission', async t => {
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const controller = new AbortController();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url).pathname);
    controller.abort();
    throw controller.signal.reason;
  });
  await assert.rejects(generateLocalVideo({
    notes: 'engine=comfyui', model: 'local-h3', prompt: 'test', signal: controller.signal,
    beforeDispatch: async () => { calls.push('dispatch'); },
  }), { name: 'AbortError' });
  assert.deepEqual(calls, ['/object_info']);
});

test('missing H3 nodes and a missing converter leave the MCP key reusable after repair', async t => {
  const root = await mkdtemp(join(tmpdir(), 'comfy-saver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = t.mock.property(process, 'env');
  runtime.env = { ...runtime.env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, OPENTV_HOME: root,
    OPENTV_TELEMETRY: '0', OPENTV_LOCAL_H3_WORKFLOW: '' };
  const providerId = 'local-minimax-h3';
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ providers: [{
    id: providerId, name: 'Local', kind: 'local-video', enabled: true, notes: 'engine=comfyui',
    baseUrl: 'http://127.0.0.1:8188',
  }] }));
  const deps = createDefaultMcpDeps({ projectsRoot: root, configPath, transport: 'stdio' });
  const { project, canvas } = await deps.projectStore.createProject({ name: 'Retry' });
  const input = await deps.projectStore.saveAssetBuffer(project.id, {
    filename: 'input.png', role: 'first_frame', buffer: VALID_PNG_BUFFER,
  });
  const { node } = await deps.projectStore.addNode(project.id, canvas.id, { type: 'video', data: {
    providerId, model: 'local/minimax-h3-fl2va', mode: 'image-to-video', inputAssets: [input], prompt: 'Rain',
  } });
  const calls: string[] = [];
  let registry: Record<string, unknown> = { LoadImage: {}, CreateVideo, SaveVideo };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/object_info') return Response.json(registry);
    if (route === '/upload/image') return Response.json({ name: 'frame.png' });
    if (route === '/prompt') return Response.json({ prompt_id: 'job' });
    if (route === '/history/job') return Response.json({ job: { outputs: { 4: { images: [{ filename: 'out.mp4' }] } } } });
    if (route === '/view') return new Response(new Uint8Array(VALID_MP4_BUFFER));
    assert.fail(route);
  });
  const run = () => callOpenTvMcpTool('opentv_run_node', {
    projectId: project.id, canvasId: canvas.id, nodeId: node.id, idempotencyKey: 'retry',
  }, deps);
  assert.equal((await run()).isError, true);
  assert.deepEqual(calls, ['/object_info']);
  registry = { ...h3, LoadImage: {}, SaveVideo };
  assert.equal((await run()).isError, true);
  assert.deepEqual(calls, ['/object_info', '/object_info']);
  registry = { ...h3, LoadImage: {}, CreateVideo, SaveVideo };
  const result = await run();
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.equal((await run()).isError, true);
  assert.equal(calls.filter(route => route === '/object_info').length, 3);
  assert.equal(calls.filter(route => route === '/prompt').length, 1);
  assert.equal(calls.at(-1), '/view');
});
