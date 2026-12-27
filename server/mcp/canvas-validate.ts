import { compatibleVideoModel, imageModelMatches } from '../../shared/media-model.ts';
import * as z from 'zod';
import { workflowLevels, withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { ignoresLockedImages, unresolvedLockRoutes, withDefaultImageModel } from '../../shared/consistency-images.ts';
import { imageReferenceCounter } from '../../shared/compatible-image-inputs.ts';
import { singleImageVideoProvider } from '../../shared/local-video-engine.ts';
import { isTemplateMedia, mediaHealthKey } from '../../shared/media-refs.ts';
import { isModelAvailable, matchOpenDesignModel } from '../../shared/model-capabilities.ts';
import { resolveModelAlias } from '../../shared/model-presets.ts';
import {
  canvasMediaInputs,
  getOrderedIncomingEntries,
  resolveCanvasVideoMode,
  collectConsumedNodeMediaRefs,
  formatWorkflowValidationIssue,
  isWorkflowSource,
  normalizeImageMode,
  validationMessage,
  workflowInputIssues,
  type ConsumedMediaRef,
  type MediaHealthMap,
  type NodeValidationLocale,
} from '../../shared/node-validation.ts';
import type {
  CanvasDocument,
  CanvasNode,
  ModelCatalogWarning,
  ModelDescriptor,
  ModelModality,
  NodeType,
  ProviderConfig,
  StoryEntity,
} from '../../shared/types.ts';
import { parseWorkflowScope } from '../../shared/workflow-scope.ts';
import { inspectCanvasMediaHealth } from '../media/validate-media.ts';
import { normalizeCanvasMedia } from '../projects/account-models.ts';
import type { McpToolCategory, McpToolDefinition } from './tools.ts';

export const VALIDATE_CANVAS_MCP_TOOL_CATEGORIES = {
  opentv_validate_canvas: 'execution',
} satisfies Record<string, McpToolCategory>;

const VALIDATION_LOCALE_TABLE: Record<string, NodeValidationLocale> = {
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  en: 'en-US',
  'en-us': 'en-US',
  ja: 'ja-JP',
  'ja-jp': 'ja-JP',
  ko: 'ko-KR',
  'ko-kr': 'ko-KR',
};

function resolveValidationLocale(locale?: string): NodeValidationLocale {
  const key = locale?.trim().toLowerCase() ?? '';
  return VALIDATION_LOCALE_TABLE[key] ?? 'en-US';
}

function modalityForNodeType(type: NodeType): ModelModality | undefined {
  switch (type) {
    case 'text':
    case 'script':
    case 'director':
      return 'text';
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    default:
      return undefined;
  }
}

export type CanvasValidationSeverity = 'error' | 'warning';

export interface CanvasValidationItem {
  severity: CanvasValidationSeverity;
  code: string;
  message: string;
  nodeId?: string;
  nodeIds?: string[];
  nodeType?: NodeType;
  edgeId?: string;
  mode?: string;
  relativePath?: string;
  modelId?: string;
  providerId?: string;
}

export interface CanvasValidationSummary {
  totalNodes: number;
  executableNodes: number;
  sourceNodes: number;
  totalEdges: number;
  errorCount: number;
  warningCount: number;
}

export interface CanvasValidationReport {
  valid: boolean;
  projectId: string;
  canvasId: string;
  canvasRevision?: string;
  summary: CanvasValidationSummary;
  executionLevels: string[][];
  issues: CanvasValidationItem[];
  warnings: CanvasValidationItem[];
}

export interface ValidateCanvasOptions {
  canvas: CanvasDocument;
  entities?: readonly StoryEntity[];
  nodeIds?: readonly string[];
  locale?: NodeValidationLocale;
  models?: readonly ModelDescriptor[];
  providers?: readonly ProviderConfig[];
  catalogWarnings?: readonly ModelCatalogWarning[];
  mediaHealth?: MediaHealthMap;
  checkModels?: boolean;
}

function findCycleNodeIds(canvas: CanvasDocument, nodes: readonly CanvasNode[]): string[] {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const outgoing = new Map<string, string[]>();
  const selfLoops = new Set<string>();
  for (const node of nodes) {
    outgoing.set(node.id, []);
  }
  for (const edge of canvas.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    if (edge.source === edge.target) {
      selfLoops.add(edge.source);
    }
    outgoing.get(edge.source)?.push(edge.target);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const inCycle = new Set<string>();

  const strongConnect = (id: string) => {
    indices.set(id, index);
    lowlink.set(id, index);
    index += 1;
    stack.push(id);
    onStack.add(id);

    for (const next of outgoing.get(id) ?? []) {
      if (!indices.has(next)) {
        strongConnect(next);
        lowlink.set(id, Math.min(lowlink.get(id) ?? 0, lowlink.get(next) ?? 0));
      } else if (onStack.has(next)) {
        lowlink.set(id, Math.min(lowlink.get(id) ?? 0, indices.get(next) ?? 0));
      }
    }

    if (lowlink.get(id) === indices.get(id)) {
      const component: string[] = [];
      let member = stack.pop();
      while (member !== undefined) {
        onStack.delete(member);
        component.push(member);
        if (member === id) break;
        member = stack.pop();
      }
      if (component.length > 1 || (component.length === 1 && selfLoops.has(component[0]))) {
        for (const memberId of component) inCycle.add(memberId);
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node.id)) strongConnect(node.id);
  }
  return nodes.filter((node) => inCycle.has(node.id)).map((node) => node.id);
}

function matchCatalogModels(
  models: readonly ModelDescriptor[],
  rawModelId: string,
  modality: ModelModality,
  providerId?: string,
): ModelDescriptor[] {
  if (modality === 'image') return imageModelMatches(models, rawModelId, providerId);
  const trimmed = rawModelId.trim();
  if (!trimmed) return [];
  const resolved = resolveModelAlias(trimmed);
  const byModality = models.filter(
    (entry) => entry.modality === modality && (!providerId || entry.providerId === providerId),
  );
  const direct = byModality.filter(
    (entry) =>
      entry.id === trimmed ||
      entry.id === resolved ||
      entry.aliases?.includes(trimmed) ||
      entry.aliases?.includes(resolved),
  );
  if (direct.length > 0) return direct;
  const od = matchOpenDesignModel(trimmed, resolved, modality, byModality);
  return od ? [od] : [];
}

export function collectWorkflowConsumedMediaRefs(
  canvas: CanvasDocument,
  options: {
    nodeIds?: readonly string[];
    entities?: readonly StoryEntity[];
    models?: readonly ModelDescriptor[];
    providers?: readonly ProviderConfig[];
    catalogWarnings?: readonly ModelCatalogWarning[];
  } = {},
): ConsumedMediaRef[] {
  const targetSet = options.nodeIds !== undefined ? new Set(options.nodeIds) : undefined;
  const executableNodes = canvas.nodes.filter(
    (node) => (!targetSet || targetSet.has(node.id)) && !isWorkflowSource(canvas, node),
  );
  const unresolved = unresolvedLockRoutes(canvas, options.catalogWarnings);
  const levels = workflowLevels(withReferenceDependencies(canvas, options.entities, options.models, options.providers, unresolved), executableNodes);
  if (!levels) return [];

  const templateImageKeys = new Set<string>();
  for (const node of canvas.nodes) {
    for (const ref of node.data?.outputAssets ?? []) {
      if (isTemplateMedia(ref) && ref.kind === 'image') {
        templateImageKeys.add(mediaHealthKey(ref.kind, ref.relativePath));
      }
    }
  }

  const refs: ConsumedMediaRef[] = [];
  const planned = new Set<string>();
  for (const level of levels) {
    for (const node of level) {
      for (const ref of collectConsumedNodeMediaRefs(canvas, node, {
        plannedUpstreamNodeIds: planned,
        entities: options.entities,
        model: node.type === 'video' && !unresolved?.has(node.id) ? compatibleVideoModel(options.models, node.data.model, node.data.providerId) : undefined,
        catalog: unresolved?.has(node.id) ? [] : options.models, providers: unresolved?.has(node.id) ? undefined : options.providers,
      })) {
        if (templateImageKeys.has(mediaHealthKey(ref.kind, ref.relativePath))) continue;
        refs.push(ref);
      }
    }
    for (const node of level) planned.add(node.id);
  }
  return refs;
}

function isCatalogFailureWarning(warning: ModelCatalogWarning): boolean {
  return (
    warning.code === 'text_catalog_failed' ||
    warning.code === 'media_catalog_failed' ||
    warning.code === 'provider_catalog_failed'
  );
}

export async function validateCanvasWorkflow(
  options: ValidateCanvasOptions,
): Promise<CanvasValidationReport> {
  const { canvas, entities, nodeIds, models, providers, catalogWarnings, mediaHealth } = options;
  const locale: NodeValidationLocale = options.locale ?? 'en-US';
  const issues: CanvasValidationItem[] = [];
  const warnings: CanvasValidationItem[] = [];

  if (nodeIds !== undefined) {
    parseWorkflowScope({ nodeIds });
  }

  const nodeById = new Map<string, CanvasNode>(canvas.nodes.map((node) => [node.id, node]));

  for (const edge of canvas.edges) {
    if (edge.source === edge.target) {
      issues.push({
        severity: 'error',
        code: 'self_loop_edge',
        edgeId: edge.id,
        nodeId: edge.source,
        message: `Edge "${edge.id}" connects node "${edge.source}" to itself.`,
      });
      continue;
    }
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) {
      issues.push({
        severity: 'error',
        code: 'dangling_edge',
        edgeId: edge.id,
        message: `Edge "${edge.id}" references a missing node (source="${edge.source}", target="${edge.target}").`,
      });
    }
  }

  const targetSet = nodeIds !== undefined ? new Set(nodeIds) : undefined;
  if (targetSet) {
    for (const requestedId of targetSet) {
      if (!nodeById.has(requestedId)) {
        issues.push({
          severity: 'error',
          code: 'unknown_node_id',
          nodeId: requestedId,
          message: `Requested node "${requestedId}" does not exist on canvas "${canvas.id}".`,
        });
      }
    }
  }

  const scopedNodes = canvas.nodes.filter((node) => !targetSet || targetSet.has(node.id));
  const sourceNodes = scopedNodes.filter((node) => isWorkflowSource(canvas, node));
  const executableNodes = scopedNodes.filter((node) => !isWorkflowSource(canvas, node));

  const unresolved = unresolvedLockRoutes(canvas, catalogWarnings);
  const scheduledCanvas = withReferenceDependencies(canvas, entities, models, providers, unresolved);
  const levels = workflowLevels(scheduledCanvas, executableNodes);
  let executionLevels: string[][] = [];

  if (!levels) {
    const cycleNodeIds = findCycleNodeIds(scheduledCanvas, executableNodes);
    issues.push({
      severity: 'error',
      code: 'workflow_cycle',
      nodeIds: cycleNodeIds,
      message: `Canvas workflow contains a dependency cycle involving nodes: ${cycleNodeIds.join(', ')}.`,
    });
  } else {
    executionLevels = levels.map((level) => level.map((node) => node.id));
    for (const entry of workflowInputIssues(canvas, nodeIds, locale, entities, models, mediaHealth, undefined, providers, unresolved)) {
      const formatted = formatWorkflowValidationIssue(
        entry.issue,
        entry.node,
        entry.totalNodes,
        entry.locale,
      );
      issues.push({
        severity: 'error',
        code: formatted.code,
        message: formatted.message,
        nodeId: formatted.nodeId,
        nodeType: formatted.nodeType,
        ...(formatted.mode ? { mode: formatted.mode } : {}),
      });
    }
  }

  const failedCatalogModalities = new Set<ModelModality>();
  const failedCatalogProviders = new Set<string>();
  let hasGlobalCatalogFailure = false;
  if (options.checkModels !== false && catalogWarnings?.length) {
    for (const warning of catalogWarnings) {
      if (!isCatalogFailureWarning(warning)) continue;
      if (warning.modality) failedCatalogModalities.add(warning.modality);
      else if (warning.providerId) failedCatalogProviders.add(warning.providerId);
      else hasGlobalCatalogFailure = true;
      warnings.push({
        severity: 'warning',
        code: warning.code,
        providerId: warning.providerId,
        message: warning.message,
      });
    }
  }

  if (options.checkModels !== false && models) {
    const providerById = new Map((providers ?? []).map((p) => [p.id, p]));
    let countReferences: ReturnType<typeof imageReferenceCounter> | undefined;
    let countIgnored: ReturnType<typeof imageReferenceCounter> | undefined;
    const countLockedConsistencyRefs = (node: CanvasNode, ignoresImages = false) => {
      // Ignored sheets can run alongside the shot, so count the entire selected scope.
      if (ignoresImages || !levels) {
        countIgnored ??= imageReferenceCounter(canvas, new Set(executableNodes.map(n => n.id)), entities);
        return countIgnored(node);
      }
      if (!countReferences) {
        const levelByNode = new Map<string, number>();
        levels.forEach((level, i) => level.forEach(n => levelByNode.set(n.id, i)));
        countReferences = imageReferenceCounter(canvas, (source, target) =>
          (levelByNode.get(source) ?? Infinity) < (levelByNode.get(target) ?? -1), entities);
      }
      return countReferences(node);
    };

    for (const node of executableNodes) {
      const boundModel = (canvas.consistencyLock?.locked ? withDefaultImageModel(node, providers) : node).data.model?.trim();
      const modality = modalityForNodeType(node.type);
      if (!boundModel || !modality) continue;
      const matches = matchCatalogModels(models, boundModel, modality, node.data.providerId);
      const matched = matches.find((entry) => isModelAvailable(entry)) ?? matches[0];
      if (!matched) {
        const providerFailed = node.data.providerId
          ? failedCatalogProviders.has(node.data.providerId)
          : failedCatalogProviders.size > 0;
        if (hasGlobalCatalogFailure || failedCatalogModalities.has(modality) || providerFailed) {
          continue;
        }
        warnings.push({
          severity: 'warning',
          code: 'model_not_found',
          nodeId: node.id,
          nodeType: node.type,
          modelId: boundModel,
          message: `Node "${node.data.label?.trim() || node.id}" binds model "${boundModel}", which was not found in the active ${modality} model catalog.`,
        });
      } else if (!isModelAvailable(matched)) {
        warnings.push({
          severity: 'warning',
          code: 'model_unavailable',
          nodeId: node.id,
          nodeType: node.type,
          modelId: matched.id,
          message: `Node "${node.data.label?.trim() || node.id}" binds model "${matched.id}", which is currently unavailable in local provider configuration.`,
        });
      } else if (!unresolved?.has(node.id) && matches.length === 1 && node.type === 'image' && canvas.consistencyLock?.locked && entities?.length && normalizeImageMode(node.data.mode, matched.id) !== 'upscale') {
        const effectiveNode = { ...node, data: { ...node.data, model: matched.id, providerId: matched.providerId } };
        const ignoresImages = ignoresLockedImages(effectiveNode, models, providers);
        const { lockedCount, totalUniqueImages } = countLockedConsistencyRefs(effectiveNode, ignoresImages);
        if (lockedCount > 0) {
          const provider = providerById.get(matched.providerId);
          const providerKind = provider?.kind ?? matched.providerKind;
          if (ignoresImages) {
            warnings.push({
              severity: 'warning',
              code: 'consistency_images_ignored_by_model',
              nodeId: node.id,
              nodeType: node.type,
              modelId: matched.id,
              providerId: matched.providerId,
              message: `Node "${node.data.label?.trim() || node.id}" binds "${matched.id}", which does not accept image references; ${lockedCount} locked consistency reference image(s) will be ignored.`,
            });
          } else if ((providerKind === 'fal' || providerKind === 'wavespeed') && totalUniqueImages > 1) {
            warnings.push({
              severity: 'warning',
              code: 'consistency_images_truncated_by_provider',
              nodeId: node.id,
              nodeType: node.type,
              modelId: matched.id,
              providerId: matched.providerId,
              message: `Node "${node.data.label?.trim() || node.id}" uses single-image provider "${providerKind}", so only the first of ${totalUniqueImages} reference image(s) will be sent and locked consistency references may be truncated.`,
            });
          }
        }
      } else if (!unresolved?.has(node.id) && matches.length === 1 && node.type === 'video') {
        const effectiveNode = { ...node, data: { ...node.data, model: matched.id } };
        const videoMode = resolveCanvasVideoMode(canvas, effectiveNode, false, matched, false, models);
        if (videoMode === 'reference-to-video' && !issues.some(i => i.nodeId === node.id &&
            (i.code.startsWith('media_input_') || i.code === 'video_ref_single_image'))) {
          const provider = providerById.get(matched.providerId);
          if (singleImageVideoProvider(provider?.kind ?? matched.providerKind, provider) &&
              countLockedConsistencyRefs(effectiveNode).totalUniqueImages > 1) {
            issues.push({
              severity: 'error', code: 'video_ref_single_image',
              nodeId: node.id, nodeType: node.type, mode: videoMode,
              modelId: matched.id, providerId: matched.providerId,
              message: validationMessage('video_ref_single_image', locale),
            });
          }
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    projectId: canvas.projectId,
    canvasId: canvas.id,
    ...(canvas.revision ? { canvasRevision: canvas.revision } : {}),
    summary: {
      totalNodes: scopedNodes.length,
      executableNodes: executableNodes.length,
      sourceNodes: sourceNodes.length,
      totalEdges: canvas.edges.length,
      errorCount: issues.length,
      warningCount: warnings.length,
    },
    executionLevels,
    issues,
    warnings,
  };
}

export function createValidateCanvasMcpTools(): McpToolDefinition[] {
  return [
    {
      name: 'opentv_validate_canvas',
      title: 'Validate Canvas Workflow',
      description:
        'Preflight-validate a canvas DAG before running paid nodes: checks dangling/self-loop edges, dependency cycles, topological execution levels, required node inputs, consumed media health, and bound model availability.',
      readOnlyHint: true,
      inputShape: {
        projectId: z.string().min(1),
        canvasId: z.string().optional(),
        nodeIds: z.array(z.string().min(1)).optional(),
        checkModels: z.boolean().optional(),
      },
      handler: async (args, deps) => {
        const nodeIds = Array.isArray(args.nodeIds) ? (args.nodeIds as string[]) : undefined;
        if (nodeIds !== undefined) {
          parseWorkflowScope({ nodeIds });
        }

        const projectId = String(args.projectId);
        const project = await deps.projectStore.getProject(projectId);
        const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
        await normalizeCanvasMedia(deps.providers, canvas.nodes);
        if (deps.state) {
          deps.state.currentProjectId = canvas.projectId;
          deps.state.currentCanvasId = canvas.id;
        }

        const { models, warnings: catalogWarnings } = await deps.providers.listModelsWithWarnings({
          signal: deps.signal,
        });
        const providers = (args.checkModels !== false || canvas.consistencyLock?.locked) && deps.providers.listProviders
          ? await deps.providers.listProviders()
          : undefined;
        // Resolve unpinned and AtlasCloud frame routes on this validation snapshot only.
        for (const node of canvas.nodes) {
          const { providerId, model, mode } = node.data;
          if (node.type !== 'video' || (nodeIds && !nodeIds.includes(node.id)) ||
              (providerId && providerId !== 'atlascloud' && model) || model?.startsWith('opendesign:')) continue;
          const videoMode = resolveCanvasVideoMode(canvas, node, true);
          if (videoMode !== 'image-to-video' && videoMode !== 'first-last-frame') continue;
          const incoming = getOrderedIncomingEntries(canvas, node.id);
          if (!canvasMediaInputs(node, incoming, new Set(incoming.map(entry => entry.source.id))).imageEntries.length) continue;
          try {
            const binding = await deps.providers.resolveModel(model, 'video', providerId, deps.signal, {
              mode: videoMode, nodeMode: mode ?? '', hasFirstFrame: true, hasLastFrame: videoMode === 'first-last-frame',
            });
            node.data = { ...node.data, model: binding.model.id, providerId: binding.provider.id };
          } catch (error) {
            if (deps.signal?.aborted) throw error;
            // Retain the saved selection for the catalog diagnostics below.
          }
        }
        const consumedRefs = collectWorkflowConsumedMediaRefs(canvas, {
          nodeIds,
          entities: project.entities,
          models, providers, catalogWarnings,
        });
        const mediaHealth = consumedRefs.length
          ? await inspectCanvasMediaHealth(deps.projectStore, project, canvas, {
              signal: deps.signal,
              assets: consumedRefs,
            })
          : {};

        const report = await validateCanvasWorkflow({
          canvas,
          entities: project.entities,
          nodeIds,
          locale: resolveValidationLocale(deps.locale),
          models,
          providers,
          catalogWarnings,
          mediaHealth,
          checkModels: args.checkModels !== false,
        });
        return { ...report };
      },
    },
  ];
}
