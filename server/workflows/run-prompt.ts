import { applyImageScenarioToPrompt } from '../../shared/image-scenarios.ts';
import { entitiesForId } from '../../shared/entity-references.ts';
import type { NormalizedImageMode } from '../../shared/node-validation.ts';
import { getAllSelectedPresetIds, hasDelimitedPresetSnippet } from '../../shared/node-presets.ts';
import type { CanvasDocument, CanvasNode, ProjectMetadata } from '../../shared/types.ts';
import type { ProjectStore } from '../projects/store.ts';

export function imageRequestPrompt(data: CanvasNode['data'], prompt: string, mode: NormalizedImageMode) {
  const base = mode === 'image-to-image' && !prompt
    ? 'refine and enhance the input image while preserving subject and composition'
    : prompt;
  return applyImageScenarioToPrompt(base, data.imageScenarioId, data.imageBackground);
}

export async function composePrompt(
  store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  node: CanvasNode,
  upstreamPromptParts: readonly string[],
): Promise<string> {
  // Visual style/palette/composition/camera presets must never pollute audio dialogue/SFX prompts.
  const presets = node.type === 'audio' ? [] : getAllSelectedPresetIds(node.data.presets);
  const lock = node.type === 'image' || node.type === 'video' ? canvas.consistencyLock : undefined;
  const materials = presets.length || lock?.locked ? await store.listMaterials() : [];
  const snippets = new Map(materials.map(m => [m.id, m.promptSnippet]));
  const presetSnippets = presets.map(id => snippets.get(id)).filter((s): s is string => Boolean(s));
  const parts = [...upstreamPromptParts];
  if (lock?.locked) {
    const add = (id?: string) => {
      const snippet = id && snippets.get(id);
      if (snippet) parts.push(snippet);
    };
    if (lock.stylePrompt?.trim()) parts.push(lock.stylePrompt.trim());
    add(lock.styleId);
    add(lock.paletteId);
    for (const id of lock.characterIds ?? []) {
      const matches = entitiesForId(project.entities, id, canvas.id, node.id);
      if (!matches.length) add(id);
      for (const { entity } of matches) {
        if (entity.visualPrompt?.trim()) parts.push(`${entity.name}: ${entity.visualPrompt.trim()}`);
      }
    }
  }
  const existingBlocks = [node.data.prompt?.trim(), ...parts].filter(
    (p): p is string => Boolean(p && p.length > 0),
  );
  const missingPresetSnippets = presetSnippets.filter((snippet, index) => {
    const trimmed = snippet.trim();
    if (!trimmed) return false;
    const protectedSnippets = presetSnippets
      .filter((_, otherIndex) => otherIndex !== index)
      .map((other) => other.trim())
      .filter(Boolean);
    return !existingBlocks.some((block) => hasDelimitedPresetSnippet(block, trimmed, protectedSnippets));
  });
  return [...existingBlocks, ...missingPresetSnippets].join('\n\n');
}
