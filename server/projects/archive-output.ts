import type JSZip from 'jszip';
import { stat } from 'node:fs/promises';
import { isSafeRelativeAssetPath } from '../../shared/asset-urls.ts';
import type { ProjectStore } from './store.ts';

export async function archivedEntityPath(store: ProjectStore, projectId: string, value: unknown) {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (value !== trimmed && value.startsWith('assets/') && isSafeRelativeAssetPath(value)) {
    const exact = await store.resolveAssetAbsolutePath(projectId, value);
    try {
      if ((await stat(exact)).isFile()) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return isSafeRelativeAssetPath(trimmed) ? trimmed : undefined;
}

export const compression = { compression: 'DEFLATE', compressionOptions: { level: 6 } } as const;

export function compressedStream(zip: JSZip, progress: (percent: number) => void) {
  let last = 0;
  return zip.generateNodeStream({ ...compression, streamFiles: true }, ({ percent }) => {
    const step = Math.min(95, Math.floor(percent / 5) * 5);
    if (step > last) {
      last = step;
      progress(step);
    }
  });
}
