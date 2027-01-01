import { compatibleImageCount } from '../../../../shared/compatible-image-inputs.ts';
import type { MediaEstimateNode } from '../../../../shared/media-estimate.ts';
import { imageAspectRatio } from '../../../../shared/image-ratios.ts';
import {
  canonicalizeImageMode, getAllowedAspectRatios, getAllowedDurations, getAllowedResolutions,
  reconcileNodeParamsForModel,
} from '../../../../shared/model-capabilities.ts';
import type { AspectRatio, CanvasDocument, CanvasNode, ModelDescriptor, StoryEntity } from '../../../../shared/types.ts';

type SpecNode = Pick<CanvasNode, 'id' | 'type' | 'data'>;

function imageSpecMode(node: SpecNode, model: ModelDescriptor, canvas?: CanvasDocument, entities?: StoryEntity[]) {
  const mode = canonicalizeImageMode(node.data.mode);
  if (mode === 'upscale' || mode === 'image-to-image') return mode;
  return compatibleImageCount(node, canvas, undefined, model.supportsReferenceImages ? entities : undefined)
    ? 'image-to-image' : node.data.mode;
}

export function dockSpecChoices(node: SpecNode, model?: ModelDescriptor, canvas?: CanvasDocument,
  entities?: StoryEntity[], projectRatio?: AspectRatio) {
  const strict = node.type === 'image' && model?.capabilities?.strictImageSize;
  const specMode = strict ? imageSpecMode(node, model, canvas, entities) : node.data.mode;
  const aspectRatio = strict ? imageAspectRatio(node.data.aspectRatio, projectRatio) : node.data.aspectRatio;
  const autoSize = Boolean(strict && model.capabilities?.omitSizeOnAuto && aspectRatio === 'auto');
  const defaults = strict && !autoSize && !node.data.resolution
    ? reconcileNodeParamsForModel('image', { aspectRatio, mode: specMode }, model, 'select') : undefined;
  const resolution = autoSize ? undefined : node.data.resolution ?? (defaults?.aspectRatio ? undefined : defaults?.resolution);
  return {
    autoSize, specMode,
    displayData: strict ? { ...node.data, aspectRatio, resolution } : node.data,
    allowedAspectRatios: getAllowedAspectRatios(node.type, model, specMode),
    allowedResolutions: autoSize ? [] : getAllowedResolutions(node.type, model, aspectRatio, specMode),
    allowedDurations: getAllowedDurations(model),
  };
}

export function reconcileDockSelection(node: SpecNode, model?: ModelDescriptor, effectiveModel?: ModelDescriptor,
  data = node.data, canvas?: CanvasDocument, entities?: StoryEntity[], projectRatio?: AspectRatio) {
  if (node.type === 'image' && model?.capabilities?.strictImageSize) {
    // Compare the user's mode, not the inferred route. Adding a source alone must preserve saved settings.
    const changed = model.id !== effectiveModel?.id || model.providerId !== effectiveModel.providerId ||
      data.aspectRatio !== node.data.aspectRatio || data.mode !== node.data.mode;
    if (!changed) return {};
    const mode = imageSpecMode({ ...node, data }, model, canvas, entities);
    const aspectRatio = imageAspectRatio(data.aspectRatio, projectRatio);
    return reconcileNodeParamsForModel('image', { ...data, mode, aspectRatio }, model, 'select');
  }
  const patch = reconcileNodeParamsForModel(node.type, data, model);
  // Keep saved settings visible until the user switches models, chooses replacements or confirms a run.
  if (node.type === 'video' && model?.providerKind === 'opendesign-account' && model.id === effectiveModel?.id) {
    if (data.durationSec !== undefined) delete patch.durationSec;
    if (data.resolution !== undefined) delete patch.resolution;
  }
  return patch;
}

/**
 * Keep the node's saved aspect ratio (and video mode) for pricing estimates
 * so the dock matches executor.ts instead of sending a coerced fallback, while
 * keeping resolved defaults for missing resolution and duration.
 */
export function dockEstimateNode(node: CanvasNode, effectiveSpecNode: CanvasNode): MediaEstimateNode {
  if (node.type === 'image') {
    return {
      ...effectiveSpecNode,
      inferredResolution: !node.data.resolution,
      data: {
        ...effectiveSpecNode.data,
        aspectRatio: node.data.aspectRatio,
      },
    };
  }
  if (node.type !== 'video') return effectiveSpecNode;
  return {
    ...effectiveSpecNode,
    data: {
      ...effectiveSpecNode.data,
      mode: node.data.mode,
      aspectRatio: node.data.aspectRatio,
    },
  };
}
