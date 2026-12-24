import type { AssetCategory, AssetItem, AssetKind, AssetRole } from '../../shared/types.ts';

export interface SaveAssetBufferOptions {
  deferCover?: (publish: () => Promise<void>) => void;
  imageOrigin?: AssetItem['imageOrigin'];
  signal?: AbortSignal;
  buffer: Buffer;
  filename: string;
  kind?: AssetKind;
  category?: AssetCategory;
  role?: AssetRole;
  mimeType?: string;
  canvasId?: string;
  nodeId?: string;
  model?: string;
  prompt?: string;
  source?: 'generated' | 'uploaded' | 'local';
  width?: number;
  height?: number;
  durationSec?: number;
}

export async function publishOrDeferCover(
  defer: SaveAssetBufferOptions['deferCover'],
  publish: () => Promise<void>,
): Promise<void> {
  if (defer) defer(publish);
  else await publish();
}
