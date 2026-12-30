import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { listCompatibleModels } from '../server/providers/compatible.ts';
import { compatibleImageSpec } from '../shared/ark-image.ts';
import { isModelAvailable, modelMatchesMediaMode, openDesignModelSupportsRequest } from '../shared/model-capabilities.ts';
import type { ModelDescriptor, ModelModality } from '../shared/types.ts';

const relay = { providerId: 'relay', baseUrl: 'https://relay.invalid/v1' };
const ark = { providerId: 'volcengine-ark', baseUrl: 'https://ark.example.invalid/v3' };
const image = 'doubao-seedream-5-0-flash-260915';
const video = 'doubao-seedance-2-5-flash-261115';

function manual(id: string, modality: ModelModality, extra: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id, name: id, displayName: id, modality, categories: [], costTier: 'standard',
    providerId: 'old', providerKind: 'openai-compatible', ...extra,
  };
}

test('manual text limits respect advertised bounds unless defaultParams overrides output', () => {
  const rows = readCompatibleCatalog([{ id: 'chat', context_length: 32000, max_completion_tokens: 8000 }]);
  const resolve = (maxTokens: number, defaultParams?: ModelDescriptor['defaultParams']) => {
    const customModels = [manual('chat', 'text', {
      defaultParams, compatible: { source: 'manual', protocol: 'chat-completions',
        declared: { contextWindow: 64000, maxTokens, maxTokensField: 'max_tokens' } },
    })];
    const caps = compatibleCatalog({ ...relay, customModels }, rows)[0].compatible!.declared;
    return [caps.contextWindow, caps.maxTokens, caps.maxTokensField];
  };
  assert.deepEqual(resolve(12000), [32000, 8000, 'max_completion_tokens']);
  assert.deepEqual(resolve(6000), [32000, 6000, 'max_tokens']);
  assert.deepEqual(resolve(6000, { max_tokens: 10000 }), [32000, 10000, 'max_tokens']);
});

test('output metadata takes precedence over names and inputs across all four modalities', () => {
  const models = compatibleCatalog(relay, readCompatibleCatalog([
    { id: 'image-chat', modality: ' TEXT ', type: 'video' },
    { id: 'visual', architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
    { id: 'clip', type: 'Video', capabilities: { first_frame: true, max_reference_images: 3, protocol: 'openai-videos' } },
    { id: 'track', modality: 'audio', task: 'music' },
    { id: 'vision', input_modalities: ['image'], output_modalities: ['text'] },
  ]));
  assert.deepEqual(models.map(m => m.modality), ['text', 'image', 'video', 'audio', 'text']);
  assert.ok(models.every(m => m.compatible?.source === 'catalog'));
  assert.deepEqual(models.map(isModelAvailable), [true, true, true, false, true]);
  const clip = models[2];
  assert.equal(clip.compatible?.declared.protocol, 'openai-videos');
  assert.equal(clip.compatible?.declared.supportsFirstFrame, true);
  assert.equal(clip.compatible?.declared.maxInputImages, 3);
  assert.equal(clip.compatible?.protocol, 'openai-videos');
  assert.equal(clip.capabilities?.maxInputImages, 3);
  assert.equal(models[3].compatible?.declared.audioTask, 'music');
});

test('unrecognized types stay usable as text and only fallback rows need confirmation', () => {
  const models = compatibleCatalog(relay, readCompatibleCatalog([
    null, {}, { id: 123 }, { id: ' ' }, { id: '  studio-v2 ' },
    { id: 'beta', type: {}, modality: 'unknown', capabilities: { max_reference_images: -1 } },
    { id: 'known', type: 'llm' }, { id: 'gpt-4o' },
  ]));
  assert.deepEqual(models.map(m => m.id), ['studio-v2', 'beta', 'known', 'gpt-4o']);
  assert.deepEqual(models.map(m => m.compatible?.source), ['fallback', 'fallback', 'catalog', 'name']);
  assert.ok(models.every(m => isModelAvailable(m) && m.modality === 'text' && m.categories.includes('LLM')));
  assert.equal(models[1].compatible?.declared.maxInputImages, undefined);
});

test('manual overrides keep ordering and aliases, but a disable in any source wins', () => {
  const customModels = [
    manual('clip', 'text', { available: true, aliases: ['studio'] }),
    manual('off', 'image', { available: false }), manual('local', 'text'),
  ];
  const models = compatibleCatalog({ ...relay, customModels }, readCompatibleCatalog([
    { id: 'off', enabled: true }, { id: 'clip', type: 'video' }, { id: 'clip', disabled: true },
    { id: 'other', available: false },
  ]));
  assert.deepEqual(models.map(m => m.id), ['clip', 'off', 'local', 'other']);
  assert.deepEqual(models.map(isModelAvailable), [false, false, true, false]);
  assert.equal(models[0].modality, 'text');
  assert.equal(models[0].compatible?.source, 'manual');
  assert.deepEqual(models[0].aliases, ['studio']);
  assert.ok(models.every(m => m.providerId === relay.providerId));
});

test('a hand-written image model without declared metadata keeps the channel usable without granting edits', () => {
  const legacy = manual('custom-image', 'image');
  Object.assign(legacy, { compatible: { source: 'manual', protocol: 'openai-images-edit' } });
  const rows = readCompatibleCatalog([{ id: 'custom-image', protocol: 'openai-images-edit' }, { id: 'gpt-image-2' }]);
  const [custom, known] = compatibleCatalog({ ...relay, customModels: [legacy] }, rows);
  assert.equal(isModelAvailable(custom), true);
  assert.deepEqual(custom.supportedModes, ['text-to-image']);
  assert.equal(custom.compatible?.protocol, 'images');
  assert.equal(known.capabilities?.supportsImageEdits, true);
});

test('the same image declaration cannot bypass either the relay sender or the Ark profile', () => {
  const rows = readCompatibleCatalog([{ id: image, type: 'image', capabilities: { image_edits: true, max_input_images: 99 } }]);
  const [native] = compatibleCatalog(ark, rows);
  assert.equal(native.capabilities?.maxInputImages, 10);
  assert.equal(native.capabilities?.supportsImageEdits, true);
  assert.match(compatibleImageSpec(ark.providerId, ark.baseUrl, native, {}, 11).error!, /10/);
  const [proxy] = compatibleCatalog({ ...relay, customModels: [native] }, rows);
  assert.equal(proxy.compatible?.protocol, 'images');
  assert.equal(proxy.compatible?.declared.supportsImageEdits, true);
  assert.deepEqual(proxy.supportedModes, ['text-to-image']);
  assert.equal(proxy.capabilities?.supportsImageEdits, false);
  assert.equal(proxy.capabilities?.maxInputImages, 0);
  assert.equal(modelMatchesMediaMode(proxy, 'image', 'edit'), false);
  assert.equal(openDesignModelSupportsRequest(proxy, 'image', { mode: 'upscale', allowUnadvertisedImageModes: true }), false);
  assert.ok(compatibleImageSpec(relay.providerId, relay.baseUrl, proxy, {}, 1).error);
  const [limited] = compatibleCatalog({ ...ark, customModels: [manual(image, 'image', { capabilities: { maxInputImages: 2 } })] }, rows);
  assert.equal(limited.capabilities?.maxInputImages, 2);
  const [disabled] = compatibleCatalog({ ...ark, customModels: [native] },
    readCompatibleCatalog([{ id: image, capabilities: { edits: false } }]));
  assert.equal(modelMatchesMediaMode(disabled, 'image', 'image-to-image'), false);
});

test('manual and gateway video capabilities only narrow the actual Ark sender modes', () => {
  const rows = readCompatibleCatalog([{ id: video, modality: 'video', capabilities: { input_reference: false } }]);
  const customModels = [manual(video, 'video', {
    supportedModes: ['image-to-video', 'first-last-frame', 'text-to-video', 'video-to-video'], supportsFirstLastFrame: true,
  })];
  const [native] = compatibleCatalog({ ...ark, customModels }, rows);
  assert.deepEqual(native.supportedModes, ['text-to-video']);
  assert.equal(native.supportsFirstLastFrame, false);
  const [proxy] = compatibleCatalog({ ...relay, customModels }, rows);
  assert.equal(isModelAvailable(proxy), false);
  assert.deepEqual(proxy.supportedModes, []);
  assert.equal(modelMatchesMediaMode(proxy, 'video', 'text-to-video'), false);
  const [legacy] = compatibleCatalog(ark, readCompatibleCatalog([
    { id: 'seedance-1-0-pro-t2v-1', capabilities: { first_frame: true, audio_output: true } },
  ]));
  assert.deepEqual(legacy.supportedModes, ['text-to-video']);
  assert.equal(legacy.supportsAudioOutput, false);
});

test('task names cannot grant TTS to music, effects, transcription or unknown speech models', () => {
  const rows = readCompatibleCatalog([
    { id: 'tts-1', supported_modes: ['tts'] }, { id: 'studio-music' }, { id: 'studio-sfx' }, { id: 'whisper-1' },
    { id: 'voice', type: 'tts', supported_modes: ['tts'] }, { id: 'tts-1-hd', type: 'transcription' },
  ]);
  const models = compatibleCatalog(relay, rows);
  assert.ok(models.every(m => m.modality === 'audio'));
  assert.deepEqual(models.map(isModelAvailable), [true, false, false, false, false, false]);
  assert.ok(compatibleCatalog(ark, rows).every(m => !isModelAvailable(m)));
});

test('edit-only output metadata cannot fall back to text-to-image on a generation-only sender', () => {
  const [entry] = compatibleCatalog(relay, readCompatibleCatalog([{ id: 'custom', type: 'image-to-image' }]));
  assert.equal(entry.modality, 'image');
  assert.equal(isModelAvailable(entry), false);
  assert.deepEqual(entry.supportedModes, []);
});

test('a generic image limit alone never opts a video model into ordered references', () => {
  const rows = compatibleCatalog(relay, readCompatibleCatalog([
    { id: 'limit', type: 'video', capabilities: { max_input_images: 4 } },
    { id: 'first', type: 'video', capabilities: { input_reference: true, max_input_images: 1, max_reference_images: 0 } },
    { id: 'refs', type: 'video', capabilities: { max_input_images: 5, max_reference_images: 2 } },
    { id: 'mode', type: 'video', capabilities: { supported_modes: ['reference-to-video'], max_input_images: 3 } },
    { id: 'flag', type: 'video', capabilities: { reference_images: true } },
    { id: 'disabled', type: 'video', capabilities: { max_reference_images: 3, reference_images: false } },
  ]));
  assert.deepEqual(rows.map(m => m.supportsReferenceImages), [false, false, true, true, true, false]);
  assert.deepEqual(rows.map(m => m.capabilities?.maxInputImages), [0, 1, 2, 3, 1, 0]);
  assert.deepEqual(rows[1].supportedModes, ['text-to-video', 'image-to-video']);
  assert.deepEqual(rows[3].supportedModes, ['reference-to-video']);
});

test('saving resolved video descriptors preserves unknown audio on Videos and Agnes', () => {
  const agnes = { providerId: 'agnes', baseUrl: 'https://api.agnes-ai.cn/v1' };
  for (const [channel, id] of [[relay, 'clip'], [agnes, 'agnes-video-2.5']] as const) {
    const rows = readCompatibleCatalog([{ id, type: 'video' }]);
    const [resolved] = compatibleCatalog(channel, rows);
    assert.equal(resolved.compatible?.audioControl, 'unknown');
    assert.equal(resolved.supportsAudioOutput, false);
    const [saved] = compatibleCatalog({ ...channel, customModels: [{ ...resolved }] }, rows);
    assert.equal(saved.compatible?.audioControl, 'unknown');
    assert.equal(saved.compatible?.declared.supportsAudioOutput, undefined);
  }
});

test('manual and catalog audio declarations override a derived false but respect explicit denials', () => {
  const id = 'clip';
  const [resolved] = compatibleCatalog(relay, readCompatibleCatalog([{ id, type: 'video' }]));
  const legacy = { ...resolved, compatible: { ...resolved.compatible!, audioControl: undefined } };
  const toggle = { ...legacy, compatible: { ...legacy.compatible, source: 'manual' as const, declared: { audioControl: 'toggle' as const } } };
  const rows = readCompatibleCatalog([{ id, type: 'video', capabilities: { audio_control: 'toggle' } }]);
  const [manualToggle] = compatibleCatalog({ ...relay, customModels: [toggle] }, new Map());
  const [catalogToggle] = compatibleCatalog({ ...relay, customModels: [legacy] }, rows);
  for (const model of [manualToggle, catalogToggle]) {
    assert.equal(model.compatible?.audioControl, 'toggle');
    assert.equal(model.supportsAudioOutput, true);
  }
  for (const disabled of [
    manual(id, 'video', { supportsAudioOutput: false }),
    { ...resolved, compatible: { ...resolved.compatible!, source: 'manual' as const, declared: { supportsAudioOutput: false } } },
  ]) {
    const [saved] = compatibleCatalog({ ...relay, customModels: [disabled] }, rows);
    assert.equal(saved.compatible?.audioControl, 'unsupported');
  }
});

test('blank audio metadata preserves Ark family controls while unknown declarations stay unknown', () => {
  for (const id of ['doubao-seedance-1-5-pro-251215', 'seedance-2.0', video]) {
    for (const value of [null, '', '   ', undefined, 'unrecognized']) {
      const rows = readCompatibleCatalog([{ id, capabilities: { audio_control: value } }]);
      const [model] = compatibleCatalog(ark, rows);
      assert.equal(model.compatible?.audioControl, value === 'unrecognized' ? 'unknown' : 'toggle');
    }
  }
});

test('a manual declaration cannot raise gateway limits or enable a disabled edit route', () => {
  const customModels = [manual('studio', 'video', { compatible: {
    source: 'manual', protocol: 'openai-videos',
    declared: { protocol: 'openai-videos', maxInputImages: 7, maxInputVideos: 0 },
  } })];
  const [model] = compatibleCatalog({ ...relay, customModels }, readCompatibleCatalog([
    { id: 'studio', capabilities: { max_input_images: 2, max_input_videos: 3 } },
  ]));
  assert.equal(model.compatible?.declared.maxInputImages, 2);
  assert.equal(model.compatible?.declared.maxInputVideos, 0);
  const custom = manual('studio', 'image', { compatible: {
    source: 'manual', protocol: 'openai-images-edit',
    declared: { protocol: 'openai-images-edit', supportsImageEdits: true, maxInputImages: 1 },
  } });
  const [image] = compatibleCatalog({ ...relay, customModels: [custom] }, readCompatibleCatalog([
    { id: 'studio', capabilities: { max_input_images: 4, image_edits: false } },
  ]));
  assert.equal(image.compatible?.declared.maxInputImages, 1);
  assert.equal(image.compatible?.declared.supportsImageEdits, false);
  assert.equal(modelMatchesMediaMode(image, 'image', 'edit'), false);
});

test('explicit edit protocols declare alias modes without granting unsupported senders or ignoring gateway modes', () => {
  for (const protocol of ['openai-images-edit', 'openai-images-edit-json'] as const) {
    const customModels = [manual('studio', 'image', { compatible: {
      source: 'manual', protocol, declared: { protocol, maxInputImages: 1 },
    } })];
    const [alias] = compatibleCatalog({ ...relay, customModels }, readCompatibleCatalog([{ id: 'studio' }]));
    assert.deepEqual(alias.compatible?.declared.supportedModes, ['text-to-image', 'image-to-image']);
    assert.equal(alias.compatible?.protocol, protocol);
    assert.equal(modelMatchesMediaMode(alias, 'image', 'edit'), true);
    const snapshot = manual('studio', 'image', { compatible: { source: 'catalog', protocol, declared: { protocol } } });
    const [unconfirmed] = compatibleCatalog({ ...relay, customModels: [snapshot] }, new Map());
    assert.equal(unconfirmed.compatible?.declared.supportedModes, undefined);
    assert.equal(modelMatchesMediaMode(unconfirmed, 'image', 'edit'), false);
    assert.equal(unconfirmed.capabilities?.maxInputImages, 0);
    const [limited] = compatibleCatalog({ ...relay, customModels },
      readCompatibleCatalog([{ id: 'studio', supported_modes: ['text-to-image'] }]));
    assert.deepEqual(limited.supportedModes, ['text-to-image']);
  }
});

test('saved speech protocols activate aliases only through a manual declaration', () => {
  for (const protocol of ['speech', 'openai-speech'] as const) {
    const rows = readCompatibleCatalog([{ id: 'studio', type: 'audio' }]);
    const implicit = manual('studio', 'audio');
    const explicit = manual('studio', 'audio', { compatible: { source: 'manual', protocol, declared: { protocol } } });
    const snapshot = manual('studio', 'audio', { compatible: { source: 'catalog', protocol, declared: { protocol } } });
    for (const customModels of [[], [implicit], [snapshot]]) {
      const [entry] = compatibleCatalog({ ...relay, customModels }, rows);
      assert.equal(isModelAvailable(entry), false);
    }
    const [voice] = compatibleCatalog({ ...relay, customModels: [explicit] }, new Map());
    assert.deepEqual(voice.supportedModes, ['text-to-speech']);
    assert.equal(isModelAvailable(voice), true);
    const [disabled] = compatibleCatalog({ ...relay, customModels: [explicit] },
      readCompatibleCatalog([{ id: 'studio', type: 'audio', capabilities: { audio_output: false } }]));
    assert.equal(isModelAvailable(disabled), false);
  }
});

test('a saved speech catalog snapshot loses its derived modes when the gateway withdraws the protocol', () => {
  const live = readCompatibleCatalog([{ id: 'narrator', type: 'audio', protocol: 'openai-speech' }]);
  const [snapshot] = compatibleCatalog(relay, live);
  assert.equal(snapshot.compatible?.source, 'catalog');
  assert.deepEqual(snapshot.categories, ['TEXT-TO-SPEECH']);
  assert.deepEqual(snapshot.supportedModes, ['text-to-speech']);
  const channel = { ...relay, customModels: [snapshot] };
  assert.equal(isModelAvailable(compatibleCatalog(channel, live)[0]), true);
  const withdrawn = readCompatibleCatalog([{ id: 'narrator', type: 'audio' }]);
  const [inactive] = compatibleCatalog(channel, withdrawn);
  assert.equal(isModelAvailable(inactive), false);
  assert.equal(inactive.compatible?.protocol, 'unsupported');
  assert.deepEqual(inactive.supportedModes, []);
  for (const extra of [{ categories: ['TEXT-TO-SPEECH'] }, { supportedModes: ['text-to-speech'] }]) {
    const [legacy] = compatibleCatalog({ ...relay, customModels: [manual('narrator', 'audio', extra)] }, withdrawn);
    assert.equal(legacy.compatible?.protocol, 'openai-speech');
  }
});

test('manual limits use the tighter valid value across old and nested fields', () => {
  const customModels = [manual('studio', 'video', {
    capabilities: { maxInputImages: 8, maxInputVideos: 3 },
    compatible: { source: 'manual', protocol: 'openai-videos', declared: { maxInputImages: 2, maxInputVideos: 0 } },
  })];
  const [model] = compatibleCatalog({ ...relay, customModels }, new Map());
  assert.equal(model.compatible?.declared.maxInputImages, 2);
  assert.equal(model.compatible?.declared.maxInputVideos, 0);
});

test('legacy audio output denials veto known speech models and explicit live speech', () => {
  const customModels = [manual('tts-1', 'audio', { supportsAudioOutput: false })];
  for (const rows of [new Map(), readCompatibleCatalog([{ id: 'tts-1', protocol: 'openai-speech' }])]) {
    const [model] = compatibleCatalog({ ...relay, customModels }, rows);
    assert.equal(model.compatible?.declared.supportsAudioOutput, false);
    assert.equal(isModelAvailable(model), false);
  }
});

for (const source of ['catalog', 'name', 'known', 'fallback'] as const) {
  test(`stored ${source} results cannot grant speech or override current gateway capabilities`, () => {
    const [voice] = compatibleCatalog(relay, readCompatibleCatalog([{ id: 'studio', protocol: 'openai-speech' }]));
    const snapshot = { ...voice, compatible: { ...voice.compatible!, source } };
    const channel = { ...relay, customModels: [snapshot] };
    for (const rows of [new Map(), readCompatibleCatalog([{ id: 'studio', type: 'audio' }])]) {
      const [withdrawn] = compatibleCatalog(channel, rows);
      assert.equal(withdrawn.compatible?.declared.protocol, undefined);
      assert.equal(withdrawn.compatible?.protocol, 'unsupported');
      assert.equal(isModelAvailable(withdrawn), false);
    }
    const stale = { ...snapshot, available: false, disabledReason: 'obsolete', unavailableReason: 'obsolete',
      compatible: { ...snapshot.compatible, declared: { ...snapshot.compatible.declared, available: false, maxInputImages: 0 } } };
    const [current] = compatibleCatalog({ ...relay, customModels: [stale] },
      readCompatibleCatalog([{ id: 'studio', type: 'video', capabilities: { max_reference_images: 3 } }]));
    assert.equal(current.compatible?.source, 'catalog');
    assert.equal(current.compatible?.protocol, 'openai-videos');
    assert.equal(current.capabilities?.maxInputImages, 3);
    assert.deepEqual(current.supportedModes, ['text-to-video', 'reference-to-video']);
    assert.equal(isModelAvailable(current), true);
    assert.deepEqual([current.disabledReason, current.unavailableReason], [undefined, undefined]);
  });
}

test('nested Agnes IDs on a relay require an explicit OpenAI video protocol', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { id: 'vendor/agnes-video-2.5', type: 'video' },
    { id: 'vendor/agnes-video-2.5-flash', type: 'video', protocol: 'openai-videos' },
  ] }));
  const rows = await listCompatibleModels({ ...relay, apiKey: 'mock', preview: true });
  assert.deepEqual(rows.map(isModelAvailable), [false, true]);
  const customModels = [manual(rows[0].id, 'video'), manual(rows[1].id, 'video', {
    compatible: { source: 'manual', protocol: 'openai-videos', declared: { protocol: 'openai-videos' } },
  })];
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const saved = await listCompatibleModels({ ...relay, customModels, apiKey: 'mock', preview: true });
  assert.deepEqual(saved.map(isModelAvailable), [false, true]);
});
