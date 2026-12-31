import { useMemo } from 'react';
import type { CanvasNode, ModelDescriptor } from '@shared/types';
import { canvasKey, useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';
import { falReferencePlan } from './falReferencePlan';

export function FalReferenceHint({ node, model }: { node: CanvasNode; model: ModelDescriptor }) {
  const copy = useI18n();
  const canvas = useAppStore(s => s.getActiveCanvas());
  const entities = useAppStore(s => s.getActiveProject()?.entities);
  const assets = useAppStore(s => canvas && s.projectAssets[canvas.projectId]);
  const provider = useAppStore(s => s.providers.find(p => p.id === node.data.providerId));
  const catalogReady = useAppStore(s => s.modelsLoaded && s.modelsStatus === 'ready' &&
    !s.modelWarnings.some(w => (!w.providerId || w.providerId === model.providerId) && (!w.modality || w.modality === 'image')) &&
    s.models.includes(model));
  const health = useAppStore(s => canvas && s.getCheckedMediaHealth(canvasKey(canvas.projectId, canvas.id)));
  const plan = useMemo(() => {
    if (catalogReady && canvas && entities && provider && assets) {
      return falReferencePlan(canvas, node, model, provider, entities, assets, health);
    }
  }, [catalogReady, canvas, node, model, provider, entities, assets, health]);
  if (!plan) return null;
  return (
    <div className="otv-dock-status-banner" role="status" data-testid="dock-fal-reference-plan">
      {copy.falReferencePlan(plan.selected, plan.omitted.join(copy.fileSeparator))}
    </div>
  );
}
