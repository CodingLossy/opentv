import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../child-processes.ts';
import { probeMedia, resolveMediaBinaries } from './ffmpeg.ts';
import { probeChunkImageOrientation, probeImageBufferDimensions, probeImageFileDimensions } from './image-dimensions.ts';

export const MIN_GRID_DIM = 1;
export const MAX_GRID_DIM = 6;
export const MAX_GRID_PADDING_PX = 512;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 100_000_000;
const ALLOWED_IMAGE_FORMATS = 'png_pipe,jpeg_pipe,bmp_pipe,gif,webp_pipe,image2,mov,mp4,m4a,3gp,3g2,mj2';

/** FFmpeg filters that turn stored pixels into the displayed ones, by EXIF orientation. */
const ORIENTATION_FILTERS: Record<number, string> = {
  2: 'hflip',
  3: 'hflip,vflip',
  4: 'vflip',
  5: 'transpose=cclock_flip',
  6: 'transpose=clock',
  7: 'transpose=clock_flip',
  8: 'transpose=cclock',
};

export interface GridSplitOptions {
  inputPath: string;
  rows: number;
  cols: number;
  marginPx?: number;
  gutterPx?: number;
  signal?: AbortSignal;
}

export interface GridSplitTile {
  index: number;
  row: number;
  col: number;
  width: number;
  height: number;
  buffer: Buffer;
}

export interface GridSplitResult {
  sourceWidth: number;
  sourceHeight: number;
  rows: number;
  cols: number;
  tileWidth: number;
  tileHeight: number;
  tiles: GridSplitTile[];
}

export class GridSplitValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'GridSplitValidationError';
  }
}

function assertIntegerInRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GridSplitValidationError(`${name} must be an integer between ${min} and ${max}.`);
  }
}

async function resolveOrientedDimensions(
  inputPath: string,
  signal?: AbortSignal,
): Promise<{ width: number; height: number }> {
  const headerDims = await probeImageFileDimensions(inputPath);
  if (headerDims) return headerDims;

  let probe;
  try {
    probe = await probeMedia(inputPath, signal, ALLOWED_IMAGE_FORMATS);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new GridSplitValidationError('Unable to determine source image dimensions.');
  }
  const rawW = probe.width;
  const rawH = probe.height;
  if (!rawW || !rawH) {
    throw new GridSplitValidationError('Unable to determine source image dimensions.');
  }
  const normalizedRot = ((Math.round(probe.rotation ?? 0) % 360) + 360) % 360;
  return normalizedRot === 90 || normalizedRot === 270
    ? { width: rawH, height: rawW }
    : { width: rawW, height: rawH };
}

export async function splitGridImage(options: GridSplitOptions): Promise<GridSplitResult> {
  const { inputPath, rows, cols, signal } = options;
  const marginPx = options.marginPx ?? 0;
  const gutterPx = options.gutterPx ?? 0;

  assertIntegerInRange('rows', rows, MIN_GRID_DIM, MAX_GRID_DIM);
  assertIntegerInRange('cols', cols, MIN_GRID_DIM, MAX_GRID_DIM);
  if (rows * cols < 2) {
    throw new GridSplitValidationError('Grid must contain at least 2 cells (rows * cols >= 2).');
  }
  assertIntegerInRange('marginPx', marginPx, 0, MAX_GRID_PADDING_PX);
  assertIntegerInRange('gutterPx', gutterPx, 0, MAX_GRID_PADDING_PX);

  if (path.extname(inputPath).toLowerCase() === '.svg') {
    throw new GridSplitValidationError('SVG images are not supported for grid splitting.');
  }

  signal?.throwIfAborted();
  const fileStat = await stat(inputPath);
  if (fileStat.size === 0) {
    throw new GridSplitValidationError('Source image file is empty.');
  }
  if (fileStat.size > MAX_SOURCE_BYTES) {
    throw new GridSplitValidationError('Source image exceeds the 64 MiB limit for grid splitting.');
  }

  const binaries = await resolveMediaBinaries();
  if (!binaries.ffmpeg) {
    throw new Error('FFmpeg is required to split grid images.');
  }

  // The orientation chunk can follow the image data, so the header alone is not enough.
  const source = await readFile(inputPath, { signal });
  const chunkImage = probeChunkImageOrientation(source);
  const orientFilter = chunkImage && ORIENTATION_FILTERS[chunkImage.orientation];
  const { width: sourceWidth, height: sourceHeight } =
    (chunkImage && probeImageBufferDimensions(source)) ?? await resolveOrientedDimensions(inputPath, signal);
  if (sourceWidth * sourceHeight > MAX_SOURCE_PIXELS) {
    throw new GridSplitValidationError('Source image exceeds the maximum supported pixel count.');
  }

  const usableWidth = sourceWidth - marginPx * 2 - gutterPx * (cols - 1);
  const usableHeight = sourceHeight - marginPx * 2 - gutterPx * (rows - 1);
  const tileWidth = Math.floor(usableWidth / cols);
  const tileHeight = Math.floor(usableHeight / rows);
  if (tileWidth < 1 || tileHeight < 1) {
    throw new GridSplitValidationError(
      `Source image (${sourceWidth}x${sourceHeight}) is too small for a ${rows}x${cols} grid with margin=${marginPx}px and gutter=${gutterPx}px.`,
    );
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-grid-split-'));
  try {
    const total = rows * cols;
    const splitLabels = Array.from({ length: total }, (_, idx) => `[s${idx}]`).join('');
    const filterParts: string[] = [`[0:v]${orientFilter ? `${orientFilter},` : ''}format=rgba,split=${total}${splitLabels}`];
    const outputArgs: string[] = [];
    const outputMeta: Array<{ index: number; row: number; col: number; filePath: string }> = [];

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const idx = row * cols + col;
        const x = marginPx + col * (tileWidth + gutterPx);
        const y = marginPx + row * (tileHeight + gutterPx);
        const outLabel = `[t${idx}]`;
        filterParts.push(`[s${idx}]crop=${tileWidth}:${tileHeight}:${x}:${y}${outLabel}`);
        const filePath = path.join(tempDir, `tile-${String(idx + 1).padStart(2, '0')}.png`);
        outputArgs.push('-map', outLabel, '-frames:v', '1', filePath);
        outputMeta.push({ index: idx, row, col, filePath });
      }
    }

    const args = [
      '-y',
      '-nostdin',
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      // Oriented by the filter above. FFmpeg still rotates JPEG and other formats itself.
      ...(chunkImage ? ['-noautorotate'] : []),
      '-i',
      inputPath,
      '-filter_complex',
      filterParts.join(';'),
      ...outputArgs,
    ];
    try {
      await runCommand(binaries.ffmpeg, args, { signal, timeout: 60_000 });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new GridSplitValidationError('Failed to decode or split source image.');
    }

    const tiles: GridSplitTile[] = [];
    for (const meta of outputMeta) {
      signal?.throwIfAborted();
      let buffer: Buffer;
      try {
        buffer = await readFile(meta.filePath);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new GridSplitValidationError('Failed to decode or split source image.');
      }
      tiles.push({
        index: meta.index,
        row: meta.row,
        col: meta.col,
        width: tileWidth,
        height: tileHeight,
        buffer,
      });
    }

    return {
      sourceWidth,
      sourceHeight,
      rows,
      cols,
      tileWidth,
      tileHeight,
      tiles,
    };
  } finally {
    // OS scratch files must be removable even after the active project library is replaced.
    await rm(tempDir, { recursive: true, force: true }).catch(() => {
      console.warn('Could not remove a temporary grid split directory.');
    });
  }
}
