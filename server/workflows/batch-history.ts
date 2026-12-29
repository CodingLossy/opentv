import type { CanvasNode } from '../../shared/types.ts';

// Selecting a version moves the cursor. Only a finished run appends a take with durationMs.
export function batchHistory(node: CanvasNode, saved: string[], submittedAt?: number, jobId?: string, pendingTake?: string) {
  const { takeHistory: history = [], lastJobId } = node.data;
  const outputs = new Set<string>();
  let anchor = -1;
  for (const id of saved) {
    const index = history.findIndex(take => take.id === id);
    const assets = history[index]?.outputAssets;
    if (index <= anchor || !assets?.length) return 'uncertain';
    anchor = index;
    for (const asset of assets) outputs.add(asset.id);
  }
  const latest = history.findLastIndex(take => take.outputAssets?.length &&
    take.id !== pendingTake && !saved.includes(take.id));
  if (latest < 0) return 'current';
  const take = history[latest];
  // Slot zero can have no take, or its receipt may have been recovered after the replacement.
  if (latest < anchor || anchor < 0) {
    const time = Date.parse(take.createdAt);
    if (jobId && lastJobId === jobId) return 'current';
    if (submittedAt && time < submittedAt) return 'current';
    if (!jobId || !lastJobId || !submittedAt || !(time > submittedAt)) return anchor < 0 ? 'uncertain' : 'current';
  }
  if (take.outputAssets!.some(asset => outputs.has(asset.id))) return 'uncertain';
  return take.durationMs === undefined ? 'interrupted' : 'replaced';
}
