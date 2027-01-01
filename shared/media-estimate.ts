import * as z from 'zod';
import { imageAspectRatio } from './image-ratios.ts';
import { canonicalizeVideoMode, getActiveImageProfiles } from './model-capabilities.ts';
import { isLiteModelId } from './model-presets.ts';
import {
  connectedImageAssets,
  getOrderedIncomingEntries,
  normalizeImageMode,
  resolveCanvasVideoMode,
} from './node-validation.ts';
import { confirmedWaiver } from './tv-membership.ts';
import { resolveFirstLastFrameEntries } from './video-frames.ts';
import type { AspectRatio, AssetRef, AssetRole, CanvasDocument, CanvasNode, ModelDescriptor } from './types.ts';

export const CREDITS_PER_USD = 10_000;
export const MAX_ESTIMATE_INPUT_IMAGES = 32;
export const MAX_ESTIMATE_INPUT_VIDEO_SECONDS = 3600;

const quoteId = z.string().trim().min(1).max(128);
const quoteTime = z.string().datetime({ offset: true });

export const mediaEstimateRequestSchema = z.strictObject({
  model: z.string().startsWith('opendesign:').max(256),
  resolution: z.string().trim().min(1).max(32),
  aspectRatio: z.string().min(1).max(32).optional(),
  duration: z.number().int().positive().optional(),
  generateAudio: z.boolean().optional(),
  inputImages: z.number().int().min(0).max(MAX_ESTIMATE_INPUT_IMAGES).optional(),
  firstFrame: z.boolean().optional(),
  lastFrame: z.boolean().optional(),
  inputVideoSeconds: z.number().int().min(0).max(MAX_ESTIMATE_INPUT_VIDEO_SECONDS).optional(),
  mode: z.enum(['video-to-video', 'video-extend']).optional(),
});

export type MediaEstimateRequest = z.infer<typeof mediaEstimateRequestSchema>;

const paidQuoteSchema = z.object({
  exact: z.boolean(),
  waiver_applied: z.boolean().optional(),
  credits: z.number().int().positive().safe(),
  range: z.literal(false).optional(),
  workspace_id: quoteId.optional(),
  model: quoteId.optional(),
  quote_expires_at: quoteTime.optional(),
});

export function confirmedPaidQuote(
  raw: unknown,
  workspaceId: string,
  model: string,
  now: number,
  creditsPerUsd: number,
  requireExact = false,
): number | { costUsd: number; expiresAt: string; confirmedCredits?: number } | undefined {
  const parsed = paidQuoteSchema.safeParse(raw);
  if (!parsed.success) return;
  const q = parsed.data;
  if (requireExact && !q.exact) return;
  if (q.workspace_id !== undefined && q.workspace_id !== workspaceId) return;
  if (q.model !== undefined && q.model !== model) return;
  const costUsd = q.credits / creditsPerUsd;
  if (q.quote_expires_at === undefined) return costUsd;
  if (Date.parse(q.quote_expires_at) <= now) return;
  // Only an identified, exact paid quote can explain a rejection. The dock also accepts estimates.
  const confirmed = q.exact && q.workspace_id === workspaceId && q.model === model && q.waiver_applied === false;
  return { costUsd, expiresAt: q.quote_expires_at, ...(confirmed ? { confirmedCredits: q.credits } : {}) };
}

export function confirmedMediaQuote(
  raw: unknown,
  workspaceId: string,
  model: string,
  now: number,
  creditsPerUsd: number,
  requireExact = false,
) {
  if (raw && typeof raw === 'object' && 'credits' in raw && (raw as { credits?: unknown }).credits === 0) {
    return confirmedWaiver(raw, workspaceId, model, now);
  }
  return confirmedPaidQuote(raw, workspaceId, model, now, creditsPerUsd, requireExact);
}

function positiveFinite(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveVideoAssetDurationSec(ref: AssetRef, assets?: readonly AssetRef[]): number | undefined {
  const direct = positiveFinite(ref.durationSec);
  if (direct !== undefined) return direct;
  if (!assets?.length) return undefined;
  const rel = ref.relativePath?.trim();
  const matched = assets.find(
    item => item.kind === 'video' && (item.id === ref.id || (rel && item.relativePath?.trim() === rel)),
  );
  return positiveFinite(matched?.durationSec);
}

type EstimateImageEntry = { key: string; role?: AssetRole; targetHandle?: string };

function collectDirectImageEntries(
  node: CanvasNode,
  incoming: ReturnType<typeof getOrderedIncomingEntries>,
  projectId?: string,
): EstimateImageEntry[] {
  function imageKey(ref: AssetRef) {
    const path = ref.relativePath?.trim() || ref.id;
    // Without a canvas, an implicit owner may be the same as an explicit one.
    return projectId ? JSON.stringify([ref.sourceProjectId || projectId, path]) : path;
  }

  const entries: EstimateImageEntry[] = [];
  for (const { edge, source } of incoming) {
    const targetHandle = edge.targetHandle?.trim() || undefined;
    const connected = connectedImageAssets(source, 'video', targetHandle);
    if (connected?.length) {
      for (const ref of connected) {
        if (ref.kind === 'image') {
          entries.push({ key: imageKey(ref), role: ref.role, targetHandle });
        }
      }
    } else if (source.type === 'image' || source.type === 'stage3d') {
      entries.push({ key: `__planned_image__:${source.id}:${edge.id}`, targetHandle });
    }
  }
  for (const ref of node.data.inputAssets ?? []) {
    if (ref.kind === 'image') {
      entries.push({ key: imageKey(ref), role: ref.role });
    }
  }
  return entries;
}

function resolvePrimaryVideoDurationSec(
  node: CanvasNode,
  incoming: ReturnType<typeof getOrderedIncomingEntries>,
  assets?: readonly AssetRef[],
): { found: boolean; durationSec?: number } {
  // Match executor precedence: prefer ready upstream video assets, then own attached videos.
  // Never substitute an upstream node's editable durationSec for a concrete asset missing duration metadata.
  let plannedUpstream: { found: true; durationSec?: number } | undefined;
  for (const { source } of incoming) {
    if (source.type !== 'video' && source.type !== 'editor') continue;
    const refs = (source.data.outputAssets?.length ? source.data.outputAssets : source.data.inputAssets ?? [])
      .filter(ref => ref.kind === 'video');
    if (refs.length > 0) {
      return { found: true, durationSec: resolveVideoAssetDurationSec(refs[0], assets) };
    }
    if (!plannedUpstream) {
      plannedUpstream = {
        found: true,
        durationSec: source.type === 'video' ? positiveFinite(source.data.durationSec) : undefined,
      };
    }
  }
  const ownVideo = node.data.inputAssets?.find(ref => ref.kind === 'video');
  if (ownVideo) {
    return { found: true, durationSec: resolveVideoAssetDurationSec(ownVideo, assets) };
  }
  return plannedUpstream ?? { found: false };
}

export function isVideoConditionedEstimate(node: CanvasNode, canvas?: CanvasDocument): boolean {
  if (node.type !== 'video') return false;
  const incoming = getOrderedIncomingEntries(canvas, node.id);
  const videoMode = resolveCanvasVideoMode(canvas, node, collectDirectImageEntries(node, incoming).length > 0);
  return videoMode === 'video-to-video' || videoMode === 'video-extend';
}

export type MediaEstimateNode = CanvasNode & { inferredResolution?: boolean };

export function buildMediaEstimateRequest(
  node: MediaEstimateNode,
  model: ModelDescriptor,
  canvas?: CanvasDocument,
  projectRatio?: string,
  assets?: readonly AssetRef[],
): MediaEstimateRequest | undefined {
  if ((model.priceUnit && node.type !== 'video') || isLiteModelId(model.id)) return;
  const { resolution, durationSec, generateAudio, aspectRatio, mode, inputAssets } = node.data;
  if (!resolution) return;
  const spec = { model: model.id, resolution, aspectRatio: aspectRatio ?? projectRatio ?? '9:16' };

  if (node.type === 'image') {
    const hasMedia = inputAssets?.length || canvas?.edges.some(edge => edge.target === node.id &&
      canvas.nodes.some(source => source.id === edge.source && ['image', 'video', 'stage3d', 'editor'].includes(source.type)));
    if (hasMedia || normalizeImageMode(mode, model.id) !== 'text-to-image') return;
    // With an empty inherited ratio, generation only sends a saved size.
    if (projectRatio === '' && aspectRatio == null && node.inferredResolution) return;
    const ratio = imageAspectRatio(aspectRatio, (projectRatio === '' ? 'auto' : projectRatio) as AspectRatio | undefined);
    // With no fixed ratio, a dock fallback alone must not select a generation profile.
    if (ratio === 'auto' && node.inferredResolution) {
      const { profiles, defaultProfile } = getActiveImageProfiles(model, 'text-to-image');
      if (profiles.length && !defaultProfile) return;
    }
    return { ...spec, aspectRatio: ratio };
  }

  if (node.type !== 'video' || !durationSec || !Number.isSafeInteger(durationSec) || durationSec <= 0) return;
  const incoming = getOrderedIncomingEntries(canvas, node.id);
  const imageEntries = collectDirectImageEntries(node, incoming, canvas?.projectId);
  const primaryVideo = resolvePrimaryVideoDurationSec(node, incoming, assets);
  const videoMode = resolveCanvasVideoMode(canvas, node, imageEntries.length > 0, model, primaryVideo.found);
  if (videoMode === 'lipsync' || videoMode === 'upscale') return;

  const base = { ...spec, duration: durationSec, generateAudio: generateAudio ?? false };
  if (videoMode === 'text-to-video') return base;

  const usesVideoInput = videoMode === 'video-to-video' || videoMode === 'video-extend';
  const frames = resolveFirstLastFrameEntries(imageEntries);
  const hasFirstFrame = (videoMode === 'image-to-video' || videoMode === 'first-last-frame') && Boolean(frames.firstFrame);
  const hasLastFrame = videoMode === 'first-last-frame' && Boolean(frames.lastFrame);
  const frameCount = Number(hasFirstFrame) + Number(hasLastFrame);
  const extraImageKeys = new Set(imageEntries.map(entry => entry.key));
  if (hasFirstFrame && frames.firstFrame) extraImageKeys.delete(frames.firstFrame.key);
  if (hasLastFrame && frames.lastFrame) extraImageKeys.delete(frames.lastFrame.key);
  const inputImages = videoMode === 'video-extend' ? 0 : frameCount + extraImageKeys.size;
  if (inputImages > MAX_ESTIMATE_INPUT_IMAGES) return;

  let inputVideoSeconds: number | undefined;
  if (usesVideoInput) {
    // Avoid under-quoting video-conditioned modes when the input video or its duration is unknown.
    if (!primaryVideo.found || primaryVideo.durationSec === undefined) return;
    const rounded = Math.ceil(primaryVideo.durationSec);
    if (rounded <= 0 || rounded > MAX_ESTIMATE_INPUT_VIDEO_SECONDS) return;
    inputVideoSeconds = rounded;
  }

  const explicitMode = canonicalizeVideoMode(mode);
  const requestMode = explicitMode === 'video-to-video' || explicitMode === 'video-extend'
    ? explicitMode
    : undefined;
  return {
    ...base,
    ...(inputImages > 0 ? { inputImages } : {}),
    ...(hasFirstFrame ? { firstFrame: true } : {}),
    ...(hasLastFrame ? { lastFrame: true } : {}),
    ...(inputVideoSeconds !== undefined ? { inputVideoSeconds } : {}),
    ...(usesVideoInput && requestMode ? { mode: requestMode } : {}),
  };
}
