import { runwayProviderId, runwayUrl } from '../../shared/runway.ts';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { isIP, BlockList } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { Agent, buildConnector, Dispatcher1Wrapper, EnvHttpProxyAgent } from 'undici';
import { proxyOptions } from './compatible-proxy.ts';
import { compatibleFetch } from './compatible.ts';
import { videoSourceUrl, videoUpscaleBase, videoUpscaleProtocol, type VideoUpscaleReview } from '../../shared/video-upscale.ts';
import { validUpscaleSpec } from '../../shared/model-presets.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { CanvasNodeData, ModelDescriptor, ProviderConfig } from '../../shared/types.ts';
import { probeMedia, resolveMediaBinaries, validateMp4File } from '../media/ffmpeg.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { videoChannelHash } from './video-submission.ts';
import { sameOriginGet } from './same-origin-get.ts';

export const videoLimit = 256 * 1024 * 1024;
const prefix = 'data:video/mp4;base64,';
const maxLocal = Math.floor((5 * 1024 * 1024 - prefix.length) / 4) * 3;
const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(ip, bits);

// EnvHttpProxyAgent uses a connector function only for DIRECT and NO_PROXY.
// The configured proxy resolves the target itself when opening a CONNECT tunnel.
const connect = buildConnector({
  family: 4,
  lookup(host, _options, callback) {
    dns.lookup(host, { family: 4, all: true }, (error, addresses) => {
      if (error || !addresses.length || addresses.some(a => blocked.check(a.address))) {
        return callback(new Error('Expected a public media address.'), '', 4);
      }
      callback(null, addresses[0].address, 4);
    });
  },
});
const publicMedia = new Dispatcher1Wrapper(new Agent({ connect }));

export async function externalVideo(value: unknown, signal: AbortSignal, onFailure?: (status: number) => void, allowSameOriginRedirects = false) {
  const url = videoSourceUrl(value);
  if (!url || isIP(url.hostname) || url.port) throw new Error('Use a public HTTPS video URL.');
  let routed: Dispatcher1Wrapper | undefined;
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    deadline.throwIfAborted();
    if (proxyOptions) routed = new Dispatcher1Wrapper(new EnvHttpProxyAgent({ ...proxyOptions, connect }));
    const init = { dispatcher: routed ?? publicMedia, redirect: 'error' as const, signal: deadline };
    const response = allowSameOriginRedirects ? await sameOriginGet(url, init, compatibleFetch) : await compatibleFetch(url, init);
    if (response.status !== 200) {
      onFailure?.(response.status);
      await response.body?.cancel();
      throw new Error();
    }
    return await readBoundedResponse(response, videoLimit);
  } catch {
    signal.throwIfAborted();
    throw new Error('Cannot download the public video. Check the URL and file size.');
  } finally {
    void routed?.close().catch(() => console.warn('Media proxy close failed.'));
  }
}

export async function inspectVideo(bytes: Buffer, signal: AbortSignal) {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) throw new Error('Install FFmpeg and FFprobe before upscaling video.');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-upscale-'));
  try {
    const file = path.join(dir, 'video.mp4');
    if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error();
    await writeFile(file, bytes, { signal });
    const meta = await probeMedia(file, signal, 'mov');
    const rotated = Math.abs(meta.rotation ?? 0) % 180 === 90;
    const width = rotated ? meta.height : meta.width;
    const height = rotated ? meta.width : meta.height;
    const durationSec = meta.videoDurationSec ?? meta.durationSec;
    if (!width || !height || !durationSec || !meta.hasVideo || !meta.fps) throw new Error();
    await validateMp4File(file, ffmpeg, signal);
    return { width, height, durationSec, fps: meta.fps };
  } catch {
    signal.throwIfAborted();
    throw new Error('Expected a decodable MP4 video.');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

type Settings = Pick<CanvasNodeData, 'model' | 'providerId' | 'resolution' | 'outscale' | 'mode' | 'batchCount'>;
export async function reviewVideoUpscale(provider: ProviderConfig | undefined, descriptor: ModelDescriptor | undefined,
  data: Settings, source?: string | Buffer, signal = new AbortController().signal) {
  signal.throwIfAborted();
  const protocol = videoUpscaleProtocol(data.model);
  const base = protocol && videoUpscaleBase(provider?.baseUrl ?? '', protocol);
  if (!protocol || !base || !provider?.enabled || !provider.apiKey?.trim() || provider.id !== data.providerId ||
      (provider.kind !== 'openai-compatible' && !(provider.kind === 'runway' && provider.id === runwayProviderId &&
        provider.baseUrl === runwayUrl && protocol === 'runway-video-upscale')) || descriptor?.compatible?.protocol !== protocol ||
      descriptor.id !== data.model || descriptor.providerId !== provider.id || descriptor.available === false ||
      descriptor.compatible.declared.maxInputVideos === 0 || descriptor.capabilities?.maxInputVideos !== 1 ||
      !descriptor.supportedModes?.includes('upscale') || (data.batchCount ?? 1) !== 1 || data.mode !== 'upscale' ||
      !validUpscaleSpec(descriptor, data.resolution, data.outscale) || typeof source !== 'string') {
    throw new NodeValidationError('Check the video upscaler, channel, input and output settings.');
  }
  const url = protocol === 'openrouter-video-upscale' && videoSourceUrl(source);
  let bytes: Buffer | undefined;
  if (protocol === 'runway-video-upscale') {
    if (!path.isAbsolute(source)) throw new NodeValidationError('Choose one local source video.');
    try {
      const file = await open(source, 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > maxLocal) throw new NodeValidationError('Runway requires a video of at most 5 MB after encoding.', 'upscale_invalid_spec');
        bytes = await file.readFile({ signal });
        if (bytes.length !== stat.size) throw new NodeValidationError('Source video changed.');
      } finally {
        await file.close();
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof NodeValidationError) throw error;
      throw new NodeValidationError('Check the source file before running.', 'media_input_missing');
    }
  } else if (!url || isIP(url.hostname) || url.port) throw new NodeValidationError('Enter a public HTTPS video URL.');
  const binding = createHash('sha256').update(JSON.stringify([
    videoChannelHash(provider.id, protocol, provider.baseUrl!, provider.apiKey), provider.name, provider.updatedAt,
    data.model, data.outscale, data.resolution,
  ])).update(bytes ?? source).digest('hex');
  const review: VideoUpscaleReview = { kind: 'video', channel: provider.name, host: new URL(base).host,
    sourceHost: url ? url.host : undefined, binding, resolution: data.resolution, outscale: data.outscale };
  return { review, protocol, base, bytes, uri: bytes ? prefix + bytes.toString('base64') : source } as const;
}
