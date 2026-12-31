import { randomUUID } from 'node:crypto';
import {
  entitiesForId, resolveDuplicateEntityId, selectLockRepairCandidate, type CharacterLockRepair,
} from '../../shared/entity-references.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { CanvasDocument, ProjectMetadata, StoryEntity } from '../../shared/types.ts';
import type { ProjectStore } from './store.ts';

export type ProjectPatchObject = Partial<Pick<ProjectMetadata, 'name' | 'description' | 'kind' | 'aspectRatio' | 'activeCanvasId' |
  'coverAssetPath' | 'entities' | 'tags' | 'sourceTemplateId'>> & { characterLockRepair?: CharacterLockRepair };

function staleChoice(): never {
  throw new NodeValidationError('Character lock changed. Refresh the project and choose again.');
}

export async function applyProjectUpdate(store: ProjectStore, projectId: string, body: ProjectPatchObject) {
  const repair = body.characterLockRepair;
  const canvas = repair ? await store.getCanvas(projectId, repair.canvasId) : undefined;
  const project = await store.updateProject(projectId, repair && canvas
    ? (current) => ({ entities: repairCharacterLock(canvas, current.entities, repair) })
    : body);
  return project;
}

export function repairCharacterLock(canvas: CanvasDocument, entities: StoryEntity[] = [], repair: CharacterLockRepair) {
  const { canvasId, nodeId, characterId, scope } = repair;
  const node = canvas.nodes.find(item => item.id === nodeId);
  const lock = canvas.consistencyLock;
  const matches = entitiesForId(entities, characterId, canvasId, nodeId);
  const chosen = selectLockRepairCandidate(matches, repair, entities);
  if (canvas.id !== canvasId || (node?.type !== 'image' && node?.type !== 'video') ||
      !lock?.locked || !lock.characterIds?.includes(characterId) || matches.length < 2 ||
      !chosen || (scope !== 'shot' && scope !== 'project')) {
    staleChoice();
  }

  const { index } = chosen;
  const shot = { canvasId, nodeId };
  if (matches.every(match => !match.entity.lockRecovery)) {
    const result = resolveDuplicateEntityId(entities, characterId, index, scope === 'shot' ? shot : undefined);
    if (result) return result.entities;
  }
  // Never replace another shot's decision with a stale project-wide choice.
  if (scope !== 'shot') staleChoice();
  const used = new Set(entities.flatMap(item =>
    [item.id, item.lockRecovery?.legacyId].filter((id): id is string => Boolean(id))));
  const allocate = () => {
    let id: string;
    do id = `ent-${randomUUID().slice(0, 6)}`; while (used.has(id));
    used.add(id);
    return id;
  };
  const matched = new Set(matches.map(match => match.index));
  return entities.map((item, i) => {
    if (!matched.has(i)) return item;
    if (item.lockRecovery?.legacyId === characterId) {
      if (i !== index) return item;
      const exists = item.lockRecovery.shots.some(s => s.canvasId === canvasId && s.nodeId === nodeId);
      return exists ? item : { ...item, lockRecovery: { legacyId: characterId, shots: [...item.lockRecovery.shots, shot] } };
    }
    // Saved collision from an older extraction: move the new candidate into the recovery group.
    return {
      ...item,
      id: allocate(),
      lockRecovery: { legacyId: characterId, shots: i === index ? [shot] : [] },
    };
  });
}
