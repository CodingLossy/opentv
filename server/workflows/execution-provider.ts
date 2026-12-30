import type { NodeModelBindingInput, NodeModelBindingResult } from '../providers/store.ts';
import type { FrameReviewer } from '../remake/keyframe-review.ts';
import type { TakeReviewer } from '../remake/take-observer.ts';
import type { CanvasDocument, ModelDescriptor, VideoOrder } from '../../shared/types.ts';
import type { VideoOrderUpdate } from '../providers/media-recovery.ts';
import { canonicalizeVideoMode } from '../../shared/model-capabilities.ts';
import { referenceProtocol } from '../../shared/video-references.ts';
import { videoUpscaleProtocol } from '../../shared/video-upscale.ts';
import { syncBindingProvider } from '../../shared/sync-lipsync.ts';
import type { ExpectedVideoSpecs } from '../../shared/workflow-scope.ts';
import { usesRunway, type UpscaleReview } from '../../shared/runway.ts';
import type { ProviderGatewayLike } from './executor.ts';
import { assertValidMediaInputs, type MediaInputCheckItem } from '../media/validate-media.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { NodeModelValidationContext as InputContext } from './image-inputs.ts';
import type { BeforeVideoDispatch, VideoQueueStateEvent } from '../providers/opendesign.ts';
import type { VideoReceipt } from '../providers/media-recovery.ts';
import type { AspectRatio, CanvasNode } from '../../shared/types.ts';
import type { ExecutionOptions } from './execution-guard.ts';

// Use the same provider for preflight and generation without mutating the stored node.
function hasPriorAtlasCloudTake(node: CanvasNode): boolean {
  if (node.data.providerId !== 'atlascloud') return false;
  if (node.data.model?.trim().startsWith('opendesign:')) return false;
  return Boolean(node.data.takeHistory?.some((take) => take.providerId === 'atlascloud'));
}

export function bindExecutionProvider(node: CanvasNode, options: ExecutionOptions & { expectedVideoSpecs?: ExpectedVideoSpecs }) {
  const type = node.type;
  const isMedia = type === 'image' || type === 'video' || type === 'audio';
  let required = isMedia
    ? options.requiredProviderIds?.[type] ?? options.requiredProviderId
    : undefined;
  // Pin an imported node to the service shown at confirmation. The provider
  // rechecks the complete binding against live configuration before dispatch.
  const binding = type === 'video' && !node.data.providerId && options.expectedVideoSpecs?.[node.id]?.syncBinding;
  if (required === undefined && binding) {
    try {
      required = syncBindingProvider(binding, node.data.model);
    } catch {
      throw new NodeValidationError('Confirm the current Sync destination before sending both files.');
    }
  }
  // Preserve explicit AtlasCloud BYOK billing boundary when a node already ran on AtlasCloud
  // so clearing the BYOK key blocks instead of silently switching to platform OpenDesign credits.
  if (!required && isMedia && hasPriorAtlasCloudTake(node)) {
    required = 'atlascloud';
  }
  const requiredProviderId = required === 'opendesign' ? 'opendesign-account' : required;
  if (requiredProviderId !== undefined && !requiredProviderId.trim()) {
    throw new NodeValidationError('An explicit provider ID cannot be empty.');
  }
  return {
    node: requiredProviderId ? { ...node, data: { ...node.data, providerId: requiredProviderId } } : node,
    requiredProviderId,
  };
}

export function requireUpscaleReview(node: CanvasNode, options: ExecutionOptions) {
  const review = options.upscales?.get(node.id);
  if (node.type === 'video' && videoUpscaleProtocol(node.data.model) && (!review || !('kind' in review) || (node.data.batchCount ?? 1) !== 1)) {
    throw new NodeValidationError('Review the source video and channel before upscaling.');
  }
  if (node.type === 'image' && usesRunway(node.data) && (!options.upscales?.has(node.id) || (node.data.batchCount ?? 1) !== 1)) {
    throw new NodeValidationError('Review the Runway upscale before running.');
  }
}

export interface GeneratedMediaOutput {
  buffer: Buffer;
  filename?: string;
  mimeType?: string;
  url?: string;
}

export interface NodeModelValidationContext extends InputContext {
  syncBinding?: string;
  videoEditInputs?: VideoEditInputs;
  providerChecks?: MediaInputCheckItem[];
}

export interface VideoEditInputs {
  videos: number;
  audio: boolean;
  styles: string[];
  missingStyle: boolean;
  sources?: Map<string, Blob>;
}

export interface WorkflowVideoInput {
  falSession?: import('../providers/fal-video.ts').FalSession;
  videoReview?: import('../../shared/video-upscale.ts').VideoUpscaleReview;
  outscale?: number;
  syncBinding?: string;
  beforeDispatch?: BeforeVideoDispatch;
  references?: import('../../shared/video-references.ts').VideoReferences;
  referenceReview?: import('../../shared/video-references.ts').ReferenceReview;
  useModelResolution?: boolean;
  useModelDuration?: boolean;
  editReplacement?: ReturnType<typeof import('./video-orders.ts').editReplacement>;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onQueueState?: (state: VideoQueueStateEvent) => Promise<void> | void;
  requiredProviderId?: string;
  videoBatch?: import('../workflows/video-batch.ts').VideoBatchItem;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
  onProgress?: (progress: number, message?: string) => void;
  model?: string;
  providerId?: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: AspectRatio;
  resolution?: string;
  durationSec?: number;
  generateAudio?: boolean;
  frameIssue?: InputContext['frameIssue'];
  firstFramePath?: string;
  lastFramePath?: string;
  referenceImagePaths?: string[];
  videoEditInputs?: VideoEditInputs;
  videoPath?: string;
  audioPath?: string;
  mode?: string;
  nodeMode?: string;
  seed?: number;
  idempotencyKey?: string;
  queueTicket?: number;
  queueMaxConcurrency?: number;
  queueAbortSignal?: AbortSignal;
  onQueueEntered?: () => void;
  signal?: AbortSignal;
}

export async function validateInputMedia(gateway: ProviderGatewayLike, node: CanvasNode, context: NodeModelValidationContext,
  upstream: { directImagePaths: string[]; missingDirectImages: MediaInputCheckItem[] }, mediaItems: MediaInputCheckItem[],
  videoMode: string | undefined, inferred: boolean, signal?: AbortSignal) {
  const deferEditMedia = videoMode === 'video-to-video' && mediaItems.length > 0 &&
    (inferred || (canonicalizeVideoMode(node.data.mode) === 'video-to-video' && await gateway.usesCompatibleVideo?.(node)));
  const deferred = deferEditMedia
    ? mediaItems.filter(item => item.kind === 'video' ? !item.forcedReason : item.kind === 'image' &&
      !upstream.directImagePaths.includes(item.absPath) && !upstream.missingDirectImages.includes(item)) : [];
  if (deferred.length) context.providerChecks = deferred;
  let checks = mediaItems.filter(item => !deferred.includes(item));
  const reference = videoMode === 'reference-to-video';
  if (reference && !referenceProtocol(context.referenceReview?.protocol)) {
    await assertValidMediaInputs(checks.filter(item => item.kind === 'image'), { signal });
    checks = checks.filter(item => item.kind !== 'image');
  }
  await assertValidMediaInputs(checks, { signal, selfContained: reference });
}

// Compatible edits decode the MP4 themselves and omit lock-only images. Other
// providers retain the usual checks. File-backed blobs live only for this run.
export async function validateBindings(gateway: ProviderGatewayLike, nodes: CanvasNode[], signal: AbortSignal | undefined,
  contexts: ReadonlyMap<string, NodeModelValidationContext>, sources = new Map<string, Blob>(), workflowPreflight = false) {
  for (const context of contexts.values()) {
    if (context.videoEditInputs) context.videoEditInputs.sources = sources;
  }
  const bindings = await gateway.validateMediaBindings?.(nodes, signal, contexts, workflowPreflight);
  for (const [id, context] of contexts) {
    const edit = bindings?.get(id);
    if (context.providerChecks?.length && !edit) {
      await assertValidMediaInputs(context.providerChecks, { signal });
    }
  }
  return bindings;
}

export interface GenerationGateway {
  /** Adapters with asynchronous discovery check again immediately before submission. */
  checksDispatch?: boolean;
  isAccountImage?(node: CanvasNode, signal?: AbortSignal, context?: NodeModelValidationContext): Promise<boolean>;
  withWorkflowAccount?<T>(run: () => Promise<T>): Promise<T>;
  reviewFrames?: FrameReviewer;
  reviewVideo?: TakeReviewer;
  preflightSyncVideo?(node: CanvasNode, context: NodeModelValidationContext, signal?: AbortSignal): Promise<void>;
  preflightAdaptationMedia?(nodes: CanvasNode[], signal?: AbortSignal): Promise<void>;
  validateMediaBindings?(
    nodes: CanvasNode[],
    signal?: AbortSignal,
    contexts?: ReadonlyMap<string, NodeModelValidationContext>,
    workflowPreflight?: boolean,
  ): Promise<void | ReadonlyMap<string, ModelDescriptor>>;
  resolveNodeModelBinding?(input: NodeModelBindingInput): Promise<NodeModelBindingResult>;

  falProviderIds?(): Promise<string[]>;
  recoverFalVideo?(order: VideoOrder, update: import('../providers/fal-video.ts').FalSession['update'],
    signal?: AbortSignal): Promise<GeneratedMediaOutput[] | undefined>;
  recoverVideo?(order: VideoOrder, update: VideoOrderUpdate, signal?: AbortSignal): Promise<Buffer | undefined>;
  implicitVideoModel?(node: CanvasNode, canvas: CanvasDocument, planned?: ReadonlySet<string>): Promise<ModelDescriptor | undefined>;
  usesCompatibleVideo?(node: CanvasNode): Promise<boolean>;
  isOpenDesignVideo?(node: CanvasNode, signal?: AbortSignal): Promise<boolean>;
  generateVideo(input: WorkflowVideoInput): Promise<{
    outputs: GeneratedMediaOutput[];
    model: string;
    providerId?: string;
    costUsd?: number;
  }>;

  generateText(input: {
    beforeDispatch?: () => Promise<void>;
    model?: string;
    providerId?: string;
    conversationKey?: string;
    prompt: string;
    systemPrompt?: string;
    temperature?: number;
    maxTokens?: number;
    responseFormatJson?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    model: string;
    providerId?: string;
    costUsd?: number;
  }>;

  generateImage(input: {
    requireImageBatch?: boolean;
    batchItem?: import('./image-batches.ts').ImageBatchItem;
    upscaleReview?: UpscaleReview;
    beforeDispatch?: () => Promise<void>; onDispatchRejected?: () => void;
    requiredProviderId?: string;
    model?: string;
    providerId?: string;
    prompt: string;
    negativePrompt?: string;
    aspectRatio?: AspectRatio;
    resolution?: string;
    background?: 'auto' | 'opaque' | 'transparent';
    outscale?: number;
    resolvedMask?: NodeModelValidationContext['resolvedMask'];
    imagePaths?: string[];
    consistencyImagePaths?: string[];
    seed?: number;
    mode?: string;
    idempotencyKey?: string;
    onProgress?: (progress: number, message?: string) => void;
    signal?: AbortSignal;
  }): Promise<{
    outputs: GeneratedMediaOutput[];
    model: string;
    providerId?: string;
    costUsd?: number;
    imageEdited?: boolean;
    imageSizeOmitted?: boolean;
  }>;

  generateAudio(input: {
    beforeDispatch?: () => Promise<void>;
    requiredProviderId?: string;
    model?: string;
    providerId?: string;
    prompt?: string;
    text?: string;
    voiceId?: string;
    mode?: string;
    audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
    durationSec?: number;
    idempotencyKey?: string;
    signal?: AbortSignal;
  }): Promise<{
    outputs: GeneratedMediaOutput[];
    model: string;
    voiceId?: string;
    providerId?: string;
    costUsd?: number;
  }>;
}
