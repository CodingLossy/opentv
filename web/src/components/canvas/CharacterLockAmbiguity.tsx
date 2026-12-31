import { useState } from 'react';
import { Button } from 'open-design-ui/button';
import { ambiguousCandidateLabel, ambiguousLockCharacters } from '@shared/entity-references';
import { useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';
import { recoverAmbiguousCharacterLock } from '@/store/characterLockRecovery';
import type { CanvasDocument, CanvasNode, StoryEntity } from '@shared/types';

export function CharacterLockAmbiguity({ canvas, node, entities }: {
  node: CanvasNode;
  canvas?: CanvasDocument;
  entities?: readonly StoryEntity[];
}) {
  const copy = useI18n().workspace;
  const projectId = useAppStore(state => state.activeProjectId);
  const updateProject = useAppStore(state => state.updateProject);
  const pushToast = useAppStore(state => state.pushToast);
  const [pending, setPending] = useState<string>();
  const [projectWide, setProjectWide] = useState(false);
  if (!canvas || (node.type !== 'image' && node.type !== 'video')) return null;
  const groups = ambiguousLockCharacters(canvas, entities, node.id);
  if (groups.length === 0) return null;

  const labelFormat = {
    withVoice: copy.characterLockCandidateVoice,
    withoutVoice: copy.characterLockCandidateNoVoice,
  };

  const choose = async (characterId: string, entity: StoryEntity, index: number, label: string, all: boolean) => {
    if (pending) return;
    setPending(`${characterId}:${index}`);
    try {
      const resolved = await recoverAmbiguousCharacterLock({
        projectId,
        entities,
        characterId,
        selected: entity,
        canvasId: canvas.id,
        nodeId: node.id,
        updateProject,
        confirmProject: all ? () => useAppStore.getState().requestConfirmation(
          copy.characterLockConfirm(label, characterId),
        ) : undefined,
      });
      if (resolved) pushToast(copy.characterLockUpdated, 'success');
    } finally {
      setPending(undefined);
    }
  };

  return (
    <div role="alert" className="otv-dock-status-banner" data-testid="character-lock-ambiguity">
      <div className="otv-muted">{copy.characterLockTitle} · {copy.characterLockHint}</div>
      {groups.some(group => group.matches.every(match => !match.entity.lockRecovery)) && (
        <label><input type="checkbox" checked={projectWide} disabled={Boolean(pending)}
          onChange={event => setProjectWide(event.target.checked)} /> {copy.characterLockProject}</label>
      )}
      {groups.map(group => {
        const canApplyProjectWide = projectWide && group.matches.every(item => !item.entity.lockRecovery);
        return (
          <div key={group.id} className="otv-dock-status-banner-actions" data-testid={`character-lock-group-${group.id}`}>
            <span>{group.id}</span>
            {group.matches.map(match => {
              const label = ambiguousCandidateLabel(match.entity, group.matches, labelFormat);
              return (
                <Button
                  key={`${match.entity.id}:${match.index}`}
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid={`character-lock-candidate-${group.id}-${match.index}`}
                  aria-label={copy.characterLockUse(label)}
                  loading={pending === `${group.id}:${match.index}`}
                  disabled={Boolean(pending)}
                  onClick={() => void choose(group.id, match.entity, match.index, label, canApplyProjectWide)}
                >
                  {label}
                </Button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
