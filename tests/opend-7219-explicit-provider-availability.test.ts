import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { launchBrowser } from './helpers/browser.ts';
import { createServer as createStudio } from '../server/index.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import { loadLocalEnvOnce, MissingProviderCredentialsError, NoAccountModelError } from '../server/providers/store.ts';
import type {
  AccountStatus,
  CanvasNode,
  ModelDescriptor,
  ProviderConfig,
} from '../shared/types.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

function resolveChromePath(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const OD_PROVIDER: ProviderConfig = {
  id: 'opendesign-account',
  kind: 'opendesign-account',
  name: 'OpenDesign',
  enabled: true,
};

const ATLAS_NO_KEY: ProviderConfig = {
  id: 'atlascloud',
  kind: 'atlascloud',
  name: 'AtlasCloud',
  enabled: true,
  hasApiKey: false,
};

const ATLAS_WITH_KEY: ProviderConfig = {
  id: 'atlascloud',
  kind: 'atlascloud',
  name: 'AtlasCloud',
  enabled: true,
  hasApiKey: true,
};

const MAGI_VIDEO: ModelDescriptor = {
  id: 'opendesign:magi-2',
  name: 'Magi-2',
  displayName: 'Magi-2',
  providerId: 'opendesign-account',
  providerKind: 'opendesign-account',
  modality: 'video',
  categories: ['IMAGE-TO-VIDEO', 'TEXT-TO-VIDEO'],
  supportedModes: ['text-to-video', 'image-to-video'],
  costTier: 'standard',
  available: true,
};

const BYTEPLUS_TTS: ModelDescriptor = {
  id: 'opendesign:byteplus-tts-2',
  name: 'BytePlus TTS 2',
  displayName: 'BytePlus TTS 2',
  providerId: 'opendesign-account',
  providerKind: 'opendesign-account',
  modality: 'audio',
  categories: ['TEXT-TO-SPEECH'],
  supportedModes: ['text-to-speech'],
  costTier: 'standard',
  available: true,
};

const ATLAS_TTS_KEYLESS: ModelDescriptor = {
  id: 'google/gemini-2.5-flash-tts',
  name: 'Gemini 2.5 Flash TTS',
  displayName: 'Gemini 2.5 Flash TTS',
  providerId: 'atlascloud',
  providerKind: 'atlascloud',
  modality: 'audio',
  categories: ['TEXT-TO-SPEECH'],
  supportedModes: ['text-to-speech'],
  costTier: 'standard',
  available: false,
  disabledReason: 'API key required',
};

const SIGNED_IN_SINGLE_WS: AccountStatus = {
  signedIn: true,
  mode: 'opendesign',
  connectorInstalled: true,
  checkedAt: '2026-12-16T00:00:00.000Z',
  userId: 'u-1',
  workspaceId: 'ws-personal',
  workspaceName: 'Personal',
  plan: 'Go',
  workspaces: [{ workspaceId: 'ws-personal', workspaceName: 'Personal', workspaceType: 'personal' }],
};

const SIGNED_IN_MULTI_WS: AccountStatus = {
  ...SIGNED_IN_SINGLE_WS,
  workspaces: [
    { workspaceId: 'ws-personal', workspaceName: 'Personal', workspaceType: 'personal' },
    { workspaceId: 'ws-team-pro', workspaceName: 'Team Pro', workspaceType: 'team' },
  ],
};

function makeAudioNode(overrides: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'node-audio-1',
    type: 'audio',
    position: { x: 0, y: 0 },
    data: {
      label: '口播测试',
      nodeType: 'audio',
      status: 'completed',
      model: 'opendesign:byteplus-tts-2',
      providerId: 'opendesign-account',
      mode: 'text-to-speech',
      audioTrackKind: 'voiceover',
      prompt: '列车即将进站',
      dialogueText: '列车即将进站',
      ...overrides,
    },
  };
}

function makeVideoNode(overrides: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'node-video-1',
    type: 'video',
    position: { x: 0, y: 0 },
    data: {
      label: '分镜视频',
      nodeType: 'video',
      status: 'idle',
      model: 'opendesign:doubao-seedance-2-5-260628',
      providerId: 'opendesign-account',
      mode: 'image-to-video',
      prompt: 'A train pulls into the station',
      ...overrides,
    },
  };
}

function makeImageNode(overrides: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'node-image-1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: '关键帧',
      nodeType: 'image',
      status: 'idle',
      model: 'opendesign:nano-banana-3',
      providerId: 'opendesign-account',
      mode: 'text-to-image',
      prompt: 'Rainy station platform at dusk',
      ...overrides,
    },
  };
}


describe('OPEND-7219 explicit BYOK provider availability & routing', () => {
  it('OPEND-7219: identifies missing AtlasCloud API key for explicit providerId=atlascloud nodes even when Go workspace lacks the modality', () => {
    const atlasNanoBanana2: ModelDescriptor = {
      id: 'google/nano-banana-2/text-to-image',
      name: 'Nano Banana 2',
      displayName: 'Nano Banana 2',
      providerId: 'atlascloud',
      providerKind: 'atlascloud',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE'],
      supportedModes: ['text-to-image'],
      costTier: 'standard',
      available: false,
      disabledReason: 'AtlasCloud API key is missing (未配置 AtlasCloud API Key)',
    };
    const nanoBanana3Lite: ModelDescriptor = {
      id: 'opendesign:nano-banana-3-lite',
      name: 'Nano Banana 3 Lite',
      displayName: 'Nano Banana 3 Lite',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE'],
      supportedModes: ['text-to-image'],
      costTier: 'standard',
      available: true,
    };
    const explicitAtlasImage = makeImageNode({
      model: 'google/nano-banana-2/text-to-image',
      providerId: 'atlascloud',
      prompt: 'red ball',
    });

    // Go workspace (0 OpenDesign image models): MUST name AtlasCloud & API Key, NOT generic missing_account_modality.
    for (const isZh of [true, false]) {
      const goRes = evaluateCanvasNodeAvailability({
        node: explicitAtlasImage,
        models: [MAGI_VIDEO, atlasNanoBanana2],
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh,
      });
      assert.equal(goRes.ready, false);
      assert.equal(goRes.kind, 'byok_model_unavailable');
      assert.equal(goRes.canSwitchWorkspace, true);
      assert.match(goRes.reason, /AtlasCloud/);
      assert.match(goRes.reason, /API [Kk]ey/);
      assert.match(goRes.reason, /Nano Banana 2/);
    }

    // Free workspace (has Lite image model, lacks Nano Banana 2 standard): stays consistent and suggests Lite.
    const freeRes = evaluateCanvasNodeAvailability({
      node: explicitAtlasImage,
      models: [MAGI_VIDEO, nanoBanana3Lite, atlasNanoBanana2],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(freeRes.ready, false);
    assert.equal(freeRes.kind, 'byok_model_unavailable');
    assert.equal(freeRes.suggestedModel?.id, 'opendesign:nano-banana-3-lite');
    assert.match(freeRes.reason, /AtlasCloud API Key/);

    // Explicit providerId=atlascloud + explicit model MUST NOT silently reroute to another compatible image fallback.
    const compatImageProvider: ProviderConfig = {
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      enabled: true,
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: true,
      defaultImageModel: 'gpt-image-1',
    };
    const compatImageModel: ModelDescriptor = {
      id: 'gpt-image-1',
      name: 'gpt-image-1',
      displayName: 'GPT Image 1',
      providerId: 'openai',
      providerKind: 'openai-compatible',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE'],
      supportedModes: ['text-to-image'],
      costTier: 'standard',
      available: true,
    };
    const noSilentRerouteRes = evaluateCanvasNodeAvailability({
      node: explicitAtlasImage,
      models: [MAGI_VIDEO, atlasNanoBanana2, compatImageModel],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, compatImageProvider],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(noSilentRerouteRes.ready, false);
    assert.equal(noSilentRerouteRes.kind, 'byok_model_unavailable');
    assert.match(noSilentRerouteRes.reason, /AtlasCloud API Key/);
    assert.equal(noSilentRerouteRes.suggestedModel?.id, 'gpt-image-1');

    // Explicit providerId=atlascloud across audio, video, specialized mode, and text (0 OD models in modality).
    const explicitAtlasCases: Array<{ label: string; node: CanvasNode; models: ModelDescriptor[] }> = [
      {
        label: 'audio',
        node: makeAudioNode({ model: 'google/gemini-2.5-flash-tts', providerId: 'atlascloud' }),
        models: [MAGI_VIDEO, ATLAS_TTS_KEYLESS],
      },
      {
        label: 'video',
        node: makeVideoNode({ model: 'minimax/h3-developer/image-to-video', providerId: 'atlascloud' }),
        models: [],
      },
      {
        label: 'lipsync specialized',
        node: makeVideoNode({ model: 'veed/lipsync', providerId: 'atlascloud', mode: 'lipsync' }),
        models: [MAGI_VIDEO],
      },
      {
        label: 'text',
        node: {
          id: 'node-text-atlas',
          type: 'text',
          position: { x: 0, y: 0 },
          data: {
            label: 'Atlas Text',
            nodeType: 'text',
            status: 'idle',
            mode: 'llm',
            model: 'deepseek/deepseek-v3',
            providerId: 'atlascloud',
            prompt: 'Write a shot',
          },
        },
        models: [MAGI_VIDEO],
      },
    ];
    for (const item of explicitAtlasCases) {
      const res = evaluateCanvasNodeAvailability({
        node: item.node,
        models: item.models,
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(res.ready, false, `explicit atlascloud ${item.label} must be blocked`);
      assert.equal(res.kind, 'byok_model_unavailable', `explicit atlascloud ${item.label} must use byok_model_unavailable`);
      assert.match(res.reason, /AtlasCloud API Key/, `explicit atlascloud ${item.label} must mention AtlasCloud API Key`);
    }

    // Disabled AtlasCloud that already has a key mentions AtlasCloud is disabled (not missing API key).
    const atlasDisabledWithKey: ProviderConfig = { ...ATLAS_WITH_KEY, enabled: false };
    const disabledAtlasRes = evaluateCanvasNodeAvailability({
      node: explicitAtlasImage,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, atlasDisabledWithKey],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(disabledAtlasRes.ready, false);
    assert.equal(disabledAtlasRes.kind, 'byok_model_unavailable');
    assert.match(disabledAtlasRes.reason, /AtlasCloud/);
    assert.match(disabledAtlasRes.reason, /已停用|disabled/i);

    // Unpinned preset (providerId: undefined) and explicit opendesign-account preserve OPEND-7183 / OPEND-7191 messaging.
    const unpinnedImage = makeImageNode({
      model: 'google/nano-banana-3/text-to-image',
      providerId: undefined,
    });
    const unpinnedRes = evaluateCanvasNodeAvailability({
      node: unpinnedImage,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(unpinnedRes.ready, false);
    assert.equal(unpinnedRes.kind, 'missing_account_modality');

    const unpinnedLipsync = makeVideoNode({
      model: 'veed/lipsync',
      providerId: undefined,
      mode: 'lipsync',
    });
    const unpinnedLipsyncRes = evaluateCanvasNodeAvailability({
      node: unpinnedLipsync,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(unpinnedLipsyncRes.ready, false);
    assert.equal(unpinnedLipsyncRes.kind, 'missing_account_specialized');
  });

  it('OPEND-7219: identifies missing keys for explicit Volcengine Ark, OpenAI, DeepSeek, Fal, and WaveSpeed bindings across modalities', () => {
    const arkNoKey: ProviderConfig = {
      id: 'volcengine-ark',
      kind: 'openai-compatible',
      name: 'Volcengine Ark',
      enabled: true,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      hasApiKey: false,
    };
    const arkWithKey: ProviderConfig = { ...arkNoKey, hasApiKey: true };
    const openaiNoKey: ProviderConfig = {
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      enabled: true,
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: false,
    };
    const deepseekNoKey: ProviderConfig = {
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      hasApiKey: false,
    };
    const falDisabled: ProviderConfig = {
      id: 'fal',
      kind: 'fal',
      name: 'fal.ai',
      enabled: false,
      hasApiKey: false,
    };
    const wavespeedDisabled: ProviderConfig = {
      id: 'wavespeed',
      kind: 'wavespeed',
      name: 'WaveSpeedAI',
      enabled: false,
      hasApiKey: false,
    };
    const comfyEnabled: ProviderConfig = {
      id: 'comfyui',
      kind: 'openai-compatible',
      name: 'ComfyUI',
      enabled: true,
      baseUrl: 'http://127.0.0.1:8188',
      hasApiKey: false,
    };

    // 1. Explicit volcengine-ark image & video nodes when Ark is keyless OR not even in providers list (Go workspace, 0 image models).
    const arkImageNode = makeImageNode({
      model: 'doubao-seedream-5-0-flash-260915',
      providerId: 'volcengine-ark',
    });
    const arkVideoNode = makeVideoNode({
      model: 'doubao-seedance-2-5-flash-261115',
      providerId: 'volcengine-ark',
    });
    for (const node of [arkImageNode, arkVideoNode]) {
      for (const provList of [[OD_PROVIDER, ATLAS_NO_KEY, arkNoKey], [OD_PROVIDER, ATLAS_NO_KEY]]) {
        const resZh = evaluateCanvasNodeAvailability({
          node,
          models: [MAGI_VIDEO],
          providers: provList,
          accountStatus: SIGNED_IN_MULTI_WS,
          standalone: true,
          modelsLoaded: true,
          modelsStatus: 'ready',
          modelWarnings: [],
          isZh: true,
        });
        assert.equal(resZh.ready, false);
        assert.equal(resZh.kind, 'byok_model_unavailable');
        assert.match(resZh.reason, /Volcengine Ark/);
        assert.match(resZh.reason, /API Key/);

        const resEn = evaluateCanvasNodeAvailability({
          node,
          models: [MAGI_VIDEO],
          providers: provList,
          accountStatus: SIGNED_IN_MULTI_WS,
          standalone: true,
          modelsLoaded: true,
          modelsStatus: 'ready',
          modelWarnings: [],
          isZh: false,
        });
        assert.equal(resEn.ready, false);
        assert.equal(resEn.kind, 'byok_model_unavailable');
        assert.match(resEn.reason, /Volcengine Ark API key/i);
      }
      // Recovers once Ark key is configured.
      const readyRes = evaluateCanvasNodeAvailability({
        node,
        models: [MAGI_VIDEO],
        providers: [OD_PROVIDER, ATLAS_NO_KEY, arkWithKey],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(readyRes.ready, true);
    }

    // 2. Bare Ark media model without providerId in Go workspace names Volcengine Ark (not generic OD missing modality),
    //    yet stays ready if OpenDesign workspace provides opendesign:doubao-seedance-...
    const bareArkImage = makeImageNode({
      model: 'doubao-seedream-5-0-flash-260915',
      providerId: undefined,
    });
    const bareArkRes = evaluateCanvasNodeAvailability({
      node: bareArkImage,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(bareArkRes.ready, false);
    assert.equal(bareArkRes.kind, 'byok_model_unavailable');
    assert.match(bareArkRes.reason, /Volcengine Ark/);
    assert.match(bareArkRes.reason, /API Key/);

    // 3. Explicit OpenAI (image & audio) and DeepSeek (text, including model-less with OD selectedTextModelId) name their provider.
    const openaiImage = makeImageNode({ model: 'gpt-image-1', providerId: 'openai' });
    const openaiAudio = makeAudioNode({ model: 'tts-1', providerId: 'openai' });
    for (const node of [openaiImage, openaiAudio]) {
      const res = evaluateCanvasNodeAvailability({
        node,
        models: [MAGI_VIDEO],
        providers: [OD_PROVIDER, ATLAS_NO_KEY, openaiNoKey],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(res.ready, false);
      assert.equal(res.kind, 'byok_model_unavailable');
      assert.match(res.reason, /OpenAI API Key/);
    }

    const deepseekTextNoModel: CanvasNode = {
      id: 'node-deepseek-text',
      type: 'text',
      position: { x: 0, y: 0 },
      data: {
        label: 'DeepSeek Text',
        nodeType: 'text',
        status: 'idle',
        mode: 'llm',
        providerId: 'deepseek',
        prompt: 'Write an outline',
      },
    };
    const deepseekRes = evaluateCanvasNodeAvailability({
      node: deepseekTextNoModel,
      models: [MAGI_VIDEO],
      selectedTextModelId: 'opendesign:one',
      providers: [OD_PROVIDER, ATLAS_NO_KEY, deepseekNoKey],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(deepseekRes.ready, false);
    assert.equal(deepseekRes.kind, 'byok_model_unavailable');
    assert.match(deepseekRes.reason, /DeepSeek/);
    assert.match(deepseekRes.reason, /API Key/);
    assert.doesNotMatch(deepseekRes.reason, /opendesign:one/);

    // 4. Prefixed fal:* / wavespeed:* with providerId omitted MUST name fal.ai / WaveSpeedAI (never AtlasCloud).
    const falPrefixOnly = makeImageNode({ model: 'fal:flux-pro', providerId: undefined });
    const falRes = evaluateCanvasNodeAvailability({
      node: falPrefixOnly,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, falDisabled],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(falRes.ready, false);
    assert.equal(falRes.kind, 'byok_model_unavailable');
    assert.match(falRes.reason, /fal\.ai API Key/);
    assert.doesNotMatch(falRes.reason, /AtlasCloud/);

    const wavespeedPrefixOnly = makeVideoNode({ model: 'wavespeed:wan-2.2', providerId: undefined });
    const wsRes = evaluateCanvasNodeAvailability({
      node: wavespeedPrefixOnly,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, wavespeedDisabled],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(wsRes.ready, false);
    assert.equal(wsRes.kind, 'byok_model_unavailable');
    assert.match(wsRes.reason, /WaveSpeedAI API Key/);
    assert.doesNotMatch(wsRes.reason, /AtlasCloud/);

    // 5. Keyless non-key-required local compatible provider (ComfyUI) stays ready when enabled, blocks when disabled.
    const comfyNode = makeImageNode({ model: 'flux-schnell', providerId: 'comfyui' });
    assert.equal(
      evaluateCanvasNodeAvailability({
        node: comfyNode,
        models: [MAGI_VIDEO],
        providers: [OD_PROVIDER, ATLAS_NO_KEY, comfyEnabled],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      }).ready,
      true,
    );
    const comfyDisabledRes = evaluateCanvasNodeAvailability({
      node: comfyNode,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, { ...comfyEnabled, enabled: false }],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(comfyDisabledRes.ready, false);
    assert.equal(comfyDisabledRes.kind, 'byok_model_unavailable');
    assert.match(comfyDisabledRes.reason, /ComfyUI/);

    // 6. Signed-out BYOK setup flow remains non-blocking for explicit BYOK nodes (OPEND-7131).
    const signedOut: AccountStatus = {
      signedIn: false,
      mode: 'byok',
      connectorInstalled: false,
      checkedAt: '2026-12-16T00:00:00.000Z',
    };
    for (const node of [arkImageNode, openaiImage, falPrefixOnly]) {
      assert.equal(
        evaluateCanvasNodeAvailability({
          node,
          models: [],
          providers: [OD_PROVIDER, ATLAS_NO_KEY, arkNoKey, openaiNoKey, falDisabled],
          accountStatus: signedOut,
          standalone: true,
          modelsLoaded: true,
          modelsStatus: 'ready',
          modelWarnings: [],
          isZh: true,
        }).ready,
        true,
      );
    }

    // 7. Strict BYOK providers never show "Switch workspace" even for multi-workspace users.
    assert.equal(falRes.canSwitchWorkspace, false);
    assert.equal(deepseekRes.canSwitchWorkspace, false);

    // 8. Model-less explicit providerId=atlascloud nodes still verify mode / specialized compatibility.
    const modelLessAtlasSfx = makeAudioNode({
      model: undefined,
      providerId: 'atlascloud',
      mode: 'text-to-sfx',
      audioTrackKind: 'sfx',
    });
    const sfxAtlasRes = evaluateCanvasNodeAvailability({
      node: modelLessAtlasSfx,
      models: [BYTEPLUS_TTS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(sfxAtlasRes.ready, false);
    assert.equal(sfxAtlasRes.kind, 'byok_model_unavailable');
    assert.match(sfxAtlasRes.reason, /AtlasCloud/);
    assert.match(sfxAtlasRes.reason, /API Key/);

    const modelLessAtlasLipsync = makeVideoNode({
      model: undefined,
      providerId: 'atlascloud',
      mode: 'lipsync',
    });
    const lipsyncAtlasRes = evaluateCanvasNodeAvailability({
      node: modelLessAtlasLipsync,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(lipsyncAtlasRes.ready, false);
    assert.equal(lipsyncAtlasRes.kind, 'byok_model_unavailable');
    assert.match(lipsyncAtlasRes.reason, /AtlasCloud/);
    assert.match(lipsyncAtlasRes.reason, /API Key/);

    // 9. Unpinned Ark-named relay models served by a configured non-Ark relay stay ready (OPEND-7178 / OPEND-7193).
    const relayProvider: ProviderConfig = {
      id: 'relay',
      kind: 'openai-compatible',
      name: 'Custom Relay',
      enabled: true,
      baseUrl: 'https://relay.example/v1',
      hasApiKey: true,
    };
    const relayArkModel: ModelDescriptor = {
      id: 'volcengine-ark/doubao-seedream-5-0-flash-260915',
      name: 'Relay Seedream',
      displayName: 'Relay Seedream',
      providerId: 'relay',
      providerKind: 'openai-compatible',
      modality: 'image',
      categories: ['TEXT-TO-IMAGE'],
      supportedModes: ['text-to-image'],
      costTier: 'standard',
      available: true,
    };
    const unpinnedRelayNode = makeImageNode({
      model: 'volcengine-ark/doubao-seedream-5-0-flash-260915',
      providerId: undefined,
    });
    assert.equal(
      evaluateCanvasNodeAvailability({
        node: unpinnedRelayNode,
        models: [MAGI_VIDEO, relayArkModel],
        providers: [OD_PROVIDER, ATLAS_NO_KEY, relayProvider],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      }).ready,
      true,
    );
  });

  it('OPEND-7219 regression: stale API-key-missing models stay ready once provider has a key, while non-credential disables remain model_disabled', () => {
    const arkWithKey: ProviderConfig = {
      id: 'volcengine-ark',
      kind: 'openai-compatible',
      name: 'Volcengine Ark',
      enabled: true,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      hasApiKey: true,
    };
    const staleAtlasVideo: ModelDescriptor = {
      id: 'atlascloud:h3-developer-t2v',
      name: 'H3 Developer T2V',
      displayName: 'H3 Developer T2V',
      providerId: 'atlascloud',
      providerKind: 'atlascloud',
      modality: 'video',
      categories: ['TEXT-TO-VIDEO'],
      supportedModes: ['text-to-video'],
      costTier: 'standard',
      available: false,
      disabledReason: 'AtlasCloud API key is missing (configure in Settings).',
    };
    const staleArkVideo: ModelDescriptor = {
      id: 'doubao-seedance-2-5-flash-261115',
      name: 'Seedance 2.5 Flash',
      displayName: 'Seedance 2.5 Flash',
      providerId: 'volcengine-ark',
      providerKind: 'openai-compatible',
      modality: 'video',
      categories: ['TEXT-TO-VIDEO'],
      supportedModes: ['text-to-video'],
      costTier: 'standard',
      available: false,
      disabledReason: 'Volcengine Ark API key is missing (set ARK_API_KEY).',
    };
    const atlasRes = evaluateCanvasNodeAvailability({
      node: makeVideoNode({
        model: staleAtlasVideo.id,
        providerId: 'atlascloud',
        mode: 'text-to-video',
      }),
      models: [MAGI_VIDEO, staleAtlasVideo],
      providers: [OD_PROVIDER, ATLAS_WITH_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: false,
    });
    assert.equal(atlasRes.ready, true);

    const arkRes = evaluateCanvasNodeAvailability({
      node: makeVideoNode({
        model: staleArkVideo.id,
        providerId: 'volcengine-ark',
        mode: 'text-to-video',
      }),
      models: [MAGI_VIDEO, staleArkVideo],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, arkWithKey],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: false,
    });
    assert.equal(arkRes.ready, true);

    const compatibleProvider: ProviderConfig = {
      id: 'custom-tts',
      kind: 'openai-compatible',
      name: 'Custom TTS',
      enabled: true,
      baseUrl: 'https://tts.example/v1',
      hasApiKey: true,
    };
    const disabledCompatibleAudio: ModelDescriptor = {
      id: 'custom-tts:no-endpoint',
      name: 'No Endpoint TTS',
      displayName: 'No Endpoint TTS',
      providerId: 'custom-tts',
      providerKind: 'openai-compatible',
      modality: 'audio',
      categories: ['TEXT-TO-SPEECH'],
      supportedModes: ['text-to-speech'],
      costTier: 'standard',
      available: false,
      disabledReason: 'No compatible TTS endpoint is configured for this provider.',
    };
    const compatibleRes = evaluateCanvasNodeAvailability({
      node: makeAudioNode({
        model: disabledCompatibleAudio.id,
        providerId: 'custom-tts',
      }),
      models: [BYTEPLUS_TTS, disabledCompatibleAudio],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, compatibleProvider],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: false,
    });
    assert.equal(compatibleRes.ready, false);
    assert.equal(compatibleRes.kind, 'model_disabled');
  });


  it('OPEND-7219 server & browser E2E (TV-36): Go vs Free explicit AtlasCloud/Ark missing key -> 401 -> 200 -> cleared key', async (t) => {
    const chromePath = resolveChromePath();
    if (!chromePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    const crc32 = (buf: Buffer): number => {
      let crc = 0xffffffff;
      for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i]!;
        for (let j = 0; j < 8; j++) {
          crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const pngChunk = (type: string, data: Buffer): Buffer => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write(type, 4, 4, 'ascii');
      const body = Buffer.concat([head.subarray(4), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body), 0);
      return Buffer.concat([head, data, crc]);
    };
    const makeRedBallPng = (size = 96): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(size, 0);
      ihdr.writeUInt32BE(size, 4);
      ihdr[8] = 8;
      ihdr[9] = 2; // RGB
      const raw = Buffer.alloc((1 + size * 3) * size);
      const half = size / 2;
      const radiusSq = (size * 0.34) ** 2;
      for (let y = 0; y < size; y++) {
        const row = y * (1 + size * 3);
        raw[row] = 0;
        for (let x = 0; x < size; x++) {
          const dx = x - half;
          const dy = y - half;
          const inside = dx * dx + dy * dy <= radiusSq;
          const p = row + 1 + x * 3;
          raw[p] = inside ? 220 : 28;
          raw[p + 1] = inside ? 42 : 30;
          raw[p + 2] = inside ? 42 : 36;
        }
      }
      return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      args: ['--no-sandbox', '--disable-gpu'],
    });

    const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-7219-e2e-'));
    const amr = path.join(home, '.amr');
    await mkdir(amr, { recursive: true });
    loadLocalEnvOnce(home);

    const originalEnv = process.env;
    process.env = {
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
      DO_NOT_TRACK: '1',
      NO_PROXY: '127.0.0.1,localhost',
      SystemRoot: originalEnv.SystemRoot,
      NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT,
    };
    t.after(async () => {
      process.env = originalEnv;
      clearOpenDesignCaches();
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    });
    clearOpenDesignCaches();

    const controlKey = randomUUID();
    const runtimeKey = randomUUID();
    const invalidAtlasKey = randomUUID();
    const validAtlasKey = randomUUID();
    const artifactsDir = originalEnv.OPENTV_TEST_SCREENSHOTS === '1' ? originalEnv.OPENTV_TEST_ARTIFACTS : undefined;
    const redBallPng = makeRedBallPng();

    let odMediaGenerateHits = 0;
    let atlasImageHits = 0;
    let mockApiUrl = '';

    const workspaces = [
      {
        workspaceId: 'ws_go',
        workspaceName: 'Go Personal',
        workspaceType: 'personal' as const,
        role: 'owner',
        isDefault: true,
        memberCount: 1,
        balanceUsd: '0.4345',
        planTier: 'go',
        planStatus: 'active',
        billingInterval: 'monthly',
      },
      {
        workspaceId: 'ws_free',
        workspaceName: 'Free Personal',
        workspaceType: 'personal' as const,
        role: 'owner',
        isDefault: false,
        memberCount: 1,
        balanceUsd: '0.0000',
        planTier: 'free',
        planStatus: 'active',
        billingInterval: 'monthly',
      },
    ];

    const upstream = createHttpServer((req, res) => {
      const reqUrl = req.url || '/';
      const auth = req.headers.authorization;
      const wsHeader =
        typeof req.headers['x-vela-workspace-id'] === 'string'
          ? req.headers['x-vela-workspace-id']
          : 'ws_go';
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (reqUrl === '/atlas/api/v1/models') return json({ data: [] });
      if (reqUrl === '/atlas/output.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(redBallPng);
        return;
      }
      if (reqUrl === '/atlas/api/v1/model/generateImage' && req.method === 'POST') {
        atlasImageHits += 1;
        if (auth !== `Bearer ${validAtlasKey}`) {
          return json({ error: { code: 'invalid_api_key', message: 'Invalid API key' } }, 401);
        }
        return json({
          data: {
            id: `pred-${atlasImageHits}`,
            status: 'completed',
            outputs: [`${mockApiUrl}/atlas/output.png`],
          },
        });
      }
      if (reqUrl.startsWith('/api/v1/media/generations')) {
        odMediaGenerateHits += 1;
        return json({ error: 'unexpected_opendesign_generation' }, 500);
      }
      if (reqUrl === '/api/v1/workspaces' && auth === `Bearer ${controlKey}`) {
        return json({
          items: workspaces.map((w) => ({
            ...w,
            memberStatus: 'active',
            lifecycleState: 'active',
          })),
        });
      }
      const snapMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/snapshot$/.exec(reqUrl);
      if (snapMatch && auth === `Bearer ${controlKey}`) {
        const ws = workspaces.find((w) => w.workspaceId === decodeURIComponent(snapMatch[1])) ?? workspaces[0];
        return json({
          schemaVersion: 1,
          billingMode: 'shared',
          workspaceId: ws.workspaceId,
          billing: { billingState: ws.planStatus, planId: ws.planTier },
          plan: { tier: ws.planTier, interval: ws.billingInterval, status: ws.planStatus },
          wallet: { balanceUsd: ws.balanceUsd },
          walletBreakdown: [],
        });
      }
      if (reqUrl === '/api/v1/billing/summary' && auth === `Bearer ${controlKey}`) {
        return json({ balanceUsd: workspaces[0].balanceUsd, planTier: workspaces[0].planTier });
      }
      if (reqUrl.startsWith('/api/v1/media/models') && auth === `Bearer ${controlKey}`) {
        if (wsHeader === 'ws_free') {
          return json({
            models: [
              { model: 'magi-2', kind: 'video', display_name: 'Magi-2' },
              { model: 'nano-banana-3-lite', kind: 'image', display_name: 'Nano Banana 3 Lite' },
            ],
          });
        }
        // Go workspace: HTTP 200 with 0 image models.
        return json({
          models: [{ model: 'magi-2', kind: 'video', display_name: 'Magi-2' }],
        });
      }
      if (reqUrl === '/link/v1/models' && auth === `Bearer ${runtimeKey}`) {
        return json({
          data: [
            {
              id: 'one',
              name: 'Model One',
              context_length: 64000,
              max_completion_tokens: 8192,
              architecture: { input_modalities: ['text'], output_modalities: ['text'] },
              default: true,
              enabled: true,
            },
          ],
        });
      }
      return json({ error: 'not_found' }, 404);
    });

    upstream.listen(0, '127.0.0.1');
    t.after(() => {
      upstream.close();
      upstream.closeAllConnections();
    });
    await once(upstream, 'listening');
    const upAddr = upstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');
    mockApiUrl = `http://127.0.0.1:${upAddr.port}`;

    await writeFile(
      path.join(amr, 'config.json'),
      JSON.stringify({
        profiles: {
          prod: {
            apiUrl: mockApiUrl,
            controlKey,
            runtimeKey,
            linkUrl: `${mockApiUrl}/link/v1/`,
            workspaceId: 'ws_go',
            user: { id: 'u-7219', email: 'qa@example.com', displayName: 'QA User' },
          },
        },
      }),
    );
    clearOpenDesignCaches();

    const studio = await createStudio({
      port: 0,
      host: '127.0.0.1',
      projectsDir: path.join(home, 'projects'),
      configPath: path.join(home, 'config.json'),
      templatesPath: path.join(home, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      enableWatcher: false,
    });
    t.after(async () => {
      await studio.close().catch(() => undefined);
    });
    const { url } = await studio.listen(0, '127.0.0.1');
    await studio.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      baseUrl: `${mockApiUrl}/atlas`,
      apiKey: '',
    });

    // Server check: explicit providerId=atlascloud + model in Go workspace (0 image models) reports AtlasCloud
    // and never silently falls back to another compatible image endpoint — even when that BYOK relay exposes
    // the exact same model ID or alias (both signed-in and OpenDesign-disabled, keyless or disabled AtlasCloud).
    await studio.providers.upsertProvider({
      id: 'compat-img',
      kind: 'openai-compatible',
      name: 'Compat Image',
      enabled: true,
      baseUrl: `${mockApiUrl}/compat`,
      apiKey: randomUUID(),
      defaultImageModel: 'gpt-image-1',
      customModels: [
        {
          id: 'google/nano-banana-2/text-to-image',
          name: 'Relay Nano Banana 2',
          displayName: 'Relay Nano Banana 2',
          providerId: 'compat-img',
          providerKind: 'openai-compatible',
          modality: 'image',
          categories: ['TEXT-TO-IMAGE'],
          supportedModes: ['text-to-image'],
          costTier: 'standard',
        },
        {
          id: 'relay-nb2-alias-only',
          name: 'Relay NB2 Alias',
          displayName: 'Relay NB2 Alias',
          providerId: 'compat-img',
          providerKind: 'openai-compatible',
          modality: 'image',
          categories: ['TEXT-TO-IMAGE'],
          supportedModes: ['text-to-image'],
          aliases: ['nano-banana-2'],
          costTier: 'standard',
        },
      ],
    });
    await assert.rejects(
      () => studio.providers.resolveModel('google/nano-banana-2/text-to-image', 'image', 'atlascloud'),
      (err: unknown) =>
        err instanceof NoAccountModelError &&
        err.modality === 'image' &&
        err.providerId === 'atlascloud' &&
        err.providerName === 'AtlasCloud' &&
        /AtlasCloud API [Kk]ey/.test(err.message),
    );
    await assert.rejects(
      () => studio.providers.resolveModel('nano-banana-2', 'image', 'atlascloud'),
      (err: unknown) =>
        err instanceof NoAccountModelError &&
        err.modality === 'image' &&
        err.providerId === 'atlascloud' &&
        err.providerName === 'AtlasCloud' &&
        /AtlasCloud API [Kk]ey/.test(err.message),
    );
    // Explicit keyless non-AtlasCloud providers (DeepSeek text, enabled keyless Fal video) never silently fall back.
    await studio.providers.upsertProvider({ id: 'deepseek', enabled: true, apiKey: '' });
    await assert.rejects(
      () => studio.providers.resolveModel('deepseek-chat', 'text', 'deepseek'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /DeepSeek API key/i.test(err.message),
    );
    await studio.providers.upsertProvider({ id: 'fal', enabled: true, apiKey: '' });
    await assert.rejects(
      () => studio.providers.resolveModel('magi-2', 'video', 'fal'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /fal\.ai API key/i.test(err.message),
    );
    await studio.providers.upsertProvider({ id: 'deepseek', enabled: false, apiKey: '' });
    await studio.providers.upsertProvider({ id: 'fal', enabled: false, apiKey: '' });

    // Even with OpenDesign disabled (and AtlasCloud keyless or disabled), explicit providerId=atlascloud + model
    // never silently reroutes to compat-img.
    await studio.providers.upsertProvider({ id: 'opendesign-account', enabled: false });
    await assert.rejects(
      () => studio.providers.resolveModel('google/nano-banana-2/text-to-image', 'image', 'atlascloud'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /AtlasCloud API key/i.test(err.message),
    );
    await studio.providers.upsertProvider({ id: 'atlascloud', enabled: false, apiKey: '' });
    await assert.rejects(
      () => studio.providers.resolveModel('google/nano-banana-2/text-to-image', 'image', 'atlascloud'),
      (err: unknown) =>
        err instanceof MissingProviderCredentialsError && /AtlasCloud is disabled/i.test(err.message),
    );
    await studio.providers.upsertProvider({ id: 'atlascloud', enabled: true, apiKey: '' });
    await studio.providers.upsertProvider({ id: 'opendesign-account', enabled: true });
    await studio.providers.deleteProvider('compat-img');

    const { project, canvas } = await studio.store.createProject({ name: 'TV36' });
    await studio.store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'node-tv36-atlas',
          type: 'image',
          position: { x: 320, y: 180 },
          data: {
            label: 'TV36',
            nodeType: 'image',
            status: 'idle',
            model: 'google/nano-banana-2/text-to-image',
            providerId: 'atlascloud',
            mode: 'text-to-image',
            aspectRatio: '9:16',
            resolution: '1K',
            prompt: 'red ball',
          },
        },
        {
          id: 'node-tv36-ark',
          type: 'image',
          position: { x: 760, y: 180 },
          data: {
            label: 'Ark Image',
            nodeType: 'image',
            status: 'idle',
            model: 'doubao-seedream-5-0-flash-260915',
            providerId: 'volcengine-ark',
            mode: 'text-to-image',
            aspectRatio: '9:16',
            resolution: '2K',
            prompt: 'red ball',
          },
        },
      ],
      edges: [],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(12_000);
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('opentv.locale', 'zh-CN');
    });

    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin) return void request.abort();
      if (target.pathname === '/api/agents') {
        return void request.respond({
          contentType: 'application/json',
          body: JSON.stringify({
            agents: [{ id: 'opentv-native', label: 'OpenDesign TV Native', installed: true, models: [] }],
          }),
        });
      }
      return void request.continue();
    });

    const capture = async (name: string) => {
      if (!artifactsDir) return;
      await mkdir(artifactsDir, { recursive: true });
      await page.screenshot({ path: path.join(artifactsDir, `${name}.png`) as `${string}.png` });
    };

    const openCanvasAndSelect = async (nodeId: string) => {
      await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(`[data-id="${nodeId}"]`, { visible: true });
      await page.evaluate((nid) => {
        const el = document.querySelector<HTMLElement>(`[data-id="${nid}"]`);
        el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }, nodeId);
      await page.waitForSelector(
        `[data-node-id="${nodeId}"] .otv-param-dock[data-catalog-state="ready"] [data-testid="dock-run-btn"]`,
        { visible: true },
      );
    };

    const runAtlas = async (expected: string, reached: () => boolean) => {
      // Canvas auto-fit can move the dock between Puppeteer's hit test and mouse dispatch.
      const clicked = await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[data-node-id="node-tv36-atlas"] [data-testid="dock-run-btn"]:enabled',
        );
        if (!button?.checkVisibility()) return false;
        button.click();
        return true;
      });
      assert.ok(clicked, `Go AtlasCloud: expected a visible, enabled Run button before ${expected}`);
      try {
        await page.waitForFunction(reached);
      } catch (error) {
        if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
        assert.fail(`Go AtlasCloud: timed out waiting for ${expected} (AtlasCloud requests: ${atlasImageHits}, OpenDesign requests: ${odMediaGenerateHits})`);
      }
    };

    // 1. Go workspace, AtlasCloud enabled & keyless: MUST explicitly mention AtlasCloud API Key + keep Configure Key button.
    await openCanvasAndSelect('node-tv36-atlas');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const goEmptyBanner = await page.$eval('[data-testid="dock-model-unavailable-banner"]', (el) => el.textContent ?? '');
    assert.match(goEmptyBanner, /Nano Banana 2/);
    assert.match(goEmptyBanner, /AtlasCloud API Key/);
    assert.match(goEmptyBanner, /配置自带 Key/);
    assert.doesNotMatch(goEmptyBanner, /当前 OpenDesign 账号没有可用的图片模型/);
    const goEmptyDisabled = await page.$eval('[data-testid="dock-run-btn"]', (el) => (el as HTMLButtonElement).disabled);
    assert.equal(goEmptyDisabled, true);
    assert.equal(atlasImageHits, 0);
    await capture('opend-7219-01-go-empty');

    // Verify clicking "配置自带 Key" opens Settings -> Model Providers.
    await page.evaluate(() => {
      const btn = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[data-testid="dock-model-unavailable-banner"] button'),
      ).find((el) => /配置自带 Key/.test(el.textContent ?? ''));
      if (!btn) throw new Error('Missing 配置自带 Key button');
      btn.click();
    });
    await page.waitForSelector('[data-testid="settings-providers-panel"]', { visible: true });

    // 2. Go workspace, explicit volcengine-ark image node (keyless): names Volcengine Ark API Key.
    await openCanvasAndSelect('node-tv36-ark');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const goArkBanner = await page.$eval('[data-testid="dock-model-unavailable-banner"]', (el) => el.textContent ?? '');
    assert.match(goArkBanner, /Volcengine Ark/);
    assert.match(goArkBanner, /API Key/);
    assert.match(goArkBanner, /配置自带 Key/);
    await capture('opend-7219-02-go-ark-empty');

    // 3. Invalid AtlasCloud key -> 1 request returns 401, prompt preserved.
    await studio.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      baseUrl: `${mockApiUrl}/atlas`,
      apiKey: invalidAtlasKey,
    });
    await openCanvasAndSelect('node-tv36-atlas');
    assert.equal(await page.$('[data-testid="dock-model-unavailable-banner"]'), null);
    assert.equal(await page.$eval('[data-testid="dock-run-btn"]', (el) => (el as HTMLButtonElement).disabled), false);
    await runAtlas('invalid key rejection (401)', () => {
      const nodeEl = document.querySelector('[data-id="node-tv36-atlas"]');
      const alertText = nodeEl?.querySelector('[role="alert"]')?.textContent ?? '';
      return Boolean(
        alertText.includes('API Key') ||
          alertText.includes('API key') ||
          nodeEl?.textContent?.includes('401') ||
          document.body.textContent?.includes('Invalid API key'),
      );
    });
    assert.equal(atlasImageHits, 1);
    assert.equal(odMediaGenerateHits, 0);
    const after401Node = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find((n) => n.id === 'node-tv36-atlas')!;
    assert.equal(after401Node.data.prompt, 'red ball');
    assert.equal(after401Node.data.status, 'error');
    await capture('opend-7219-03-go-invalid-401');

    // 4. Valid AtlasCloud key -> 2nd request succeeds (200), output image saved & prompt preserved.
    await studio.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      baseUrl: `${mockApiUrl}/atlas`,
      apiKey: validAtlasKey,
    });
    await openCanvasAndSelect('node-tv36-atlas');
    await runAtlas('generated image with valid key (200)', () =>
      Boolean(document.querySelector('[data-id="node-tv36-atlas"] img')),
    );
    assert.equal(atlasImageHits, 2);
    assert.equal(odMediaGenerateHits, 0);
    const after200Node = (await studio.store.getCanvas(project.id, canvas.id)).nodes.find((n) => n.id === 'node-tv36-atlas')!;
    assert.equal(after200Node.data.prompt, 'red ball');
    assert.equal(after200Node.data.status, 'completed');
    assert.equal(after200Node.data.outputAssets?.length, 1);
    await capture('opend-7219-04-go-valid-200');

    // 5. Clear AtlasCloud key & reopen -> again names AtlasCloud API Key, 0 new requests, prompt & image preserved.
    await studio.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      baseUrl: `${mockApiUrl}/atlas`,
      apiKey: '',
    });
    await openCanvasAndSelect('node-tv36-atlas');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const goRemovedBanner = await page.$eval('[data-testid="dock-model-unavailable-banner"]', (el) => el.textContent ?? '');
    assert.match(goRemovedBanner, /Nano Banana 2/);
    assert.match(goRemovedBanner, /AtlasCloud API Key/);
    assert.match(goRemovedBanner, /配置自带 Key/);
    assert.equal(await page.$eval('[data-testid="dock-run-btn"]', (el) => (el as HTMLButtonElement).disabled), true);
    assert.equal(atlasImageHits, 2, 'clearing key and reopening must trigger zero new generation requests');
    assert.equal(odMediaGenerateHits, 0);
    assert.ok(await page.$('[data-id="node-tv36-atlas"] img'), 'generated output image must remain preserved');
    await capture('opend-7219-05-go-removed');

    // 6. Free workspace comparison (has Nano Banana 3 Lite, no Nano Banana 2 standard) -> consistent AtlasCloud API Key notice + Lite suggestion.
    await studio.providers.setActiveOpenDesignWorkspace('ws_free');
    clearOpenDesignCaches();
    await openCanvasAndSelect('node-tv36-atlas');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const freeEmptyBanner = await page.$eval('[data-testid="dock-model-unavailable-banner"]', (el) => el.textContent ?? '');
    assert.match(freeEmptyBanner, /Nano Banana 2/);
    assert.match(freeEmptyBanner, /AtlasCloud API Key/);
    assert.match(freeEmptyBanner, /Nano Banana 3 Lite/);
    assert.match(freeEmptyBanner, /配置自带 Key/);
    assert.equal(await page.$eval('[data-testid="dock-run-btn"]', (el) => (el as HTMLButtonElement).disabled), true);
    assert.equal(atlasImageHits, 2);
    assert.equal(odMediaGenerateHits, 0);
    await capture('opend-7219-06-free-empty');
  });
});
