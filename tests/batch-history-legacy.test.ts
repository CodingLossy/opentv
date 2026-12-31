import assert from 'node:assert/strict';
import test from 'node:test';
import { batchHistory } from '../server/workflows/batch-history.ts';
import type { CanvasNode } from '../shared/types.ts';

function take(id: string, createdAt: string, assetId: string, durationMs?: number) {
  return {
    id,
    createdAt,
    prompt: id,
    ...(durationMs !== undefined ? { durationMs } : {}),
    outputAssets: [{ id: assetId, kind: 'image' as const, name: `${assetId}.png`, relativePath: `${assetId}.png`, mimeType: 'image/png', createdAt }],
  };
}

function imageNode(takes: ReturnType<typeof take>[], lastJobId?: string): CanvasNode {
  return {
    id: 'n1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: 'Image',
      nodeType: 'image',
      status: 'completed',
      ...(lastJobId ? { lastJobId } : {}),
      takeHistory: takes,
    },
  };
}

test('batchHistory returns uncertain when metadata is missing on a legacy canvas', () => {
  const older = take('t-old', '2026-12-01T00:00:00.000Z', 'a-old', 1000);
  const newer = take('t-new', '2026-12-02T00:00:00.000Z', 'a-new', 1000);
  const submittedAt = Date.parse('2026-12-01T00:00:00.000Z');
  // Missing lastJobId on node with anchor >= 0 must not assume 'current'.
  assert.equal(batchHistory(imageNode([newer, older]), ['t-old'], submittedAt, 'job-old'), 'uncertain');
  // Missing submittedAt must also return 'uncertain'.
  assert.equal(batchHistory(imageNode([newer, older], 'job-new'), ['t-old'], undefined, 'job-old'), 'uncertain');
  // Intact metadata showing the newer run followed the older batch still returns 'replaced'.
  assert.equal(batchHistory(imageNode([newer, older], 'job-new'), ['t-old'], submittedAt, 'job-old'), 'replaced');
  // Intact matching jobId still returns 'current'.
  assert.equal(batchHistory(imageNode([newer, older], 'job-old'), ['t-old'], submittedAt, 'job-old'), 'current');
});
