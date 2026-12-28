import { lockedReferenceImages, plannedImagePaths } from '../../shared/canvas-inputs.ts';
import { getOrderedIncomingEntries } from '../../shared/media-refs.ts';
import { NodeValidationError, validateCanvasNodeInputs } from '../../shared/node-validation.ts';
import type { CanvasDocument, CanvasNode, StoryEntity } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_ref_slot_limit', 'video_frame_reference_conflict']);

/** Only block work when no retry or upstream result can clear the image limit. */
export function isImageLimit(error: unknown, canvas: CanvasDocument, node: CanvasNode, planned: ReadonlySet<string>): error is Error {
  if (error instanceof ImageLimitError) return true;
  if (!(error instanceof NodeValidationError)) return false;
  if (limitCodes.has(error.code ?? '')) return true;
  // Media validation runs first. A missing file can hide a frame conflict even between single-image generators.
  if (!error.code?.startsWith('media_input_')) return false;
  if (error.code !== 'media_input_missing' && !getOrderedIncomingEntries(canvas, node.id).some(({ source }) =>
    planned.has(source.id) && plannedImagePaths(source).length > 1)) return false;
  return validateCanvasNodeInputs(canvas, node, { plannedUpstreamNodeIds: planned })?.code === 'video_frame_reference_conflict';
}

/**
 * Work can be skipped only when wires are the only dependencies. Locked character images reach other nodes
 * without a wire, so what those nodes receive depends on timing, which skipping work would change.
 */
export function canSkipWork(levels: CanvasNode[][], canvas: CanvasDocument, entities: readonly StoryEntity[] | undefined) {
  const scheduled = new Set(levels.flat().map(node => node.id));
  return levels.some(level => level.some(node => node.type === 'image')) &&
    !lockedReferenceImages(canvas, entities).some(sheet => scheduled.has(sheet.id));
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
