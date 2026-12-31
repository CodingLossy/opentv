import { NodeValidationError } from '../../shared/node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode } from '../../shared/types.ts';
import { ImageLimitError } from '../providers/errors.ts';

const limitCodes = new Set(['video_ref_unsupported', 'video_ref_single_image', 'video_ref_slot_limit', 'video_frame_reference_conflict']);
const compatibleFrameError = 'Check video inputs. Supply one first frame or a separate set of reference images.';

function isImageLimit(error: unknown): error is Error {
  return error instanceof ImageLimitError || (error instanceof NodeValidationError && limitCodes.has(error.code ?? ''));
}

/**
 * Preflights a video node under continue-on-error so a missing, corrupt, or
 * rejected input cannot mask a permanent image limit while retaining the
 * specific media error for OpenDesign frame-limit conflicts.
 */
export class BranchPreflight {
  private mediaError?: NodeValidationError;

  /**
   * Reserves a synthetic slot for any unavailable direct image (explicit frame
   * ports, local `inputAssets`, legacy `in` edges, or `ref_image`) so frame
   * resolution and catalog limit checks still see every intended input slot.
   */
  reserveMissingImage<T extends { ref: AssetRef; targetHandle?: string; orderIdx: number }>(
    entry: T,
    planned: Array<T & { path: string }>,
  ) {
    planned.push({ ...entry, path: `__planned_missing_image__:${planned.length}` });
  }

  /**
   * Captures a `media_input_*` validation error so downstream model and catalog
   * limit checks can still determine whether the planned batch is unusable.
   */
  deferMediaError(error: unknown) {
    if (!(error instanceof NodeValidationError) || !error.code?.startsWith('media_input_')) throw error;
    this.mediaError = error;
  }

  async check(checkInputs: () => Promise<void>): Promise<Error | undefined> {
    try {
      await checkInputs();
    } catch (error) {
      if (!isImageLimit(error)) return undefined;
      // Preserve the specific media diagnostic when an OpenDesign / HappyWan
      // frame-limit conflict fires after a missing, corrupt, or rejected input.
      // Keep compatible-provider and reference-to-video limit errors intact (#1068).
      if (this.mediaError && error instanceof NodeValidationError &&
          error.code === 'video_frame_reference_conflict' && error.message !== compatibleFrameError) {
        return this.mediaError;
      }
      return error;
    }
    return undefined;
  }
}

// Prior takes stay on disk. Hide failed outputs from input validation,
// provider requests and fingerprints for the duration of this read.
export function withoutFailedSheets(canvas: CanvasDocument, unavailable?: ReadonlySet<string>) {
  if (!unavailable?.size) return canvas;
  return { ...canvas, nodes: canvas.nodes.map(n => unavailable.has(n.id)
    ? { ...n, data: { ...n.data, outputAssets: undefined, inputAssets: undefined } } : n) };
}

/** Drops blocked videos and the work that only they would use. */
export function withoutBlockedBranches(levels: CanvasNode[][], { edges }: Pick<CanvasDocument, 'edges'>,
  blocked: ReadonlyMap<string, Error>, recovering: (node: CanvasNode) => unknown, references?: ReadonlyMap<string, string[]>) {
  const nodes = levels.flat();
  const scheduled = new Set(nodes.map(node => node.id));
  const incoming = new Map<string, string[]>();
  const consumed = new Set<string>();
  for (const { source, target } of edges) {
    if (!scheduled.has(target)) continue;
    consumed.add(source);
    const sources = incoming.get(target) ?? [];
    sources.push(source);
    incoming.set(target, sources);
  }
  for (const sources of references?.values() ?? []) for (const source of sources) consumed.add(source);
  // An order that is already paid for only needs collecting, not its inputs.
  const kept = new Set(nodes.filter(recovering).map(node => node.id));
  // A failed wire prevents dispatch. Optional sheets do not propagate failure.
  const unavailable = new Set(blocked.keys());
  for (const node of nodes) {
    if (!kept.has(node.id) && incoming.get(node.id)?.some(source => unavailable.has(source))) {
      unavailable.add(node.id);
    }
  }
  const images = new Set(nodes.filter(n => n.type === 'image').map(n => n.id));
  const pending = nodes.filter(node => !consumed.has(node.id)).map(node => node.id);
  while (pending.length) {
    const id = pending.pop()!;
    if (kept.has(id) || blocked.has(id) || !scheduled.has(id)) continue;
    kept.add(id);
    if (!unavailable.has(id)) {
      for (const source of references?.get(id) ?? []) pending.push(source);
    }
    // Keep sibling shots even when their common editor cannot finish.
    for (const source of incoming.get(id) ?? []) {
      if (!unavailable.has(id) || !images.has(source)) pending.push(source);
    }
  }
  return {
    levels: levels.map(level => level.filter(node => kept.has(node.id))).filter(level => level.length),
    unused: nodes.filter(node => !kept.has(node.id) && !blocked.has(node.id)),
  };
}
