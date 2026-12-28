import { lockedReferenceImages } from '../../shared/canvas-inputs.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_frame_reference_conflict']);

/** Errors that no retry or upstream result can clear, because the model never accepts this many images. */
export const isImageLimit = (error: unknown): error is Error => error instanceof ImageLimitError ||
  (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''));

/**
 * Before dispatch, only reject a video that exceeds its limit even if every optional
 * sheet fails. Explicit wires still contribute their full planned batch size.
 */
export function imageLimitCanvas(levels: CanvasNode[][], canvas: CanvasDocument, entities?: readonly StoryEntity[]) {
  const images = new Set(levels.flat().filter(node => node.type === 'image').map(node => node.id));
  if (!images.size) return;
  if (!lockedReferenceImages(canvas, entities).some(sheet => images.has(sheet.id))) return canvas;
  return { ...canvas, consistencyLock: undefined };
}

/** Drops blocked videos and the work that only they would use. */
export function withoutBlockedBranches(levels: CanvasNode[][], { edges }: Pick<CanvasDocument, 'edges'>,
  blocked: ReadonlyMap<string, Error>, recovering: (node: CanvasNode) => unknown) {
  const nodes = levels.flat();
  const scheduled = new Set(nodes.map(node => node.id));
  const consumed = new Set(edges.filter(edge => scheduled.has(edge.target)).map(edge => edge.source));
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  const pending = nodes.filter(node => !consumed.has(node.id)).map(node => node.id);
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !scheduled.has(id)) continue;
    kept.add(id);
    for (const edge of edges) if (edge.target === id) pending.push(edge.source);
  }
  return {
    levels: levels.map(level => level.filter(node => kept.has(node.id))).filter(level => level.length),
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}
