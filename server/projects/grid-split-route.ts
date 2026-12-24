import type { Context, Hono } from 'hono';
import * as z from 'zod';
import { assetResponse } from '../asset-response.ts';
import { emitEvent } from '../events.ts';
import { GridSplitValidationError, MAX_GRID_DIM, MAX_GRID_PADDING_PX, MIN_GRID_DIM } from '../media/grid-split.ts';
import { splitCanvasImageNodeGrid } from './grid-split.ts';
import { CanvasRevisionConflictError, type ProjectStore } from './store.ts';

const splitGridBodySchema = z.object({
  rows: z.number().int().min(MIN_GRID_DIM).max(MAX_GRID_DIM),
  cols: z.number().int().min(MIN_GRID_DIM).max(MAX_GRID_DIM),
  marginPx: z.number().int().min(0).max(MAX_GRID_PADDING_PX).optional(),
  gutterPx: z.number().int().min(0).max(MAX_GRID_PADDING_PX).optional(),
  createNodes: z.boolean().optional(),
  expectedRevision: z.string().min(1).optional(),
}).refine((data) => data.rows * data.cols >= 2, {
  message: 'Grid must contain at least 2 cells (rows * cols >= 2).',
});

export function registerGridSplitRoutes(
  api: Hono,
  deps: { projectStore: ProjectStore; canReadProject?: (c: Context, id: string) => boolean },
): void {
  api.post('/projects/:id/canvases/:cid/nodes/:nid/split-grid', async (c) => {
    const projectId = c.req.param('id');
    const canvasId = c.req.param('cid');
    const nodeId = c.req.param('nid');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body.' }, 400);
    }

    const parsed = splitGridBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid grid split parameters.' }, 400);
    }

    try {
      const result = await splitCanvasImageNodeGrid({
        projectStore: deps.projectStore,
        projectId,
        canvasId,
        nodeId,
        rows: parsed.data.rows,
        cols: parsed.data.cols,
        marginPx: parsed.data.marginPx,
        gutterPx: parsed.data.gutterPx,
        createNodes: parsed.data.createNodes,
        expectedRevision: parsed.data.expectedRevision,
        canAccessProject: deps.canReadProject ? (id) => deps.canReadProject!(c, id) : undefined,
        signal: c.req.raw.signal,
      });

      emitEvent({
        type: 'assets:updated',
        projectId,
        canvasId: result.canvas.id,
        payload: { assetCount: result.assets.length },
      });
      if (result.createdNodes.length > 0) {
        emitEvent({
          type: 'canvas:updated',
          projectId,
          canvasId: result.canvas.id,
          payload: { canvas: result.canvas },
        });
      }

      return assetResponse(c, { ok: true, ...result });
    } catch (error) {
      if (error instanceof CanvasRevisionConflictError) {
        return c.json(
          { error: error.message, expectedRevision: error.expectedRevision, currentRevision: error.currentRevision },
          409,
        );
      }
      if (error instanceof GridSplitValidationError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });
}
