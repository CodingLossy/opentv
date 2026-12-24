import { videoUpscaleProtocol, type VideoUpscaleReview } from './video-upscale.ts';
import { referenceProtocol, type ReferenceReview } from './video-references.ts';
import { unsupportedRunwayRatio } from './compatible-provider.ts';
import { compatibleVideoModel, imageModelMatches } from './media-model.ts';
import { usesRunway, type UpscaleReview } from './runway.ts';
import { getAllowedDurations, getAllowedResolutions, isModelAvailable } from './model-capabilities.ts';
import { findCuratedModel } from './model-presets.ts';
import { canvasMediaInputs, getOrderedIncomingEntries, isCompatibleVideoEdit, validateCanvasNodeInputs } from './node-validation.ts';
import type { CanvasDocument, CanvasNode, ModelDescriptor } from './types.ts';

export interface RunChoice {
  model?: string;
  mode?: string;
  durationSec?: number;
  resolution?: string;
}
export interface RunRow {
  id: string;
  label: string;
  state: 'reuse' | 'run' | 'blocked' | 'confirm';
  upscale?: UpscaleReview;
  videoUpscale?: VideoUpscaleReview;
  references?: ReferenceReview;
  reusedUpscale?: true;
  reason?: 'spec' | 'reference';
  current?: string;
  aspectRatios?: string[];
  choices: RunChoice[];
}
export interface RunReview {
  signature: string;
  rows: RunRow[];
}
export interface RunConfirmation {
  signature: string;
  // The client can only choose indices from the server's current list.
  selections: Record<string, number>;
  retries?: Record<string, string>;
}

export function isCanvasVideoEdit(canvas: CanvasDocument | undefined, node: CanvasNode, model?: ModelDescriptor,
  planned?: ReadonlySet<string>) {
  if (model?.compatible?.protocol !== 'openai-videos') return false;
  const hasVideo = canvasMediaInputs(node, getOrderedIncomingEntries(canvas, node.id), planned).directVideoCount > 0;
  return isCompatibleVideoEdit(node.data, model, hasVideo);
}

export function reviewModel(node: CanvasNode, models: readonly ModelDescriptor[]) {
  const id = node.data.model;
  if (node.type === 'video') {
    const video = compatibleVideoModel(models, id, node.data.providerId);
    if (video?.compatible?.protocol === 'runway-video' || referenceProtocol(video?.compatible?.protocol) ||
        video?.compatible?.protocol === 'openai-videos') return video;
  }
  if (!id) return;
  const preset = findCuratedModel(id);
  const matches = (m: ModelDescriptor) => m.modality === node.type &&
    (!node.data.providerId || node.data.providerId === m.providerId);
  if (node.type === 'image') {
    const images = imageModelMatches(models, id, node.data.providerId);
    if (images.length) return images.length === 1 ? images[0] : undefined;
    return preset && matches(preset) ? preset : undefined;
  }
  return models.find(m => matches(m) && m.compatible?.protocol !== 'openai-videos' && (m.id === id || m.aliases?.includes(id))) ??
    (preset && matches(preset) ? preset : undefined);
}

export function videoChoices(data: CanvasNode['data'], model?: ModelDescriptor): RunChoice[] {
  const caps = model?.capabilities;
  if (!caps || data.mode === 'upscale' || isCompatibleVideoEdit(data, model)) return [];
  const { durationSec, resolution } = data;
  const durations = caps.durations?.length ? getAllowedDurations(model) : [];
  const resolutions = caps.resolutions?.length ? getAllowedResolutions('video', model, data.aspectRatio) : [];
  const badTime = durationSec !== undefined && durations.length > 0 && !durations.includes(durationSec);
  const badSize = resolution && resolutions.length && !resolutions.some(r => r.toLowerCase() === resolution.toLowerCase());
  if (!badTime && !badSize) return [];
  return (badTime ? durations : [durationSec]).flatMap(time =>
    (badSize ? resolutions : [resolution]).map(size => ({
      ...(time !== undefined ? { durationSec: time } : {}),
      ...(size ? { resolution: size } : {}),
    })));
}

export function reviewRow(canvas: CanvasDocument, node: CanvasNode, models: readonly ModelDescriptor[], targets: Set<string>, projectRatio?: string): RunRow {
  const row: RunRow = { id: node.id, label: node.data.label || (typeof node.data.title === 'string' && node.data.title) || node.id, state: 'run', choices: [] };
  if (node.type === 'video' && videoUpscaleProtocol(node.data.model)) return { ...row, state: 'confirm' };
  if (node.type === 'image' && usesRunway(node.data)) return { ...row, state: 'confirm' };
  const model = reviewModel(node, models);
  const ratio = node.data.aspectRatio ?? projectRatio;
  if (unsupportedRunwayRatio(model, ratio)) {
    return { ...row, state: 'blocked', reason: 'spec', current: ratio, aspectRatios: model?.capabilities?.aspectRatios };
  }
  // A single account video already has a confirmation for its resolved gateway defaults.
  const singleAccountVideo = targets.size === 1 && model?.providerKind === 'opendesign-account';
  const choices = node.type === 'video' && !singleAccountVideo && !isCanvasVideoEdit(canvas, node, model, targets)
    ? videoChoices(node.data, model) : [];
  if (choices.length) {
    const { durationSec, resolution } = node.data;
    const current = [durationSec === undefined ? '' : durationSec + 's', resolution].filter(Boolean).join(' · ');
    return { ...row, state: 'blocked', reason: 'spec', current, choices };
  }
  if (referenceProtocol(model?.compatible?.protocol)) return { ...row, state: 'confirm' };
  if (node.type === 'image' && validateCanvasNodeInputs(canvas, node, {
    models, plannedUpstreamNodeIds: targets,
  })?.code === 'image_reference_model_conflict') {
    const provider = node.data.providerId || model?.providerId;
    const editors = models.filter(m => m.modality === 'image' && m.providerId === provider &&
      isModelAvailable(m) && m.supportedModes?.includes('image-to-image'));
    return { ...row, state: 'blocked', reason: 'reference', current: node.data.model,
      choices: editors.map(m => ({ model: m.id, mode: 'image-to-image' })) };
  }
  return row;
}
