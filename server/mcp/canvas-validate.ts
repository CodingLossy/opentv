import { existsSync } from 'node:fs';
import * as z from 'zod';
import { workflowLevels, withReferenceDependencies } from '../../shared/canvas-inputs.ts';
import { isModelAvailable } from '../../shared/model-capabilities.ts';
import {
  formatWorkflowValidationIssue,
  isLocalRelativeMediaPath,
  isWorkflowSource,
  workflowInputIssues,
  type NodeValidationLocale,
} from '../../shared/node-validation.ts';
import type {
  CanvasDocument,
  CanvasNode,
  ModelDescriptor,
  NodeType,
  StoryEntity,
} from '../../shared/types.ts';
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

export type CanvasValidationSeverity = 'error' | 'warning';

export interface CanvasValidationItem {
  severity: CanvasValidationSeverity;
  code: string;
  message: string;
  nodeId?: string;
  nodeType?: NodeType;
  edgeId?: string;
  mode?: string;
  relativePath?: string;
  modelId?: string;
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
  checkAssetExists?: (relativePath: string) => Promise<boolean>;
}

function findCycleNodeIds(canvas: CanvasDocument, nodes: readonly CanvasNode[]): string[] {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }
  for (const edge of canvas.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }
  const queue = nodes.filter((node) => (inDegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    visited.add(current);
    for (const next of outgoing.get(current) ?? []) {
      const nextDegree = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }
  return nodes.filter((node) => !visited.has(node.id)).map((node) => node.id);
}

function matchCatalogModel(
  models: readonly ModelDescriptor[],
  modelId: string,
  providerId?: string,
): ModelDescriptor | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  return models.find((entry) => {
    if (providerId && entry.providerId && entry.providerId !== providerId) return false;
    return entry.id === trimmed || entry.id.endsWith(`/${trimmed}`);
  });
}

export async function validateCanvasWorkflow(
  options: ValidateCanvasOptions,
): Promise<CanvasValidationReport> {
  const { canvas, entities, nodeIds, models, checkAssetExists } = options;
  const locale: NodeValidationLocale = options.locale ?? 'en-US';
  const issues: CanvasValidationItem[] = [];
  const warnings: CanvasValidationItem[] = [];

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

  const targetSet = nodeIds && nodeIds.length > 0 ? new Set(nodeIds) : undefined;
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

  const scheduledCanvas = withReferenceDependencies(canvas, entities);
  const levels = workflowLevels(scheduledCanvas, executableNodes);
  let executionLevels: string[][] = [];

  if (!levels) {
    const cycleNodeIds = findCycleNodeIds(scheduledCanvas, executableNodes);
    issues.push({
      severity: 'error',
      code: 'workflow_cycle',
      message: `Canvas workflow contains a dependency cycle involving nodes: ${cycleNodeIds.join(', ')}.`,
    });
  } else {
    executionLevels = levels.map((level) => level.map((node) => node.id));
    for (const entry of workflowInputIssues(canvas, nodeIds, locale, entities, models)) {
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

  if (checkAssetExists) {
    const checkedPaths = new Map<string, boolean>();
    for (const node of scopedNodes) {
      const refs = [...(node.data.inputAssets ?? []), ...(node.data.outputAssets ?? [])];
      for (const ref of refs) {
        const rel = ref.relativePath?.trim();
        if (!rel || !isLocalRelativeMediaPath(rel)) continue;
        let exists = checkedPaths.get(rel);
        if (exists === undefined) {
          exists = await checkAssetExists(rel);
          checkedPaths.set(rel, exists);
        }
        if (!exists) {
          issues.push({
            severity: 'error',
            code: 'media_input_missing',
            nodeId: node.id,
            nodeType: node.type,
            relativePath: rel,
            message: `Node "${node.data.label?.trim() || node.id}" references missing local asset "${rel}".`,
          });
        }
      }
    }
  }

  if (models && models.length > 0) {
    for (const node of executableNodes) {
      const boundModel = node.data.model?.trim();
      if (!boundModel) continue;
      const matched = matchCatalogModel(models, boundModel, node.data.providerId);
      if (!matched) {
        warnings.push({
          severity: 'warning',
          code: 'model_not_found',
          nodeId: node.id,
          nodeType: node.type,
          modelId: boundModel,
          message: `Node "${node.data.label?.trim() || node.id}" binds model "${boundModel}", which was not found in the active model catalog.`,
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
        'Preflight-validate a canvas DAG before running paid nodes: checks dangling/self-loop edges, dependency cycles, topological execution levels, required node inputs, local referenced assets, and bound model availability.',
      readOnlyHint: true,
      inputShape: {
        projectId: z.string().min(1),
        canvasId: z.string().optional(),
        nodeIds: z.array(z.string().min(1)).optional(),
        checkModels: z.boolean().optional(),
      },
      handler: async (args, deps) => {
        const projectId = String(args.projectId);
        const project = await deps.projectStore.getProject(projectId);
        const canvas = await deps.projectStore.getCanvas(projectId, args.canvasId);
        await normalizeCanvasMedia(deps.providers, canvas.nodes);
        if (deps.state) {
          deps.state.currentProjectId = canvas.projectId;
          deps.state.currentCanvasId = canvas.id;
        }
        const models = args.checkModels === false
          ? undefined
          : (await deps.providers.listModelsWithWarnings()).models;
        const report = await validateCanvasWorkflow({
          canvas,
          entities: project.entities,
          nodeIds: Array.isArray(args.nodeIds) ? (args.nodeIds as string[]) : undefined,
          locale: resolveValidationLocale(deps.locale),
          models,
          checkAssetExists: async (relativePath) => {
            try {
              const absPath = await deps.projectStore.resolveAssetAbsolutePath(projectId, relativePath);
              return existsSync(absPath);
            } catch (err) {
              if (err instanceof Error) return false;
              return false;
            }
          },
        });
        return { ...report };
      },
    },
  ];
}
