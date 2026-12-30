import { createTestViteModuleLoader } from './helpers/vite-loader.ts';
import { clickVisibleElement, openDockPopoverTarget } from './helpers/dock-popover.ts';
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
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { launchBrowser } from './helpers/browser.ts';
import { createServer as createStudio } from '../server/index.ts';
import { clearOpenDesignCaches } from '../server/providers/opendesign.ts';
import { loadLocalEnvOnce } from '../server/providers/store.ts';
import type {
  AccountStatus,
  CanvasDocument,
  CanvasNode,
  ModelCatalogWarning,
  ModelDescriptor,
  ProviderConfig,
} from '../shared/types.ts';
import {
  canQuoteAudioModel,
  evaluateCanvasNodeAvailability,
  evaluateNodeModelAvailability,
  nodeUsesOpenDesignAccount,
  resolveAccountCatalogState,
  resolveMappedOpenDesignModel,
  shouldShowCatalogErrorNotice,
} from '../web/src/components/canvas/nodeModelAvailability.ts';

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

function createSilentWavBuffer(durationSec = 1.5, sampleRate = 8000): Buffer {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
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

const ELEVENLABS_TTS: ModelDescriptor = {
  id: 'opendesign:elevenlabs-v3',
  name: 'ElevenLabs v3',
  displayName: 'ElevenLabs v3',
  providerId: 'opendesign-account',
  providerKind: 'opendesign-account',
  modality: 'audio',
  categories: ['TEXT-TO-SPEECH'],
  supportedModes: ['text-to-speech'],
  costTier: 'standard',
  available: true,
};

const NANO_BANANA_IMAGE: ModelDescriptor = {
  id: 'opendesign:nano-banana-3',
  name: 'Nano Banana 3',
  displayName: 'Nano Banana 3',
  providerId: 'opendesign-account',
  providerKind: 'opendesign-account',
  modality: 'image',
  categories: ['TEXT-TO-IMAGE'],
  supportedModes: ['text-to-image'],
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

const ATLAS_TTS_READY: ModelDescriptor = {
  ...ATLAS_TTS_KEYLESS,
  available: true,
  disabledReason: undefined,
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

describe('OPEND-7183 node model availability & catalog state guard', () => {
  it('OPEND-7213: refuses prices from a different model or an ambiguous provider', () => {
    const model = 'elevenlabs/v4-turbo/text-to-speech';
    const byok = { ...ELEVENLABS_TTS, id: model, providerId: 'byok', providerKind: 'openai-compatible' as const };
    assert.equal(canQuoteAudioModel({ model }, ELEVENLABS_TTS, [byok, ELEVENLABS_TTS]), false);
    const sameId = { ...byok, id: 'elevenlabs-v3' };
    assert.equal(canQuoteAudioModel({ model: sameId.id }, ELEVENLABS_TTS, [sameId, ELEVENLABS_TTS]), false);
    assert.equal(canQuoteAudioModel({ model: sameId.id, providerId: 'byok' }, sameId, [sameId, ELEVENLABS_TTS]), true);
    assert.equal(canQuoteAudioModel({ model: 'byteplus-tts-2' }, ELEVENLABS_TTS, [ELEVENLABS_TTS]), false);
    assert.equal(canQuoteAudioModel({ model: 'byteplus-tts-2' }, BYTEPLUS_TTS, [BYTEPLUS_TTS]), true);
  });

  it('strictly distinguishes loading, error (HTTP/upstream warning), and ready catalog states', () => {
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: false,
        modelsStatus: 'loading',
        modelWarnings: [],
        modality: 'audio',
      }),
      'loading',
    );
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: false,
        modelsStatus: 'error',
        modelWarnings: [],
        modality: 'audio',
      }),
      'error',
    );
    const mediaWarning: ModelCatalogWarning[] = [
      {
        providerId: 'opendesign-account',
        code: 'media_catalog_failed',
        message: 'Failed to load OpenDesign media models (HTTP 503).',
      },
    ];
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: mediaWarning,
        modality: 'audio',
      }),
      'error',
    );
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: mediaWarning,
        modality: 'image',
      }),
      'error',
    );
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: mediaWarning,
        modality: 'video',
      }),
      'error',
    );
    // Media catalog failure must not mark text catalog as failed.
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: mediaWarning,
        modality: 'text',
      }),
      'ready',
    );
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        modality: 'audio',
      }),
      'ready',
    );
  });

  it('blocks old opendesign:byteplus-tts-2 audio node when HTTP 200 catalog returns only magi-2 (0 audio models)', () => {
    const node = makeAudioNode();
    const res = evaluateNodeModelAvailability({
      node,
      nodeModality: 'audio',
      modelId: node.data.model,
      models: [MAGI_VIDEO, ATLAS_TTS_KEYLESS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });

    assert.equal(res.ready, false);
    assert.equal(res.catalogState, 'ready');
    assert.equal(res.kind, 'missing_account_modality');
    assert.equal(res.canSwitchWorkspace, true);
    assert.equal(res.suggestedModel, undefined);
    assert.match(res.reason, /当前 OpenDesign 账号没有可用的音频模型/);
    assert.match(res.reason, /工作区/);
    assert.match(res.reason, /自带 Key/);
  });

  it('blocks old opendesign:byteplus-tts-2 when workspace has another audio model and suggests switching', () => {
    const node = makeAudioNode();
    const res = evaluateNodeModelAvailability({
      node,
      nodeModality: 'audio',
      modelId: node.data.model,
      models: [MAGI_VIDEO, ELEVENLABS_TTS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });

    assert.equal(res.ready, false);
    assert.equal(res.catalogState, 'ready');
    assert.equal(res.kind, 'account_model_not_in_catalog');
    assert.equal(res.suggestedModel?.id, 'opendesign:elevenlabs-v3');
    assert.equal(res.canSwitchWorkspace, false);
  });

  it('applies identical availability checks to image and video media nodes', () => {
    const imageNode = makeImageNode();
    const imageRes = evaluateNodeModelAvailability({
      node: imageNode,
      nodeModality: 'image',
      modelId: imageNode.data.model,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(imageRes.ready, false);
    assert.equal(imageRes.kind, 'missing_account_modality');

    const missingVideoNode = makeVideoNode();
    const missingVideoRes = evaluateNodeModelAvailability({
      node: missingVideoNode,
      nodeModality: 'video',
      modelId: missingVideoNode.data.model,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(missingVideoRes.ready, false);
    assert.equal(missingVideoRes.kind, 'account_model_not_in_catalog');
    assert.equal(missingVideoRes.suggestedModel?.id, 'opendesign:magi-2');

    const okVideoNode = makeVideoNode({ model: 'opendesign:magi-2' });
    const okVideoRes = evaluateNodeModelAvailability({
      node: okVideoNode,
      nodeModality: 'video',
      modelId: okVideoNode.data.model,
      currentModel: MAGI_VIDEO,
      mappedOpenDesignModel: MAGI_VIDEO,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(okVideoRes.ready, true);
    assert.equal(okVideoRes.catalogState, 'ready');
  });

  it('never falsely locks nodes while catalog is loading or when catalog request fails', () => {
    const audioNode = makeAudioNode();
    const atlasAudioNode = makeAudioNode({
      model: 'google/gemini-2.5-flash-tts',
      providerId: 'atlascloud',
    });

    for (const node of [audioNode, atlasAudioNode]) {
      const loadingRes = evaluateNodeModelAvailability({
        node,
        nodeModality: 'audio',
        modelId: node.data.model,
        currentModel: node === atlasAudioNode ? ATLAS_TTS_KEYLESS : undefined,
        models: [ATLAS_TTS_KEYLESS],
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: false,
        modelsStatus: 'loading',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(loadingRes.ready, true, 'must not lock while loading');
      assert.equal(loadingRes.catalogState, 'loading');

      const upstreamErrRes = evaluateNodeModelAvailability({
        node,
        nodeModality: 'audio',
        modelId: node.data.model,
        currentModel: node === atlasAudioNode ? ATLAS_TTS_KEYLESS : undefined,
        models: [ATLAS_TTS_KEYLESS],
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [
          {
            providerId: 'opendesign-account',
            code: 'media_catalog_failed',
            message: 'HTTP 503',
          },
        ],
        isZh: true,
      });
      assert.equal(upstreamErrRes.ready, true, 'must not lock on upstream media_catalog_failed');
      assert.equal(upstreamErrRes.catalogState, 'error');

      const httpErrRes = evaluateNodeModelAvailability({
        node,
        nodeModality: 'audio',
        modelId: node.data.model,
        currentModel: node === atlasAudioNode ? ATLAS_TTS_KEYLESS : undefined,
        models: [ATLAS_TTS_KEYLESS],
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        accountStatus: SIGNED_IN_MULTI_WS,
        standalone: true,
        modelsLoaded: false,
        modelsStatus: 'error',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(httpErrRes.ready, true, 'must not lock on local /api/models HTTP error');
      assert.equal(httpErrRes.catalogState, 'error');
    }

    assert.equal(nodeUsesOpenDesignAccount(audioNode, SIGNED_IN_MULTI_WS, [OD_PROVIDER, ATLAS_NO_KEY]), true);
    assert.equal(nodeUsesOpenDesignAccount(atlasAudioNode, SIGNED_IN_MULTI_WS, [OD_PROVIDER, ATLAS_WITH_KEY]), false);
  });

  it('recovers automatically after workspace switch, model change, or BYOK key configuration', () => {
    const audioNode = makeAudioNode();

    // 1. Switch to authorized workspace containing byteplus-tts-2
    const wsRecovered = evaluateNodeModelAvailability({
      node: audioNode,
      nodeModality: 'audio',
      modelId: audioNode.data.model,
      currentModel: BYTEPLUS_TTS,
      mappedOpenDesignModel: BYTEPLUS_TTS,
      models: [MAGI_VIDEO, BYTEPLUS_TTS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: { ...SIGNED_IN_MULTI_WS, workspaceId: 'ws-team-pro', plan: 'Pro' },
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(wsRecovered.ready, true);

    // 2. Configure AtlasCloud BYOK key while node is still pinned to opendesign:byteplus-tts-2 -> suggests BYOK model
    const byokConfiguredStillPinned = evaluateNodeModelAvailability({
      node: audioNode,
      nodeModality: 'audio',
      modelId: audioNode.data.model,
      models: [MAGI_VIDEO, ATLAS_TTS_READY],
      providers: [OD_PROVIDER, ATLAS_WITH_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(byokConfiguredStillPinned.ready, false);
    assert.equal(byokConfiguredStillPinned.suggestedModel?.id, 'google/gemini-2.5-flash-tts');

    // 3. Switch node to the configured BYOK model -> ready!
    const byokNode = makeAudioNode({
      model: 'google/gemini-2.5-flash-tts',
      providerId: 'atlascloud',
    });
    const byokRecovered = evaluateNodeModelAvailability({
      node: byokNode,
      nodeModality: 'audio',
      modelId: byokNode.data.model,
      currentModel: ATLAS_TTS_READY,
      models: [MAGI_VIDEO, ATLAS_TTS_READY],
      providers: [OD_PROVIDER, ATLAS_WITH_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(byokRecovered.ready, true);
  });

  it('preserves signed-out BYOK setup flow (OPEND-7131) and blocks signed-out opendesign:* pins', () => {
    const signedOut: AccountStatus = {
      signedIn: false,
      mode: 'opendesign',
      connectorInstalled: false,
      checkedAt: '2026-12-16T00:00:00.000Z',
    };

    const atlasNode = makeAudioNode({
      model: 'google/gemini-2.5-flash-tts',
      providerId: 'atlascloud',
    });
    const signedOutAtlas = evaluateNodeModelAvailability({
      node: atlasNode,
      nodeModality: 'audio',
      modelId: atlasNode.data.model,
      currentModel: ATLAS_TTS_KEYLESS,
      models: [ATLAS_TTS_KEYLESS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: signedOut,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(signedOutAtlas.ready, true);

    const odNode = makeAudioNode();
    const signedOutOd = evaluateNodeModelAvailability({
      node: odNode,
      nodeModality: 'audio',
      modelId: odNode.data.model,
      models: [ATLAS_TTS_KEYLESS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: signedOut,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(signedOutOd.ready, false);
    assert.equal(signedOutOd.requiresSignIn, true);
  });

  it('blocks catalog models marked available: false and incompatible audio sub-modes', () => {
    const disabledImg: ModelDescriptor = {
      ...NANO_BANANA_IMAGE,
      available: false,
      disabledReason: 'Requires Pro plan',
    };
    const imgNode = makeImageNode();
    const disabledRes = evaluateNodeModelAvailability({
      node: imgNode,
      nodeModality: 'image',
      modelId: imgNode.data.model,
      currentModel: disabledImg,
      models: [disabledImg, MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(disabledRes.ready, false);

    // BytePlus TTS model used in SFX mode when catalog has BytePlus TTS only -> blocked with no self-suggestion
    const sfxOnTtsNode = makeAudioNode({
      model: 'opendesign:byteplus-tts-2',
      mode: 'text-to-sfx',
      audioTrackKind: 'sfx',
    });
    const noSfxRes = evaluateNodeModelAvailability({
      node: sfxOnTtsNode,
      nodeModality: 'audio',
      modelId: sfxOnTtsNode.data.model,
      currentModel: BYTEPLUS_TTS,
      mappedOpenDesignModel: BYTEPLUS_TTS,
      models: [BYTEPLUS_TTS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(noSfxRes.ready, false);
    assert.equal(noSfxRes.kind, 'missing_account_modality');
    assert.equal(
      noSfxRes.suggestedModel,
      undefined,
      'must never suggest the failing TTS model itself for SFX mode',
    );

    // When workspace DOES have an SFX model while node is pinned to TTS -> account_model_mode_unsupported + suggests SFX model
    const elevenLabsSfx: ModelDescriptor = {
      id: 'opendesign:elevenlabs-sound-v3',
      name: 'ElevenLabs Sound Effects',
      displayName: 'ElevenLabs Sound Effects',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      modality: 'audio',
      categories: ['TEXT-TO-SFX'],
      supportedModes: ['text-to-sfx'],
      costTier: 'standard',
      available: true,
    };
    const modeMismatchRes = evaluateNodeModelAvailability({
      node: sfxOnTtsNode,
      nodeModality: 'audio',
      modelId: sfxOnTtsNode.data.model,
      currentModel: BYTEPLUS_TTS,
      mappedOpenDesignModel: BYTEPLUS_TTS,
      models: [BYTEPLUS_TTS, elevenLabsSfx],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(modeMismatchRes.ready, false);
    assert.equal(modeMismatchRes.kind, 'account_model_mode_unsupported');
    assert.equal(modeMismatchRes.suggestedModel?.id, 'opendesign:elevenlabs-sound-v3');
  });

  it('never locks opendesign:* nodes during cold-start accountStatus=null or transient account error, or during retry loading', () => {
    const odAudio = makeAudioNode();

    // Cold-start bootstrap (accountStatus === null)
    const coldStart = evaluateNodeModelAvailability({
      node: odAudio,
      nodeModality: 'audio',
      modelId: odAudio.data.model,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: null,
      standalone: true,
      modelsLoaded: false,
      modelsStatus: 'loading',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(coldStart.ready, true);
    assert.equal(coldStart.catalogState, 'loading');

    // Transient /api/account/status probe failure (signedIn=false with error)
    const accountProbeError = evaluateNodeModelAvailability({
      node: odAudio,
      nodeModality: 'audio',
      modelId: odAudio.data.model,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: {
        signedIn: false,
        mode: 'opendesign',
        connectorInstalled: true,
        checkedAt: '2026-12-16T00:00:00.000Z',
        error: 'ECONNREFUSED',
      },
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(accountProbeError.ready, true);
    assert.equal(accountProbeError.catalogState, 'error');

    // Retry loading while modelsLoaded was previously true
    assert.equal(
      resolveAccountCatalogState({
        modelsLoaded: true,
        modelsStatus: 'loading',
        modelWarnings: [],
        modality: 'audio',
      }),
      'loading',
    );
  });

  it('OPEND-7190: legacy HappyWan nodes can run ordinary video input but cannot request unsupported extension', () => {
    const ready = (mode?: string) => evaluateCanvasNodeAvailability({
      node: makeVideoNode({ model: 'alibaba/happywan/video-extend', providerId: 'atlascloud', mode }),
      models: [{ ...MAGI_VIDEO, id: 'opendesign:happywan', supportedModes: ['video-to-video'] }],
      providers: [OD_PROVIDER, ATLAS_NO_KEY], accountStatus: SIGNED_IN_SINGLE_WS,
      modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [], isZh: false,
    }).ready;
    assert.equal(ready(), true);
    assert.equal(ready('video-to-video'), true);
    assert.equal(ready('video-extend'), false);
  });

  it('maps aliases with mode filtering, excludes fal/wavespeed from OD mapping, and respects disabled OpenDesign + BYOK text', () => {
    const videoNode = makeVideoNode({ model: 'magi2', providerId: 'atlascloud', mode: 'image-to-video' });
    const mappedAlias = resolveMappedOpenDesignModel({
      node: videoNode,
      nodeModality: 'video',
      modelId: 'magi2',
      odModelsForModality: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
    });
    assert.equal(mappedAlias?.id, 'opendesign:magi-2');

    // Keyless AtlasCloud TTS preset with incompatible SFX mode must NOT map to OD TTS
    const sfxAtlasNode = makeAudioNode({
      model: 'google/gemini-2.5-flash-tts',
      providerId: 'atlascloud',
      mode: 'text-to-sfx',
      audioTrackKind: 'sfx',
    });
    const mappedSfx = resolveMappedOpenDesignModel({
      node: sfxAtlasNode,
      nodeModality: 'audio',
      modelId: sfxAtlasNode.data.model,
      odModelsForModality: [BYTEPLUS_TTS],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
    });
    assert.equal(mappedSfx, undefined);

    // fal:* model must never map to OD and gives Fal API key guidance (not OD catalog message)
    const falProvider: ProviderConfig = {
      id: 'fal',
      kind: 'fal',
      name: 'Fal',
      enabled: true,
      hasApiKey: false,
    };
    const falNode = makeVideoNode({ model: 'fal:magi-2', providerId: 'fal' });
    assert.equal(
      resolveMappedOpenDesignModel({
        node: falNode,
        nodeModality: 'video',
        modelId: falNode.data.model,
        odModelsForModality: [MAGI_VIDEO],
        providers: [OD_PROVIDER, falProvider],
        accountStatus: SIGNED_IN_SINGLE_WS,
      }),
      undefined,
    );
    const falCheck = evaluateNodeModelAvailability({
      node: falNode,
      nodeModality: 'video',
      modelId: falNode.data.model,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, falProvider],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(falCheck.ready, false);
    assert.match(falCheck.reason, /Fal API Key/);
    assert.doesNotMatch(falCheck.reason, /OpenDesign 工作区目录/);

    // Signed-in user who disabled opendesign-account and uses DeepSeek BYOK for text is NOT locked
    const disabledOd: ProviderConfig = { ...OD_PROVIDER, enabled: false };
    const deepseekProvider: ProviderConfig = {
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      hasApiKey: true,
    };
    const scriptNode: CanvasNode = {
      id: 'node-script-1',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Script',
        nodeType: 'script',
        status: 'idle',
        model: 'deepseek/deepseek-v3',
        providerId: 'atlascloud',
        prompt: 'Write a scene',
      },
    };
    const byokTextCheck = evaluateNodeModelAvailability({
      node: scriptNode,
      nodeModality: 'text',
      modelId: scriptNode.data.model,
      models: [],
      providers: [disabledOd, ATLAS_NO_KEY, deepseekProvider],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(byokTextCheck.ready, true);
  });

  it('does not block configured BYOK text/script nodes on OpenDesign text modality gaps', () => {
    const deepseekProvider: ProviderConfig = {
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      hasApiKey: true,
    };
    const deepseekModel: ModelDescriptor = {
      id: 'deepseek/deepseek-v3',
      name: 'DeepSeek V3',
      displayName: 'DeepSeek V3',
      providerId: 'deepseek',
      providerKind: 'openai-compatible',
      modality: 'text',
      categories: ['TEXT'],
      supportedModes: ['text'],
      costTier: 'standard',
      available: true,
    };
    const baseScriptNode: CanvasNode = {
      id: 'node-script-byok',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Script',
        nodeType: 'script',
        status: 'idle',
        model: 'deepseek/deepseek-v3',
        mode: 'prompt',
        prompt: 'Write a scene',
      },
    };

    for (const providerId of [undefined, 'atlascloud'] as const) {
      const node: CanvasNode = {
        ...baseScriptNode,
        data: providerId
          ? { ...baseScriptNode.data, providerId }
          : { ...baseScriptNode.data },
      };
      const res = evaluateNodeModelAvailability({
        node,
        nodeModality: 'text',
        modelId: node.data.model,
        models: [MAGI_VIDEO],
        providers: [OD_PROVIDER, ATLAS_NO_KEY, deepseekProvider],
        accountStatus: SIGNED_IN_SINGLE_WS,
        standalone: true,
        modelsLoaded: true,
        modelsStatus: 'ready',
        modelWarnings: [],
        isZh: true,
      });
      assert.equal(
        res.ready,
        true,
        `providerId=${String(providerId)} must honor configured compatible text provider`,
      );
    }

    // Text node whose resolved currentModel is an enabled configured non-OpenDesign provider model.
    const textNode: CanvasNode = {
      id: 'node-text-byok',
      type: 'text',
      position: { x: 0, y: 0 },
      data: {
        label: 'Text',
        nodeType: 'text',
        status: 'idle',
        model: 'deepseek/deepseek-v3',
        providerId: 'deepseek',
        mode: 'llm',
        prompt: 'Write a scene',
      },
    };
    const resolved = evaluateCanvasNodeAvailability({
      node: textNode,
      models: [MAGI_VIDEO, deepseekModel],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, deepseekProvider],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(resolved.ready, true);
  });

  it('never suggests OpenDesign models that do not support the requested mode', () => {
    const flfNode = makeVideoNode({
      model: 'opendesign:missing-video-model',
      providerId: 'opendesign-account',
      mode: 'first-last-frame',
    });
    const noByokRes = evaluateNodeModelAvailability({
      node: flfNode,
      nodeModality: 'video',
      modelId: flfNode.data.model,
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(noByokRes.ready, false);
    assert.equal(noByokRes.kind, 'account_model_not_in_catalog');
    assert.equal(
      noByokRes.suggestedModel,
      undefined,
      'must not suggest basic magi-2 for first-last-frame',
    );

    const byokFlfModel: ModelDescriptor = {
      id: 'atlas/first-last-video',
      name: 'First Last BYOK',
      displayName: 'First Last BYOK',
      providerId: 'atlascloud',
      providerKind: 'atlascloud',
      modality: 'video',
      categories: ['FIRST-LAST-FRAME'],
      supportedModes: ['first-last-frame'],
      costTier: 'standard',
      available: true,
    };
    const byokRes = evaluateNodeModelAvailability({
      node: flfNode,
      nodeModality: 'video',
      modelId: flfNode.data.model,
      models: [MAGI_VIDEO, byokFlfModel],
      providers: [OD_PROVIDER, ATLAS_WITH_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(byokRes.ready, false);
    assert.equal(byokRes.kind, 'account_model_not_in_catalog');
    assert.equal(byokRes.suggestedModel?.id, 'atlas/first-last-video');

    const i2iNode = makeImageNode({
      model: 'opendesign:missing-image-model',
      providerId: 'opendesign-account',
      mode: 'image-to-image',
    });
    const i2iRes = evaluateNodeModelAvailability({
      node: i2iNode,
      nodeModality: 'image',
      modelId: i2iNode.data.model,
      models: [NANO_BANANA_IMAGE],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_SINGLE_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(i2iRes.ready, false);
    assert.equal(i2iRes.kind, 'account_model_not_in_catalog');
    assert.equal(
      i2iRes.suggestedModel,
      undefined,
      'must not suggest text-to-image nano-banana-3 for image-to-image',
    );
  });

  it('shows catalog error notice for transient account probe failures on pinned opendesign:* nodes', () => {
    const odAudio = makeAudioNode();
    const probeErrorStatus: AccountStatus = {
      signedIn: false,
      mode: 'opendesign',
      connectorInstalled: true,
      checkedAt: '2026-12-16T00:00:00.000Z',
      error: 'ECONNREFUSED',
    };
    const availability = evaluateNodeModelAvailability({
      node: odAudio,
      nodeModality: 'audio',
      modelId: odAudio.data.model,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: probeErrorStatus,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(availability.ready, true);
    assert.equal(availability.catalogState, 'error');
    assert.equal(
      shouldShowCatalogErrorNotice({
        node: odAudio,
        availability,
        accountStatus: probeErrorStatus,
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        modelId: odAudio.data.model,
        modelsStatus: 'ready',
      }),
      true,
    );

    const deepseekProvider: ProviderConfig = {
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      enabled: true,
      baseUrl: 'https://api.deepseek.com/v1',
      hasApiKey: true,
    };
    const byokScriptNode: CanvasNode = {
      id: 'node-script-notice',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Script',
        nodeType: 'script',
        status: 'idle',
        model: 'deepseek/deepseek-v3',
        mode: 'prompt',
        prompt: 'Write a scene',
      },
    };
    const modelsErrorAvailability = evaluateNodeModelAvailability({
      node: byokScriptNode,
      nodeModality: 'text',
      modelId: byokScriptNode.data.model,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY, deepseekProvider],
      accountStatus: probeErrorStatus,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'error',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(modelsErrorAvailability.ready, true);
    assert.equal(
      shouldShowCatalogErrorNotice({
        node: byokScriptNode,
        availability: modelsErrorAvailability,
        accountStatus: probeErrorStatus,
        providers: [OD_PROVIDER, ATLAS_NO_KEY, deepseekProvider],
        modelId: byokScriptNode.data.model,
        modelsStatus: 'error',
      }),
      false,
      'configured BYOK text node should not show OpenDesign catalog notice',
    );
    const plainTextNode: CanvasNode = {
      id: 'node-plain-text',
      type: 'text',
      position: { x: 0, y: 0 },
      data: { label: 'Plain', nodeType: 'text', status: 'idle', prompt: 'hello' },
    };
    const plainAvailability = evaluateNodeModelAvailability({
      node: plainTextNode,
      nodeModality: 'text',
      modelId: undefined,
      models: [],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: probeErrorStatus,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'error',
      modelWarnings: [],
      isZh: true,
    });
    assert.equal(
      shouldShowCatalogErrorNotice({
        node: plainTextNode,
        availability: plainAvailability,
        accountStatus: probeErrorStatus,
        providers: [OD_PROVIDER, ATLAS_NO_KEY],
        modelsStatus: 'error',
      }),
      false,
      'locally-only plain text node should not show catalog notice',
    );
  });

  it('keeps keyless fal: and wavespeed: nodes blocked during catalog loading and error states', () => {
    const falProvider: ProviderConfig = {
      id: 'fal',
      kind: 'fal',
      name: 'Fal',
      enabled: true,
      hasApiKey: false,
    };
    const wavespeedProvider: ProviderConfig = {
      id: 'wavespeed',
      kind: 'wavespeed',
      name: 'WaveSpeed',
      enabled: true,
      hasApiKey: false,
    };
    const cases = [
      {
        node: makeVideoNode({ model: 'fal:magi-2', providerId: 'fal' }),
        provider: falProvider,
        label: 'fal',
      },
      {
        node: makeVideoNode({ model: 'wavespeed:magi-2', providerId: 'wavespeed' }),
        provider: wavespeedProvider,
        label: 'wavespeed',
      },
    ];
    for (const item of cases) {
      for (const state of [
        { modelsLoaded: false, modelsStatus: 'loading' as const },
        { modelsLoaded: true, modelsStatus: 'error' as const },
      ]) {
        const res = evaluateNodeModelAvailability({
          node: item.node,
          nodeModality: 'video',
          modelId: item.node.data.model,
          models: [MAGI_VIDEO],
          providers: [OD_PROVIDER, item.provider],
          accountStatus: SIGNED_IN_SINGLE_WS,
          standalone: true,
          modelsLoaded: state.modelsLoaded,
          modelsStatus: state.modelsStatus,
          modelWarnings: [],
          isZh: true,
        });
        assert.equal(res.ready, false, `${item.label} must stay blocked during ${state.modelsStatus}`);
        assert.equal(res.kind, 'byok_model_unavailable');
        assert.match(res.reason, /API Key/);
      }
    }
  });

  it('guards runWorkflow, runFromNode and runStaleNodes against unavailable nodes without calling the API', async (t) => {
    const vite = await createTestViteModuleLoader(t);
    let session: { dispose: () => Promise<void> } | undefined;
    t.after(async () => {
      await session?.dispose();
      Reflect.deleteProperty(globalThis, 'document');
      Reflect.deleteProperty(globalThis, 'window');
    });
    Object.assign(globalThis, {
      document: { documentElement: { setAttribute() {}, style: {} } },
      window: {
        matchMedia: () => ({ matches: false }),
        setTimeout() {},
        clearTimeout() {},
        addEventListener() {},
        removeEventListener() {},
        location: { origin: 'http://localhost' },
      },
    });
    const { useAppStore, initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
    session = initializeStore({ get: () => null, set() {} });
    const { api } = await vite.ssrLoadModule('/src/api/client.ts');

    const blockedNode = makeImageNode({
      status: 'completed',
      stale: true,
      staleReason: 'upstream changed',
    });
    const plainTextNode: CanvasNode = {
      id: 'node-plain-text-2',
      type: 'text',
      position: { x: 0, y: 0 },
      data: {
        label: 'Plain text',
        nodeType: 'text',
        status: 'idle',
        prompt: 'hello',
      },
    };
    const canvasId = 'canvas-guard';
    const doc = {
      projectId: 'project-guard',
      id: canvasId,
      revision: 'r1',
      nodes: [blockedNode, plainTextNode],
      edges: [],
      updatedAt: '1',
    };
    useAppStore.setState({
      activeProjectId: 'project-guard',
      activeCanvasId: canvasId,
      canvases: { [`project-guard:${canvasId}`]: doc },
      models: [MAGI_VIDEO],
      providers: [OD_PROVIDER, ATLAS_NO_KEY],
      accountStatus: SIGNED_IN_MULTI_WS,
      standalone: true,
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      locale: 'zh-CN',
      bootstrapped: true,
      modelDefaults: {},
      toasts: [],
    });

    const calls: string[] = [];
    api.saveCanvas = async (_projectId: string, canvas: CanvasDocument) => canvas;
    api.runWorkflow = async () => {
      calls.push('runWorkflow');
      return {};
    };
    api.runNode = async () => {
      calls.push('runNode');
      return {};
    };
    useAppStore.setState({
      refreshProjectAssets: async () => {},
      refreshProjects: async () => {},
    });

    const checkWarning = () => {
      const { workflowErrors, focusNodeId, dismissWorkflowErrors } = useAppStore.getState();
      assert.equal(focusNodeId, blockedNode.id);
      assert.equal(workflowErrors.issues[0].nodeId, blockedNode.id);
      assert.match(workflowErrors.issues[0].message, /OpenDesign/);
      dismissWorkflowErrors();
    };

    await useAppStore.getState().runWorkflow({ all: true });
    assert.equal(calls.length, 0, 'runWorkflow must not call API when any target node is unavailable');
    checkWarning();
    assert.equal(
      useAppStore.getState().getActiveCanvas()?.nodes.find((n: CanvasNode) => n.id === blockedNode.id)?.data.status,
      'completed',
      'blocked workflow must not turn completed nodes into Error',
    );

    await useAppStore.getState().runFromNode(blockedNode.id);
    assert.equal(calls.length, 0, 'runFromNode must not call API when target node is unavailable');
    checkWarning();

    await useAppStore.getState().runStaleNodes();
    assert.equal(calls.length, 0, 'runStaleNodes must not call API when stale node is unavailable');
    checkWarning();

    // Sanity check: an available local-only target still runs.
    await useAppStore.getState().runWorkflow({ nodeIds: [plainTextNode.id] });
    assert.deepEqual(calls, ['runWorkflow']);

    // Multi-select "Run Selected" reflects the unavailable reason with disabled + tooltip.
    const { MultiSelectBar } = await vite.ssrLoadModule('/src/components/canvas/MultiSelectBar.tsx');
    const multiSelectMarkup = renderToStaticMarkup(
      React.createElement(MultiSelectBar, {
        selectedCount: 2,
        isZh: false,
        runDisabledReason: 'blocked reason',
        onAlign: () => {},
        onRunSelected: () => {},
        onDuplicateSelected: () => {},
        onDeleteSelected: () => {},
        onClearSelection: () => {},
      }),
    );
    assert.match(multiSelectMarkup, /disabled=""/);
    assert.match(multiSelectMarkup, /title="blocked reason"/);
  });

  it('browser E2E: blocks unavailable audio/image/video dock CTA, preserves audio playback, distinguishes loading/error, and recovers on workspace/model/BYOK switch', async (t) => {
    const chromePath = resolveChromePath();
    if (!chromePath || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      t.skip('Requires built web/dist and local Chrome binary');
      return;
    }

    // Launch Chrome before narrowing process.env so Linux CI preserves PATH / XDG_RUNTIME_DIR.
    const browser = await launchBrowser(t, {
      executablePath: chromePath,
      args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
    });

    const home = await mkdtemp(path.join(os.tmpdir(), 'opentv-7183-e2e-'));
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
    const atlasKey = randomUUID();
    const artifactsDir = originalEnv.OPENTV_TEST_SCREENSHOTS === '1' ? originalEnv.OPENTV_TEST_ARTIFACTS : undefined;

    let mediaCatalogStatus = 200;
    let mediaGenerateHits = 0;

    const workspaces = [
      {
        workspaceId: 'ws_personal_go',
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
        workspaceId: 'ws_team_pro',
        workspaceName: 'Team Pro',
        workspaceType: 'team' as const,
        role: 'member',
        memberCount: 5,
        balanceUsd: '42.8000',
        planTier: 'team',
        planStatus: 'active',
        billingInterval: 'monthly',
      },
    ];

    const upstream = createHttpServer((req, res) => {
      const url = req.url || '/';
      const auth = req.headers.authorization;
      const wsHeader = typeof req.headers['x-vela-workspace-id'] === 'string'
        ? req.headers['x-vela-workspace-id']
        : 'ws_personal_go';
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url === '/atlas/api/v1/models') return json({ data: [] });
      if (url.startsWith('/api/v1/media/generations')) {
        mediaGenerateHits += 1;
        return json({ error: 'unexpected_generation_call' }, 500);
      }
      if (url === '/api/v1/workspaces' && auth === `Bearer ${controlKey}`) {
        return json({
          items: workspaces.map((w) => ({
            ...w,
            memberStatus: 'active',
            lifecycleState: 'active',
          })),
        });
      }
      const snapMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/snapshot$/.exec(url);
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
      if (url === '/api/v1/billing/summary' && auth === `Bearer ${controlKey}`) {
        return json({ balanceUsd: workspaces[0].balanceUsd, planTier: workspaces[0].planTier });
      }
      if (url.startsWith('/api/v1/media/models') && auth === `Bearer ${controlKey}`) {
        if (mediaCatalogStatus !== 200) {
          return json({ error: 'upstream_catalog_error' }, mediaCatalogStatus);
        }
        if (wsHeader === 'ws_team_pro') {
          return json({
            models: [
              { model: 'magi-2', kind: 'video', display_name: 'Magi-2' },
              { model: 'byteplus-tts-2', kind: 'audio_speech', display_name: 'BytePlus TTS 2', description: '$0.03/1K characters' },
              { model: 'nano-banana-3', kind: 'image', display_name: 'Nano Banana 3' },
            ],
          });
        }
        // Go personal workspace: HTTP 200 with ONLY magi-2 (0 audio, 0 image models).
        return json({
          models: [{ model: 'magi-2', kind: 'video', display_name: 'Magi-2' }],
        });
      }
      if (url === '/link/v1/models' && auth === `Bearer ${runtimeKey}`) {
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
    const mockApiUrl = `http://127.0.0.1:${upAddr.port}`;

    await writeFile(
      path.join(amr, 'config.json'),
      JSON.stringify({
        profiles: {
          prod: {
            apiUrl: mockApiUrl,
            controlKey,
            runtimeKey,
            linkUrl: `${mockApiUrl}/link/v1/`,
            workspaceId: 'ws_personal_go',
            user: { id: 'u-7183', email: 'qa@example.com', displayName: 'QA User' },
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

    const { project, canvas } = await studio.store.createProject({ name: 'TV57 byteplus-tts-2' });
    const audioDir = path.join(home, 'projects', project.id, 'assets', 'audio');
    await mkdir(audioDir, { recursive: true });
    const wavBuf = createSilentWavBuffer(1.5);
    await writeFile(path.join(audioDir, 'node-audio-take-1.wav'), wavBuf);
    await writeFile(path.join(audioDir, 'node-audio-take-2.wav'), wavBuf);

    const take1Asset = {
      id: 'asset-take-1',
      name: 'node-audio-take-1.wav',
      relativePath: 'assets/audio/node-audio-take-1.wav',
      url: `/api/projects/${project.id}/files/assets/audio/node-audio-take-1.wav`,
      kind: 'audio' as const,
      mimeType: 'audio/wav',
      durationSec: 1.5,
      sizeBytes: wavBuf.length,
      createdAt: '2026-12-16T00:10:00.000Z',
    };
    const take2Asset = {
      ...take1Asset,
      id: 'asset-take-2',
      name: 'node-audio-take-2.wav',
      relativePath: 'assets/audio/node-audio-take-2.wav',
      url: `/api/projects/${project.id}/files/assets/audio/node-audio-take-2.wav`,
      createdAt: '2026-12-16T00:12:00.000Z',
    };

    await studio.store.updateCanvas(project.id, canvas.id, {
      nodes: [
        {
          id: 'node-audio-od',
          type: 'audio',
          position: { x: 260, y: 180 },
          data: {
            label: '口播测试',
            nodeType: 'audio',
            status: 'completed',
            stale: true,
            staleReason: 'upstream changed',
            model: 'opendesign:byteplus-tts-2',
            providerId: 'opendesign-account',
            mode: 'text-to-speech',
            audioTrackKind: 'voiceover',
            voiceId: 'zh_male_m191_uranus_bigtts',
            speakerVoice: 'zh_male_m191_uranus_bigtts',
            prompt: '列车即将进站',
            dialogueText: '列车即将进站',
            outputAssets: [take2Asset],
            activeTakeIndex: 1,
            takeHistory: [
              {
                id: 'take-1',
                createdAt: '2026-12-16T00:10:00.000Z',
                prompt: '列车即将进站',
                modelId: 'opendesign:byteplus-tts-2',
                costUsd: 0.003,
                outputAssets: [take1Asset],
              },
              {
                id: 'take-2',
                createdAt: '2026-12-16T00:12:00.000Z',
                prompt: '列车即将进站',
                modelId: 'opendesign:byteplus-tts-2',
                costUsd: 0.003,
                outputAssets: [take2Asset],
              },
            ],
          },
        },
        {
          id: 'node-image-od',
          type: 'image',
          position: { x: 640, y: 180 },
          data: {
            label: '旧图节点',
            nodeType: 'image',
            status: 'completed',
            stale: true,
            model: 'opendesign:nano-banana-3',
            providerId: 'opendesign-account',
            mode: 'text-to-image',
            prompt: '雨夜站台',
          },
        },
        {
          id: 'node-video-od',
          type: 'video',
          position: { x: 1020, y: 180 },
          data: {
            label: '旧视频节点',
            nodeType: 'video',
            status: 'idle',
            model: 'opendesign:doubao-seedance-2-5-260628',
            providerId: 'opendesign-account',
            mode: 'image-to-video',
            prompt: '列车驶入站台',
          },
        },
        {
          id: 'node-audio-atlas',
          type: 'audio',
          position: { x: 260, y: 420 },
          data: {
            label: 'Atlas 配音',
            nodeType: 'audio',
            status: 'idle',
            model: 'google/gemini-2.5-flash-tts',
            providerId: 'atlascloud',
            mode: 'text-to-speech',
            audioTrackKind: 'voiceover',
            prompt: '请保管好随身物品',
            dialogueText: '请保管好随身物品',
          },
        },
      ],
      edges: [],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(12_000);
    page.on('dialog', (dialog) => {
      void dialog.accept().catch(() => undefined);
    });
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('opentv.locale', 'zh-CN');
    });

    let runRequests = 0;
    let holdModelsRequest = false;
    const pendingModelsResolvers: Array<() => void> = [];
    let forceModelsHttp500 = false;

    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin) return void request.abort();
      if (target.pathname.endsWith('/run')) runRequests += 1;
      if (target.pathname === '/api/agents') {
        return void request.respond({
          contentType: 'application/json',
          body: JSON.stringify({
            agents: [{ id: 'opentv-native', label: 'OpenDesign TV Native', installed: true, models: [] }],
          }),
        });
      }
      if (target.pathname === '/api/models') {
        if (forceModelsHttp500) {
          return void request.respond({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'simulated_catalog_500' }),
          });
        }
        if (holdModelsRequest) {
          new Promise<void>((resolve) => {
            pendingModelsResolvers.push(resolve);
          }).then(() => request.continue());
          return;
        }
      }
      return void request.continue();
    });

    const capture = async (name: string) => {
      if (!artifactsDir) return;
      await mkdir(artifactsDir, { recursive: true });
      await page.screenshot({ path: path.join(artifactsDir, `${name}.png`) as `${string}.png` });
    };

    const selectNode = async (id: string) => {
      await page.waitForSelector(`[data-id="${id}"]`, { visible: true });
      await page.evaluate((nid) => {
        const el = document.querySelector<HTMLElement>(`[data-id="${nid}"]`);
        el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }, id);
      await page.waitForSelector('[data-testid="dock-run-btn"]', { visible: true });
    };

    const readDockRun = () =>
      page.$eval('[data-testid="dock-run-btn"]', (el) => {
        const btn = el as HTMLButtonElement;
        return {
          disabled: btn.disabled,
          text: btn.textContent?.trim() ?? '',
          cost: btn.parentElement?.querySelector('.otv-dock-cost')?.textContent,
          unavailable: btn.dataset.unavailable ?? '',
          wrapTitle: btn.parentElement?.getAttribute('title') ?? '',
          catalogState: btn.closest('.otv-param-dock')?.getAttribute('data-catalog-state') ?? '',
        };
      });

    // ---- 1. Catalog refresh blocks dispatch without marking the model unavailable ----
    holdModelsRequest = true;
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-od');
    await page.waitForFunction(
      () => document.querySelector('.otv-param-dock')?.getAttribute('data-catalog-state') === 'loading',
    );
    const loadingState = await readDockRun();
    assert.equal(loadingState.catalogState, 'loading');
    assert.equal(loadingState.text, '正在检查模型');
    assert.equal(loadingState.cost, undefined);
    assert.equal(loadingState.disabled, true, 'loading must block account dispatch');
    assert.equal(await page.$('[data-testid="dock-model-unavailable-banner"]'), null);
    holdModelsRequest = false;
    while (pendingModelsResolvers.length > 0) {
      pendingModelsResolvers.shift()?.();
    }

    // ---- 2. Confirmed HTTP 200 catalog (magi-2 only, 0 audio models) -> audio dock blocked, price hidden, playback works ----
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const blockedAudio = await readDockRun();
    assert.equal(blockedAudio.catalogState, 'ready');
    assert.equal(blockedAudio.disabled, true);
    assert.equal(blockedAudio.unavailable, 'true');
    assert.doesNotMatch(blockedAudio.text, /\$|0\.003/);
    assert.match(blockedAudio.text, /当前不可用|Unavailable/);
    assert.ok(blockedAudio.wrapTitle.length > 0);
    assert.ok(await page.$('[data-testid="dock-switch-workspace-btn"]'), 'multi-workspace user sees workspace switch button');

    // NodeActions Play button must also be disabled.
    const actionRunDisabled = await page.$eval(
      '.otv-node-actions button[aria-label="运行此节点"]',
      (el) => (el as HTMLButtonElement).disabled,
    );
    assert.equal(actionRunDisabled, true);

    // Regenerate belongs on the affected node. Run All stays in the bottom bar.
    const runTriggers = await page.evaluate(() => {
      const runBtn = document.querySelector<HTMLButtonElement>('.otv-canvas-bottom-bar button:has(.otv-bar-run-label)');
      const staleBtn = document.querySelector<HTMLButtonElement>('[data-id="node-audio-od"] .otv-node-stale-pill');
      return {
        runDisabled: runBtn?.disabled ?? false,
        runTitle: runBtn?.getAttribute('title') ?? '',
        hasBottomRegenerate: Boolean(document.querySelector('.otv-canvas-bottom-bar .otv-badge-stale')),
        staleLabel: staleBtn?.textContent?.trim(),
        staleIcon: Boolean(staleBtn?.querySelector('svg')),
        staleDisabled: staleBtn?.disabled ?? false,
        staleTitle: staleBtn?.getAttribute('title') ?? '',
      };
    });
    assert.equal(runTriggers.runDisabled, true, 'Run DAG must be disabled for blocked nodes');
    assert.ok(runTriggers.runTitle.length > 0);
    assert.equal(runTriggers.hasBottomRegenerate, false);
    assert.equal(runTriggers.staleLabel, '重新生成');
    assert.equal(runTriggers.staleIcon, false);
    assert.equal(runTriggers.staleDisabled, true, 'Regenerate must be disabled for blocked nodes');
    assert.ok(runTriggers.staleTitle.length > 0);

    // Right-click node context menu: Run Node & Downstream disabled with reason.
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-id="node-audio-od"]');
      if (!el) throw new Error('missing node-audio-od');
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      }));
    });
    await page.waitForSelector('.otv-ctx-menu', { visible: true });
    const nodeMenuItems = await page.$$eval('.otv-ctx-menu [role="menuitem"]', (els) =>
      els.map((el) => ({
        text: el.textContent ?? '',
        disabled: (el as HTMLButtonElement).disabled,
        title: el.getAttribute('title') ?? '',
      })),
    );
    const runDownstreamItem = nodeMenuItems.find((item) => /运行此节点及下游|Run Node & Downstream/.test(item.text));
    assert.ok(runDownstreamItem, 'expected Run Node & Downstream menu item');
    assert.equal(runDownstreamItem.disabled, true);
    assert.ok(runDownstreamItem.title.length > 0);
    const runNodeMenuItem = nodeMenuItems.find((item) => /^(重新生成|Regenerate)$/.test(item.text.trim()));
    assert.ok(runNodeMenuItem?.disabled, 'Regenerate must be disabled');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.otv-ctx-menu'));

    // Right-click pane context menu: batch regeneration disabled with reason.
    await page.evaluate(() => {
      const pane = document.querySelector<HTMLElement>('.react-flow__pane');
      if (!pane) throw new Error('missing pane');
      pane.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: 400,
        clientY: 320,
      }));
    });
    await page.waitForSelector('.otv-ctx-menu', { visible: true });
    const paneMenuItems = await page.$$eval('.otv-ctx-menu [role="menuitem"]', (els) =>
      els.map((el) => ({
        text: el.textContent ?? '',
        disabled: (el as HTMLButtonElement).disabled,
        title: el.getAttribute('title') ?? '',
      })),
    );
    const regenerateItem = paneMenuItems.find((item) => /重新生成 2 个节点|Regenerate 2 Nodes/.test(item.text));
    assert.ok(regenerateItem, 'expected batch Regenerate pane menu item');
    assert.equal(regenerateItem.disabled, true);
    assert.ok(regenerateItem.title.length > 0);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.otv-ctx-menu'));

    // Attempt click + Cmd/Ctrl+Enter -> must NOT trigger /run or turn node Error.
    await page.evaluate(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="dock-run-btn"]')?.click();
    });
    await page.focus('.otv-dock-prompt-input');
    await page.keyboard.down('Control');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Control');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(runRequests, 0, 'blocked node must not send /run');
    assert.equal(mediaGenerateHits, 0, 'blocked node must not hit media endpoint');
    assert.equal(await page.$('[data-id="node-audio-od"] .otv-node.error'), null, 'node must not turn Error');

    // Existing audio playback in node card must keep working.
    const audioPlayCheck = await page.evaluate(async () => {
      const audio = document.querySelector<HTMLAudioElement>('[data-id="node-audio-od"] audio');
      if (!audio) return { found: false, duration: 0, played: false };
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
        await new Promise<void>((resolve) => {
          audio.addEventListener('loadedmetadata', () => resolve(), { once: true });
          audio.load();
          setTimeout(resolve, 2000);
        });
      }
      await audio.play();
      await new Promise((r) => setTimeout(r, 150));
      const played = !audio.paused || audio.currentTime > 0;
      const duration = audio.duration;
      audio.pause();
      return { found: true, duration, played };
    });
    assert.equal(audioPlayCheck.found, true);
    assert.ok(audioPlayCheck.duration > 1.0, `expected playable duration > 1s, got ${audioPlayCheck.duration}`);
    assert.equal(audioPlayCheck.played, true, 'existing audio output must remain playable');

    // Verify both historical takes remain accessible and playable via project asset endpoints.
    const libraryPlayCheck = await page.evaluate(async (pid) => {
      const res = await fetch(`/api/projects/${encodeURIComponent(pid)}/assets`);
      const body = (await res.json()) as { assets?: Array<{ name: string; url: string; kind: string }> };
      const audioAssets = (body.assets ?? []).filter((a) => a.kind === 'audio');
      const results: Array<{ name: string; duration: number; played: boolean }> = [];
      for (const item of audioAssets) {
        const el = document.createElement('audio');
        el.src = item.url;
        await new Promise<void>((resolve) => {
          el.addEventListener('loadedmetadata', () => resolve(), { once: true });
          el.load();
          setTimeout(resolve, 2000);
        });
        await el.play();
        await new Promise((r) => setTimeout(r, 120));
        results.push({ name: item.name, duration: el.duration, played: !el.paused || el.currentTime > 0 });
        el.pause();
      }
      return results;
    }, project.id);
    assert.equal(libraryPlayCheck.length, 2, 'both historical audio versions must remain in asset library');
    for (const item of libraryPlayCheck) {
      assert.ok(item.duration > 1.0, `${item.name} must have playable duration`);
      assert.equal(item.played, true, `${item.name} must remain playable in library`);
    }
    await capture('01-audio-unavailable-blocked');

    // ---- 3. Consistent behavior on Image & Video nodes ----
    await selectNode('node-image-od');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const blockedImage = await readDockRun();
    assert.equal(blockedImage.disabled, true);
    assert.doesNotMatch(blockedImage.text, /\$/);

    await selectNode('node-video-od');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    const blockedVideo = await readDockRun();
    assert.equal(blockedVideo.disabled, true);
    assert.doesNotMatch(blockedVideo.text, /\$/);
    const videoBannerText = await page.$eval('[data-testid="dock-model-unavailable-banner"]', (el) => el.textContent ?? '');
    assert.match(videoBannerText, /Magi-2/);
    await capture('02-video-missing-model-blocked');

    // The dock follows the node during fitView after navigation. Locator clicks
    // wait for a stable bounding box before sending pointer events.
    const switchModel = page.locator('[data-testid="dock-model-unavailable-banner"] button:first-child');

    // One-click switch video node to Magi-2 -> recovers immediately.
    const savePromise = page.waitForResponse(
      (res) => res.request().method() === 'PUT' && res.url().includes(`/canvases/${canvas.id}`),
    );
    await switchModel.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="dock-model-unavailable-banner"]'));
    await savePromise;
    const recoveredVideo = await readDockRun();
    assert.equal(recoveredVideo.disabled, false);

    // ---- 4. Upstream media_catalog_failed (HTTP 503) & local /api/models HTTP 500 block dispatch but allow retry ----
    mediaCatalogStatus = 503;
    clearOpenDesignCaches();
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-od');
    await page.waitForSelector('[data-testid="dock-catalog-error-notice"]', { visible: true });
    const upstreamErrDock = await readDockRun();
    assert.equal(upstreamErrDock.catalogState, 'error');
    assert.equal(upstreamErrDock.disabled, true);
    assert.equal(upstreamErrDock.text, '目录加载失败');
    assert.equal(upstreamErrDock.cost, undefined);
    assert.equal(await page.$eval('.otv-node-actions button[aria-label="运行此节点"]',
      (el) => (el as HTMLButtonElement).disabled), true);
    assert.equal(await page.$('[data-testid="dock-model-unavailable-banner"]'), null);
    await capture('03-catalog-error-retry');

    // Local /api/models HTTP 500 leaves catalog retry available.
    forceModelsHttp500 = true;
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-od');
    await page.waitForSelector('[data-testid="dock-catalog-error-notice"]', { visible: true });
    const http500Dock = await readDockRun();
    assert.equal(http500Dock.catalogState, 'error');
    assert.equal(http500Dock.disabled, true);
    assert.equal(await page.$('[data-testid="dock-model-unavailable-banner"]'), null);

    // Retry catalog after upstream recovers to HTTP 200 -> transitions cleanly back to ready+blocked.
    forceModelsHttp500 = false;
    mediaCatalogStatus = 200;
    clearOpenDesignCaches();
    const [retryResponse] = await Promise.all([
      page.waitForResponse((res) => {
        const target = new URL(res.url());
        return target.pathname === '/api/models' && target.searchParams.get('refresh') === 'true';
      }),
      page.locator('[data-testid="dock-catalog-retry-btn"]').click(),
    ]);
    assert.equal(retryResponse.status(), 200);
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    assert.equal((await readDockRun()).disabled, true);

    // ---- 5. Switch to authorized workspace (Team Pro) -> auto-recovers price + Generate button ----
    await page.locator('[data-testid="dock-switch-workspace-btn"]').click();
    await page.waitForSelector('[data-testid="account-workspace-select"]', { visible: true });
    await page.click('[data-testid="account-workspace-select"]');
    await page.waitForSelector('[data-testid="account-workspace-select-option-ws_team_pro"]', { visible: true });
    await page.click('[data-testid="account-workspace-select-option-ws_team_pro"]');
    await page.waitForFunction(
      () => /Team Pro/i.test(document.querySelector('[data-testid="account-workspace-select"]')?.textContent ?? ''),
    );
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-od');
    await page.waitForFunction(
      () =>
        document.querySelector('.otv-param-dock')?.getAttribute('data-catalog-state') === 'ready' &&
        !document.querySelector('[data-testid="dock-model-unavailable-banner"]'),
    );
    const wsRecoveredDock = await readDockRun();
    assert.equal(wsRecoveredDock.disabled, false);
    assert.equal(wsRecoveredDock.text, '生成');
    assert.equal(wsRecoveredDock.cost, '~$0.00018');
    await page.$eval('.otv-dock-prompt-rich', editor => {
      editor.textContent = '列车即将进站'.repeat(200);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('.otv-dock-char-count')?.textContent === '1200');
    const updatedDock = await readDockRun();
    assert.equal(updatedDock.text, '生成');
    assert.equal(updatedDock.cost, '~$0.036');
    assert.ok(await page.$eval('[data-testid="dock-run-btn"]', button => {
      const cost = button.previousElementSibling;
      return cost?.id === button.getAttribute('aria-describedby') &&
        cost.getBoundingClientRect().right < button.getBoundingClientRect().left;
    }));
    await capture('04-workspace-recovered-enabled');

    // ---- 6. Switch back to Go Personal (0 audio models), configure BYOK AtlasCloud key -> auto-recovers ----
    await page.evaluate(async () => {
      const res = await fetch('/api/account/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws_personal_go' }),
      });
      if (!res.ok) throw new Error(`Failed to switch workspace back: ${res.status}`);
    });
    clearOpenDesignCaches();
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-atlas');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    assert.equal((await readDockRun()).disabled, true);

    // Configure AtlasCloud API key -> Atlas audio node auto-recovers; OpenDesign audio node offers 1-click BYOK switch.
    await studio.providers.upsertProvider({
      id: 'atlascloud',
      kind: 'atlascloud',
      enabled: true,
      baseUrl: `${mockApiUrl}/atlas`,
      apiKey: atlasKey,
    });
    await page.goto(`${url}/projects/${project.id}/canvas/${canvas.id}`, { waitUntil: 'domcontentloaded' });
    await selectNode('node-audio-atlas');
    await page.waitForFunction(
      () =>
        document.querySelector('.otv-param-dock')?.getAttribute('data-catalog-state') === 'ready' &&
        !document.querySelector('[data-testid="dock-model-unavailable-banner"]'),
    );
    // The model is available again, but Gemini has no declared default. Neither a new shot
    // nor a different provider's old voice can silently pick the first suggestion.
    const confirmAtlasVoice = async () => {
      const ready = await readDockRun();
      assert.equal(ready.catalogState, 'ready');
      assert.equal(ready.disabled, true);
      assert.match(ready.text, /选择音色/);
      const panel = '.otv-dock-popover-params';
      await openDockPopoverTarget(page, panel, panel + ' [title="Puck"]', 'Atlas voice Puck');
      assert.equal(await page.$(panel + ' .otv-chip[title][aria-pressed="true"]'), null);
      await clickVisibleElement(page, panel + ' [title="Puck"]', 'Puck voice chip inside parameters popover');
      assert.equal((await readDockRun()).disabled, true);
      await page.$$eval(panel + ' button', buttons => {
        const confirm = buttons.find(button => button.textContent?.includes('确认音色'));
        if (!(confirm instanceof HTMLButtonElement)) throw new Error('Missing voice confirmation');
        confirm.click();
      });
      await page.waitForSelector(panel, { hidden: true });
      await page.waitForSelector('[data-testid="dock-run-btn"]:enabled');
      assert.equal(runRequests, 0);
      assert.equal(mediaGenerateHits, 0);
    };
    await confirmAtlasVoice();
    const atlasRecoveredDock = await readDockRun();
    assert.equal(atlasRecoveredDock.disabled, false);
    assert.match(atlasRecoveredDock.text, /生成/);

    // Old opendesign:byteplus-tts-2 node now suggests switching to the configured BYOK TTS model.
    await selectNode('node-audio-od');
    await page.waitForSelector('[data-testid="dock-model-unavailable-banner"]', { visible: true });
    await switchModel.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="dock-model-unavailable-banner"]'));
    await confirmAtlasVoice();
    const byokSwitchedDock = await readDockRun();
    assert.equal(byokSwitchedDock.disabled, false);
    assert.match(byokSwitchedDock.text, /生成/);
    await capture('05-byok-recovered-enabled');
  });
});

it('OPEND-7221 waits for the account catalog only at dispatch, and OPEND-7196 checks the exact H3 model', () => {
  const node = makeVideoNode({ model: 'opendesign:minimax-h3', mode: 'text-to-video' });
  const common = {
    node, models: [MAGI_VIDEO], providers: [OD_PROVIDER, ATLAS_WITH_KEY],
    accountStatus: SIGNED_IN_MULTI_WS, standalone: true, modelWarnings: [], isZh: true,
  };
  for (const modelsStatus of ['loading', 'error'] as const) {
    const pending = { ...common, modelsStatus, modelsLoaded: false };
    assert.equal(evaluateCanvasNodeAvailability(pending).ready, true);
    const result = evaluateCanvasNodeAvailability({ ...pending, forExecution: true });
    assert.equal(result.ready, false);
    assert.equal(result.catalogState, modelsStatus);
    const local = makeVideoNode({ model: 'local/minimax-h3', providerId: 'local-minimax-h3' });
    const text: CanvasNode = { ...node, type: 'text', data: { label: 'copy', nodeType: 'text', status: 'idle' } };
    for (const independent of [text, local]) {
      assert.equal(evaluateCanvasNodeAvailability({ ...pending, forExecution: true, node: independent }).ready, true);
    }
  }
  const missing = evaluateCanvasNodeAvailability({ ...common, modelsLoaded: true, modelsStatus: 'ready', forExecution: true });
  assert.equal(missing.ready, false);
  assert.equal(missing.kind, 'account_model_not_in_catalog');
});

for (const [model, providerId] of [
  ['fal:magi-2', 'fal'], ['fal:magi-2'], ['wavespeed:magi-2', 'wavespeed'], ['wavespeed:magi-2'],
  ['doubao-seedance-1-5-pro', 'volcengine-ark'], ['volcengine-ark/doubao-seedance-1-5-pro'], ['doubao-seedance-1-5-pro'],
  ['doubao-seedream-4-5'], ['volcengine-ark/doubao-seedream-4-5'],
]) {
  it(`#223 configured BYOK runs without the account catalog: ${providerId ?? 'inferred'} ${model}`, () => {
    const providers: ProviderConfig[] = [
      OD_PROVIDER, ATLAS_NO_KEY,
      { id: 'fal', name: 'Fal', kind: 'fal', enabled: true, hasApiKey: true },
      { id: 'wavespeed', name: 'WaveSpeed', kind: 'wavespeed', enabled: true, hasApiKey: true },
      { id: 'volcengine-ark', name: 'Ark', kind: 'openai-compatible', enabled: true,
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', hasApiKey: true },
    ];
    for (const modelsStatus of ['loading', 'error'] as const) {
      const node: CanvasNode = model.includes('seedream')
        ? { id: 'image', type: 'image', position: { x: 0, y: 0 },
            data: { label: 'Image', nodeType: 'image', status: 'idle', model, providerId, mode: 'text-to-image' } }
        : makeVideoNode({ model, providerId, mode: 'text-to-video' });
      const params = {
        node, models: [], providers,
        modelsStatus, modelsLoaded: false, modelWarnings: [], isZh: false, accountStatus: SIGNED_IN_MULTI_WS,
      };
      const result = evaluateCanvasNodeAvailability({ ...params, forExecution: true });
      assert.equal(result.ready, true, `${modelsStatus}: ${result.ready ? 'ready' : result.kind}`);
      assert.equal(shouldShowCatalogErrorNotice({ ...params, availability: result }), false);
    }
  });
}

it('OPEND-7140: a configured Ark video ignores account limits for the same model alias', () => {
  const model = 'doubao-seedance-1-5-pro';
  const result = evaluateCanvasNodeAvailability({
    node: makeVideoNode({ model, providerId: undefined, mode: 'text-to-video', durationSec: 8, resolution: '1080p' }),
    models: [{ ...MAGI_VIDEO, id: `opendesign:${model}`, aliases: [model],
      capabilities: { durations: [4], resolutions: ['480p'] } }],
    providers: [OD_PROVIDER, ATLAS_NO_KEY, {
      id: 'volcengine-ark', name: 'Ark', kind: 'openai-compatible', enabled: true,
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', hasApiKey: true,
    }],
    accountStatus: SIGNED_IN_SINGLE_WS, forExecution: true, modelsLoaded: true,
    modelsStatus: 'ready', modelWarnings: [], isZh: false,
  });
  assert.deepEqual(result.ready && result.videoSpec, { durationSec: 8, resolution: '1080p' });
});

it('OPEND-7140: an unbound video uses the preferred account model for confirmation', () => {
  const lite = {
    ...MAGI_VIDEO, id: 'opendesign:lite',
    capabilities: { durations: [4], resolutions: ['480p'] },
  };
  const input = {
    node: makeVideoNode({ model: undefined, providerId: undefined, durationSec: 8, resolution: '1080p' }),
    providers: [OD_PROVIDER, ATLAS_NO_KEY], accountStatus: SIGNED_IN_SINGLE_WS,
    forExecution: true, modelsLoaded: true, modelWarnings: [], isZh: false,
  };
  const only = evaluateCanvasNodeAvailability({ ...input, models: [lite] });
  assert.deepEqual(only.ready && only.videoSpec, { durationSec: 4, resolution: '480p' });
  const preferred = evaluateCanvasNodeAvailability({
    ...input, models: [MAGI_VIDEO, lite], preferredVideoModelId: lite.id,
  });
  assert.deepEqual(preferred.ready && preferred.videoSpec, { durationSec: 4, resolution: '480p' });
});

it('OPEND-7140: a connected stage capture selects the image-to-video default without a frame handle', () => {
  const node = makeVideoNode({ model: undefined, mode: undefined, durationSec: 8, resolution: '1080p' });
  const stage: CanvasNode = {
    id: 'stage', type: 'stage3d', position: { x: 0, y: 0 },
    data: { label: 'Stage', nodeType: 'stage3d', status: 'completed', stage3d: {
      actors: [], cameras: [{ id: 'a', label: 'Frame', position: [0, 1, 0], target: [0, 0, 0], lastCapturePath: 'frame.png' }],
    } },
  };
  const result = evaluateCanvasNodeAvailability({
    node,
    canvas: { nodes: [stage, node], edges: [{ id: 'edge', source: stage.id, target: node.id }] } as CanvasDocument,
    models: [
      { ...MAGI_VIDEO, categories: ['TEXT-TO-VIDEO'], supportedModes: ['text-to-video'] },
      { ...MAGI_VIDEO, id: 'opendesign:frame', categories: ['IMAGE-TO-VIDEO'], supportedModes: ['image-to-video'],
        capabilities: { durations: [4], resolutions: ['480p'] } },
    ],
    providers: [OD_PROVIDER], accountStatus: SIGNED_IN_SINGLE_WS,
    forExecution: true, modelsLoaded: true, modelWarnings: [], isZh: false,
  });
  assert.deepEqual(result.ready && result.videoSpec, { durationSec: 4, resolution: '480p' });
});
