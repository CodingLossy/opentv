import { BRAND } from '../../shared/brand.ts';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { resolveModelAlias } from '../../shared/model-presets.ts';
import type {
  CanvasDocument,
  CanvasNode,
  ProjectMetadata,
  StoryEntity,
} from '../../shared/types.ts';
import { MissingProviderCredentialsError } from '../providers/errors.ts';
import { LinkError } from '../providers/link.ts';
import { emitEvent } from '../events.ts';
import type { ProviderGatewayLike } from '../workflows/executor.ts';
import { computeStructuralCanvasRevision } from './canvas-revision.ts';
import { CanvasRevisionConflictError, type ProjectStore, readJsonFile, writeJsonAtomic } from './store.ts';

const CAST_VOICES = ['Zephyr', 'Puck', 'Kore', 'Fenrir'] as const;

export interface ExtractEntitiesOptions {
  locale?: string;
  signal?: AbortSignal;
  onPersist?: () => void;
  text?: string;
  canvasId?: string;
  expectedRevision?: string;
  conversationKey?: string;
  createCharacterNodes?: boolean;
  createMaterialPresets?: boolean;
  model?: string;
}

export interface ExtractEntitiesResult {
  entities: StoryEntity[];
  project: ProjectMetadata;
  canvas?: CanvasDocument;
  createdNodes: CanvasNode[];
}

function extractJsonArrayOrObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    const firstBracket = candidate.indexOf('[');
    const lastBracket = candidate.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      return JSON.parse(candidate.slice(firstBracket, lastBracket + 1));
    }
    throw new Error('Entity extraction LLM output did not contain valid JSON');
  }
}

function deterministicFallbackEntities(text: string): StoryEntity[] {
  const entities: StoryEntity[] = [];

  // Recover only names found in the script. A sample lead or location would become project data.
  const matches = new Set<string>();
  const cnNames = text.match(/(?:侦探|剑客|黑客|主角|女主|男主|少女|总裁)?[林苏沈顾陈陆江叶秦白][\u4e00-\u9fa5]{1,2}/g) ?? [];
  for (const m of cnNames) {
    matches.add(m.replace(/^(侦探|剑客|黑客|主角|女主|男主|少女|总裁)/, ''));
  }

  let voiceIdx = 0;
  for (const name of matches) {
    if (entities.length >= 4) break;
    const voiceId = CAST_VOICES[voiceIdx % CAST_VOICES.length];
    voiceIdx += 1;
    entities.push({
      id: `ent-${randomUUID().slice(0, 6)}`,
      name,
      kind: 'character',
      description: `剧本核心角色「${name}」`,
      visualPrompt: `Consistent East Asian character ${name}, detailed facial features, distinctive wardrobe matching the story setting`,
      voiceId,
    });
  }

  return entities;
}

function normalizeEntities(raw: unknown): StoryEntity[] {
  // Some providers return the script format (characters + shots) instead.
  const result = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const arr = Array.isArray(raw) ? raw : result.entities ?? result.characters;
  if (!Array.isArray(arr)) return [];

  let voiceCounter = 0;
  const out: StoryEntity[] = [];
  const seenNames = new Set<string>();

  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? '').trim();
    if (!name || seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());

    const rawKind = String(rec.kind ?? 'character').toLowerCase();
    const kind: StoryEntity['kind'] =
      rawKind === 'scene' || rawKind === 'location'
        ? 'scene'
        : rawKind === 'prop' || rawKind === 'item'
          ? 'prop'
          : 'character';

    const voiceId =
      kind === 'character'
        ? String(
            rec.voiceId && CAST_VOICES.includes(rec.voiceId as (typeof CAST_VOICES)[number])
              ? rec.voiceId
              : CAST_VOICES[voiceCounter++ % CAST_VOICES.length],
          )
        : undefined;

    out.push({
      id: String(rec.id || `ent-${randomUUID().slice(0, 6)}`),
      name,
      kind,
      description: String(rec.description || `${name}`),
      visualPrompt: String(
        rec.visualPrompt || rec.visual_prompt || rec.promptAnchor || rec.description || name,
      ),
      ...(voiceId ? { voiceId } : {}),
    });
  }

  return out;
}

export async function extractProjectEntities(
  store: ProjectStore,
  providers: ProviderGatewayLike,
  projectId: string,
  opts: ExtractEntitiesOptions = {},
): Promise<ExtractEntitiesResult> {
  const project = await store.getProject(projectId);
  const hasLibrary = !!store.userDataRoot;
  if (opts.createMaterialPresets && !hasLibrary) throw new Error('Material library not found');
  const targetCanvasId = opts.canvasId ?? project.activeCanvasId;
  let canvas = await store.getCanvas(project.id, targetCanvasId).catch(() => undefined);
  const initialStructural = canvas ? computeStructuralCanvasRevision(canvas) : undefined;
  let saveRevision = opts.expectedRevision;

  if (opts.expectedRevision && canvas?.revision !== opts.expectedRevision) {
    throw new CanvasRevisionConflictError(opts.expectedRevision, canvas?.revision ?? '');
  }
  const checkRevision = async () => {
    if (!opts.expectedRevision) return;
    const fresh = await store.getCanvas(project.id, targetCanvasId);
    if (fresh.revision !== opts.expectedRevision) {
      throw new CanvasRevisionConflictError(opts.expectedRevision, fresh.revision ?? '');
    }
  };
  const reconcileSaveRevision = async () => {
    if (!saveRevision) return;
    const fresh = await store.getCanvas(project.id, targetCanvasId);
    if (fresh.revision === saveRevision) {
      canvas = fresh;
      return;
    }
    if (initialStructural && computeStructuralCanvasRevision(fresh) === initialStructural) {
      canvas = fresh;
      saveRevision = fresh.revision;
      return;
    }
    throw new CanvasRevisionConflictError(saveRevision, fresh.revision ?? '');
  };
  let sourceText = (opts.text ?? '').trim();
  if (!sourceText && canvas) {
    const parts: string[] = [];
    for (const node of canvas.nodes) {
      if (node.type === 'text' || node.type === 'script' || node.type === 'director') {
        const snippet = (node.data.outputText || node.data.prompt || '').trim();
        if (snippet) parts.push(snippet);
        if (node.data.scriptShots?.length) {
          parts.push(
            node.data.scriptShots
              .map((s) => `${s.title}: ${s.scene} (${s.dialogue ?? ''})`)
              .join('\n'),
          );
        }
      }
    }
    sourceText = parts.join('\n\n').trim();
  }

  if (!sourceText) {
    sourceText = project.description || project.name;
  }

  // A project-only retry can reuse the saved links. Keep just the last digest
  // outside the project bundle, and invalidate it when the input or saved state changes.
  const receipt = !hasLibrary && opts.createCharacterNodes && canvas
    ? path.join(project.rootDir, '.opentv', 'entity-extraction.json') : undefined;
  const fingerprint = (entities: StoryEntity[]) => createHash('sha256').update(JSON.stringify([
    sourceText, opts.model, opts.conversationKey, canvas?.revision, entities,
  ])).digest('hex');
  if (receipt && project.entities?.length) {
    const last = await readJsonFile<string>(receipt).catch(() => undefined);
    opts.signal?.throwIfAborted();
    if (last === fingerprint(project.entities)) {
      return { entities: project.entities, project, canvas, createdNodes: [] };
    }
  }

  let extracted: StoryEntity[] = [];
  let modelSucceeded = false;
  try {
    const model = opts.model ? resolveModelAlias(opts.model) : undefined;
    opts.signal?.throwIfAborted();
    const llmRes = await providers.generateText({
      beforeDispatch: checkRevision,
      signal: opts.signal,
      model,
      conversationKey: opts.conversationKey,
      prompt: `请从以下剧本/创意文本中提取所有核心角色（character）、关键场景（scene）与重要道具（prop），并为每个角色生成用于保持跨镜头一致性的英文视觉提示词（visualPrompt）及分配音色（voiceId 仅从 Zephyr, Puck, Kore, Fenrir 中选择且不同角色尽量错开）：

${sourceText}

只使用原文中的角色、场景和道具，保留原名，不要虚构。严格返回 JSON 对象，entities 数组中每项包含 name、kind、description、visualPrompt，角色另含 voiceId。无可提取内容时返回 {"entities":[]}。`,
      systemPrompt:
        `你是 ${BRAND.displayName} 影视制片美术总监。只输出合法 JSON 对象，确保 character 的 visualPrompt 精准、可直接用于角色三视图和分镜生成。`,
      responseFormatJson: true,
    });
    extracted = normalizeEntities(extractJsonArrayOrObject(llmRes.text));
    modelSucceeded = extracted.length > 0;
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof LinkError || error instanceof MissingProviderCredentialsError || error instanceof CanvasRevisionConflictError) throw error;
    extracted = deterministicFallbackEntities(sourceText);
    if (!extracted.length) {
      // JSON.parse errors can include an excerpt of private model output.
      if (error instanceof SyntaxError) throw new Error('Entity extraction returned invalid JSON');
      throw error;
    }
  }

  opts.signal?.throwIfAborted();
  opts.onPersist?.();
  await reconcileSaveRevision();
  if (!extracted.length) return { entities: project.entities ?? [], project, canvas, createdNodes: [] };

  const cast = extracted.filter(e => e.kind === 'character');
  const sheetCanvas = opts.createCharacterNodes && cast.length ? canvas : undefined;
  const initialNodes = new Set(sheetCanvas?.nodes.map(n => n.id));
  const initialSheets = new Map(project.entities?.flatMap(e =>
    e.kind === 'character' && e.refNodeId && initialNodes.has(e.refNodeId) ? [[e.name.toLowerCase(), e.refNodeId]] : []));
  // A failed project.json replacement can leave a sheet without its entity link.
  // Include the original node ID so a copy cannot take the link on retry.
  const sheetKey = (canvasId: string, nodeId: string, name: string) => createHash('sha256')
    .update(JSON.stringify([project.id, canvasId, nodeId, name.toLowerCase()])).digest('hex');
  const names = sheetCanvas ? await store.creationNames(opts.locale) : undefined;
  const charImgBinding = sheetCanvas ? await providers
    .resolveNodeModelBinding?.({ nodeType: 'image', mode: 'text-to-image', aspectRatio: '16:9' })
    .catch(() => undefined) : undefined;

  let complete = true;
  const reconcile = (current: ProjectMetadata, latest?: CanvasDocument) => {
    opts.signal?.throwIfAborted();
    // Merge with existing entities by name (preserving existing refAssetPath / refNodeId if present)
    const merged = [...(current.entities ?? [])];
    const usedIds = new Set(merged.map(e => e.id));
    const characters: StoryEntity[] = [];
    for (const ent of extracted) {
      const idx = merged.findIndex(
        (e) => e.name.toLowerCase() === ent.name.toLowerCase() && e.kind === ent.kind,
      );
      if (idx >= 0) {
        merged[idx] = {
          ...merged[idx],
          ...ent,
          id: merged[idx].id,
          refAssetPath: merged[idx].refAssetPath,
          refNodeId: merged[idx].refNodeId,
        };
      } else {
        // Script providers can reuse a character ID across scripts or within one response.
        while (usedIds.has(ent.id)) ent.id = `ent-${randomUUID().slice(0, 6)}`;
        usedIds.add(ent.id);
        merged.push(ent);
      }
      // Preserve earlier casts without creating sheets or presets for unrelated scripts.
      if (ent.kind === 'character') characters.push(idx >= 0 ? merged[idx] : ent);
    }

    const createdNodes: CanvasNode[] = [];
    let recovered = false;
    if (names && latest && sheetCanvas) {
      const linked = new Set(merged.map(e => e.refNodeId));
      const { views } = names;
      const sheetY = -220;
      const spacing = 320;
      let nextX = 100;
      for (const { position } of latest.nodes) {
        if (position.y === sheetY) nextX = Math.max(nextX, position.x + spacing);
      }
      for (const char of characters) {
        // Another canvas may have claimed the reference meanwhile. This canvas keeps the sheet it already had.
        const initialSheet = initialSheets.get(char.name.toLowerCase());
        const sheet = latest.nodes.find(n => n.id === char.refNodeId) ?? latest.nodes.find(n => n.id === initialSheet);
        if (sheet) {
          char.refNodeId = sheet.id;
          continue;
        }
        const matches = (n: CanvasNode) => n.type === 'image' && n.data.extractedCharacterKey &&
          n.data.extractedCharacterKey === sheetKey(latest.id, n.id, char.name);
        // A concurrent retry can link the original before a user deletes it.
        // Check the initial canvas independently of the current project links.
        const removed = initialSheet ?? sheetCanvas.nodes.find(n =>
          matches(n) && !latest.nodes.some(current => current.id === n.id))?.id;
        if (removed) {
          if (char.refNodeId === removed) delete char.refNodeId;
          complete = false;
          continue;
        }
        const saved = latest.nodes.find(n => !linked.has(n.id) && matches(n));
        if (saved) {
          char.refNodeId = saved.id;
          recovered = true;
          continue;
        }
        const nodeId = `char-${randomUUID().slice(0, 6)}`;
        const node: CanvasNode = {
          id: nodeId,
          type: 'image',
          position: { x: nextX, y: sheetY },
          data: {
            label: `${views} · ${char.name}`,
            nodeType: 'image',
            status: 'idle',
            mode: 'text-to-image',
            ...(charImgBinding?.model ? { model: charImgBinding.model } : {}),
            ...(charImgBinding?.providerId ? { providerId: charImgBinding.providerId } : {}),
            aspectRatio: '16:9',
            ...(charImgBinding?.reconciledParams ?? {}),
            extractedCharacterKey: sheetKey(latest.id, nodeId, char.name),
            prompt: `Character turnaround reference sheet (front view, side profile, back view) on clean neutral studio background, ${char.visualPrompt}, ultra detailed, consistent design`,
          },
        };
        char.refNodeId = nodeId;
        nextX += spacing;
        createdNodes.push(node);
      }
    }
    return { entities: merged, createdNodes, recovered };
  };

  let updatedProject: ProjectMetadata | undefined;
  let createdNodes: CanvasNode[] = [];
  if (sheetCanvas) {
    for (let attempt = 0; ; attempt++) {
      opts.signal?.throwIfAborted();
      try {
        const saved = await store.mutateCanvas(project.id, sheetCanvas.id, async latest => {
          const current = await store.getProject(project.id);
          const { entities, createdNodes, recovered } = reconcile(current, latest);
          const staleCount = recovered && current.canvases.find(c => c.id === latest.id)?.nodeCount !== latest.nodes.length;
          return {
            patch: createdNodes.length ? { nodes: [...latest.nodes, ...createdNodes] } : staleCount ? {} : null,
            entities,
            meta: createdNodes,
          };
        }, { expectedRevision: saveRevision });
        canvas = saved.canvas;
        createdNodes = saved.meta;
        updatedProject = saved.project!;
        break;
      } catch (err) {
        if (attempt < 2 && saveRevision && err instanceof CanvasRevisionConflictError) {
          await reconcileSaveRevision();
          continue;
        }
        throw err;
      }
    }
  }
  if (canvas && createdNodes.length) {
    emitEvent({
      type: 'canvas:updated',
      projectId: project.id,
      canvasId: canvas.id,
      payload: { canvas },
    });
  }

  if (hasLibrary && cast.length && opts.createMaterialPresets !== false) {
    const existingMaterials = await store.listMaterials('character');
    for (const ent of cast) {
      const exists = existingMaterials.some(
        (m) => m.name.toLowerCase() === ent.name.toLowerCase(),
      );
      if (!exists) {
        opts.signal?.throwIfAborted();
        await store.createUserMaterial({
          category: 'character',
          name: ent.name,
          nameEn: ent.name,
          description: ent.description,
          promptSnippet: ent.visualPrompt,
          tags: ['角色提取', ent.voiceId ?? 'Zephyr'],
          aspectHint: project.aspectRatio,
          characterSheet: {
            appearance: ent.description,
            wardrobe: ent.visualPrompt,
            voiceStyle: ent.voiceId,
          },
        });
      }
    }
  }

  opts.signal?.throwIfAborted();
  updatedProject ??= await store.updateProject(project.id, current => ({ entities: reconcile(current).entities }));
  const merged = updatedProject.entities!;
  if (receipt && modelSucceeded && complete) {
    // A missing retry receipt must never turn a committed extraction into an error.
    await writeJsonAtomic(receipt, fingerprint(merged)).catch(() => undefined);
  }
  emitEvent({
    type: 'project:updated',
    projectId: updatedProject.id,
    payload: { project: updatedProject },
  });

  return {
    entities: merged,
    project: updatedProject,
    canvas,
    createdNodes,
  };
}
