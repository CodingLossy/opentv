import type JSZip from 'jszip';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isSafeRelativeAssetPath } from '../../shared/asset-urls.ts';
import { connectedImageAssets } from '../../shared/canvas-inputs.ts';
import type { AgentSession, AssetItem, AssetRef, CanvasDocument, CanvasEdge, CanvasNode, MissingArchiveAsset } from '../../shared/types.ts';
import { archiveFileTarget, isArchiveMetadata } from './archive-reader.ts';
import { storedAsset } from './asset-paths.ts';
import { readdir, readFile, stat } from './project-files.ts';
import { PORTABLE_SESSIONS, RUNTIME_SESSIONS } from './session-files.ts';
import type { ProjectStore } from './store.ts';

function safeAssetPath(value: string) {
  return value.startsWith('assets/') && isSafeRelativeAssetPath(value);
}

async function hasLiteralFile(store: ProjectStore, projectId: string, value: string) {
  try {
    const exact = await store.resolveAssetAbsolutePath(projectId, value);
    if (!(await stat(exact)).isFile()) return false;
    // Windows may stat the shorter sibling even though the ZIP walk never sees this spelling.
    return !value.endsWith(' ') || (await readdir(path.dirname(exact))).includes(path.basename(value));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function resolvePaddedAsset(store: ProjectStore, projectId: string, value: string) {
  if (safeAssetPath(value) && await hasLiteralFile(store, projectId, value)) return value;
  const trimmed = value.trim();
  if (safeAssetPath(trimmed) && archiveFileTarget(trimmed)) return trimmed;
}

export type ArchiveAssetVisitor = <K extends string>(record: Partial<Record<K, unknown>>, key: K) => void;

export function collectSafePaths(paths: Set<string>): ArchiveAssetVisitor {
  return (record, key) => {
    const value = record[key];
    if (typeof value === 'string' && isSafeRelativeAssetPath(value)) paths.add(value);
  };
}

export function collectCanvasReferencedPaths(canvas: CanvasDocument, add: ArchiveAssetVisitor): void {
  for (const node of canvas.nodes) {
    const data = node.data;
    if (data.imageMask) add(data.imageMask, 'relativePath');
    for (const ref of [...(data.inputAssets ?? []), ...(data.outputAssets ?? [])]) {
      if (!ref.sourceProjectId) add(ref, 'relativePath');
    }
    for (const take of data.takeHistory ?? []) {
      for (const ref of take.outputAssets ?? []) {
        if (!ref.sourceProjectId) add(ref, 'relativePath');
      }
    }
    if (data.stage3d) {
      add(data.stage3d, 'glbRelativePath');
      add(data.stage3d, 'backdropImagePath');
      for (const prop of data.stage3d.props ?? []) add(prop, 'glbRelativePath');
      for (const cam of data.stage3d.cameras ?? []) add(cam, 'lastCapturePath');
      for (const snap of data.stage3d.snapshots ?? []) add(snap, 'assetPath');
    }
    if (data.editorTimeline) {
      add(data.editorTimeline, 'lastRenderedAssetPath');
      for (const clip of data.editorTimeline.clips ?? []) {
        if (!clip.sourceProjectId) add(clip, 'assetPath');
      }
    }
  }
}

export interface EditSourceRef {
  relativePath: string;
  sourceProjectId?: string;
}

type IncomingImageEdge = { edge: CanvasEdge; entry: { node: CanvasNode; index: number } };

// Incoming edges per target, in the node order of their sources.
function incomingEdges(canvas: CanvasDocument) {
  const byId = new Map(canvas.nodes.map((item, index) => [item.id, { node: item, index }]));
  const incoming = new Map<string, IncomingImageEdge[]>();
  for (const edge of canvas.edges) {
    const entry = byId.get(edge.source);
    if (!entry) continue;
    const list = incoming.get(edge.target);
    if (list) list.push({ edge, entry });
    else incoming.set(edge.target, [{ edge, entry }]);
  }
  for (const list of incoming.values()) list.sort((a, b) => a.entry.index - b.entry.index);
  return incoming;
}

// Create one per canvas pass. The edges are indexed on the first edited node and reused for the rest.
function firstImageInputs(canvas: CanvasDocument) {
  let incoming: ReturnType<typeof incomingEdges> | undefined;
  return (node: CanvasNode): AssetRef | undefined => {
    if (node.type !== 'image') return undefined;
    incoming ??= incomingEdges(canvas);
    for (const { edge, entry } of incoming.get(node.id) ?? []) {
      const assets = connectedImageAssets(entry.node, node.type, edge.targetHandle?.trim() || undefined);
      const first = assets?.find((ref) => ref.kind === 'image' && Boolean(ref.relativePath));
      if (first) return first;
    }
    return node.data.inputAssets?.find((ref) => ref.kind === 'image' && Boolean(ref.relativePath));
  };
}

export function captureFirstEditImages(canvas: CanvasDocument): Array<EditSourceRef | undefined> {
  const firstImageInput = firstImageInputs(canvas);
  return canvas.nodes.map((node) => {
    if (!node.data.imageMask && !node.data.imageExpand) return undefined;
    const first = firstImageInput(node);
    return first ? { relativePath: first.relativePath, sourceProjectId: first.sourceProjectId } : undefined;
  });
}

export function rewriteCanvasEditSources(
  canvas: CanvasDocument,
  originalFirstImages: readonly (EditSourceRef | undefined)[],
): void {
  const firstImageInput = firstImageInputs(canvas);
  for (let index = 0; index < canvas.nodes.length; index++) {
    const node = canvas.nodes[index];
    const { data } = node;
    const rawFirst = originalFirstImages[index];
    const packagedFirst = data.imageMask || data.imageExpand ? firstImageInput(node) : undefined;

    const mask = data.imageMask;
    if (mask) {
      const matched = Boolean(
        rawFirst &&
        packagedFirst &&
        !packagedFirst.sourceProjectId &&
        mask.source === rawFirst.relativePath &&
        mask.sourceProjectId === rawFirst.sourceProjectId,
      );
      let source = matched ? packagedFirst!.relativePath : mask.source;
      // Clearing sourceProjectId or rewriting a padded input must never bind an obsolete mask.
      if (!matched && packagedFirst && !packagedFirst.sourceProjectId && source === packagedFirst.relativePath) {
        source = '';
      }
      data.imageMask = { ...mask, source, sourceProjectId: undefined, route: '' };
    }

    const expand = data.imageExpand;
    if (expand) {
      const matched = Boolean(
        rawFirst &&
        packagedFirst &&
        !rawFirst.sourceProjectId &&
        !packagedFirst.sourceProjectId &&
        expand.source === rawFirst.relativePath,
      );
      let source = matched ? packagedFirst!.relativePath : expand.source;
      if (!matched && packagedFirst && !packagedFirst.sourceProjectId && source === packagedFirst.relativePath) {
        source = '';
      }
      if (source !== expand.source) {
        data.imageExpand = { ...expand, source };
      }
    }
  }
}

export async function listArchiveAssetFiles(projectRoot: string, signal?: AbortSignal): Promise<Set<string>> {
  const files = new Set<string>();
  const walk = async (relPrefix: string) => {
    const absDir = path.join(projectRoot, relPrefix);
    if (!existsSync(absDir)) return;
    for (const entry of await readdir(absDir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(rel);
      else if (entry.isFile()) files.add(rel);
    }
  };
  await walk('assets');
  return files;
}

export function mapAssetIndex(
  index: Record<string, AssetItem>,
  targets: ReadonlyMap<string, string>,
  lightweight: boolean,
): Record<string, AssetItem> {
  const entries = lightweight
    ? Object.entries(index).filter(([key, item]) => targets.has(key) || targets.has(item.relativePath))
    : Object.entries(index);
  return Object.fromEntries(
    entries.map(([key, item]) => [
      targets.get(key) ?? key,
      { ...item, relativePath: targets.get(item.relativePath) ?? item.relativePath },
    ]),
  );
}

export function lightweightAssets(store: ProjectStore, projectId: string) {
  const targets = new Map<string, string>();
  const originals = new Map<string, string>();
  const deferred = new Map<string, Array<(path: string) => void>>();
  const add: ArchiveAssetVisitor = (record, key) => {
    const value = record[key];
    if (typeof value !== 'string') return;
    if (value === value.trim()) {
      if (!safeAssetPath(value)) return;
      targets.set(value, value);
      if (!value.endsWith('.') && !isArchiveMetadata(value)) return;
    }
    const fields = deferred.get(value) ?? [];
    fields.push(path => { record[key] = path; });
    deferred.set(value, fields);
  };

  async function resolve(
    inlined: Iterable<{ targetRelPath: string; targetRoot: string }>,
    opts?: { full?: boolean; existing?: ReadonlySet<string>; index?: Record<string, AssetItem> },
  ) {
    // Shared paths are already ZIP destinations, never local files to look up.
    const shared = new Map(Array.from(inlined, file => [file.targetRelPath, file]));
    const sources = new Map<string, string>();
    for (const value of deferred.keys()) {
      const source = shared.has(value) || targets.has(value)
        ? value
        : opts?.full
          ? (safeAssetPath(value) ? value : undefined)
          : await resolvePaddedAsset(store, projectId, value);
      if (!source) continue;
      targets.set(source, source);
      sources.set(value, source);
    }

    const candidates = new Set(sources.values());
    const occupied = new Set(targets.keys());
    if (opts?.full && opts.existing) {
      for (const rel of opts.existing) occupied.add(rel);
      if (opts.index) {
        for (const [key, item] of Object.entries(opts.index)) {
          for (const rel of [key, item.relativePath]) {
            if (opts.existing.has(rel) && (rel.endsWith('.') || isArchiveMetadata(rel))) {
              targets.set(rel, rel);
              candidates.add(rel);
            }
          }
        }
      }
      for (const rel of opts.existing) {
        if (rel.endsWith('.') && occupied.has(rel.slice(0, -1))) {
          targets.set(rel, rel);
          candidates.add(rel);
        }
      }
    }

    // Decide after resolving every spelling, so a lone legacy trailing dot survives.
    for (const source of candidates) {
      const file = shared.get(source);
      if (opts?.existing && !file && !opts.existing.has(source)) continue;
      const name = archiveFileTarget(source);
      if (!name) continue;
      const alias = name !== source && occupied.has(name);
      if (!alias && !isArchiveMetadata(source)) continue;
      // Write directly under the existing root so renames add no ZIP folders.
      const dir = file?.targetRoot ?? 'assets';
      const id = randomUUID();
      const leaf = id + path.posix.extname(name);
      const dest = dir + '/' + (Buffer.byteLength(leaf) <= 255 ? leaf : id);
      targets.set(source, dest);
      originals.set(dest, source);
      if (file) file.targetRelPath = dest;
    }
    for (const [value, source] of sources) {
      const dest = targets.get(source)!;
      if (dest !== value) for (const update of deferred.get(value)!) update(dest);
    }
    return targets;
  }

  // Recovery should point to the file the user can restore.
  function withSourcePath(item: MissingArchiveAsset) {
    const relativePath = originals.get(item.relativePath);
    return relativePath ? { ...item, relativePath } : item;
  }

  return { add, resolve, withSourcePath };
}

export function sessionDocument(
  data: Buffer,
  newProjectId?: string,
  assetTargets?: ReadonlyMap<string, string>,
  ownerProjectId?: string,
): AgentSession | undefined {
  let session: AgentSession;
  try {
    session = JSON.parse(data.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A corrupt session cannot be safely normalized or redacted.
    return undefined;
  }
  if (!session || typeof session !== 'object' || Array.isArray(session)) return undefined;
  delete session.billing;
  delete session.turnError;
  delete session.localDraft;
  delete session.textTarget;
  const projectId = session.projectId || ownerProjectId;
  const mapAttachments = (attachments: AssetRef[]) => attachments
    .filter((asset): asset is AssetRef => Boolean(asset && typeof asset === 'object' && !Array.isArray(asset)))
    .map((asset) => {
      const stored = storedAsset(asset, projectId);
      if (stored.sourceProjectId) return stored;
      const target = assetTargets?.get(stored.relativePath);
      return target ? { ...stored, relativePath: target } : stored;
    });
  for (const list of [session.messages, session.queuedMessages]) {
    for (const message of Array.isArray(list) ? list : []) {
      if (Array.isArray(message?.attachments)) {
        message.attachments = mapAttachments(message.attachments);
      }
    }
  }
  if (newProjectId) session.projectId = newProjectId;
  return session;
}

export async function collectSessionAssetPaths(
  projectRoot: string,
  projectId: string,
  add: ArchiveAssetVisitor,
  signal?: AbortSignal,
): Promise<void> {
  const collectFromSession = (session: AgentSession) => {
    for (const list of [session.messages, session.queuedMessages]) {
      for (const message of Array.isArray(list) ? list : []) {
        for (const asset of Array.isArray(message?.attachments) ? message.attachments : []) {
          if (asset && typeof asset === 'object' && !Array.isArray(asset) && !asset.sourceProjectId && asset.relativePath) {
            add({ relativePath: asset.relativePath }, 'relativePath');
          }
        }
      }
    }
  };
  const runtimeNames = new Set<string>();
  const runtimeDir = path.join(projectRoot, RUNTIME_SESSIONS);
  if (existsSync(runtimeDir)) {
    for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      const session = sessionDocument(await readFile(path.join(runtimeDir, entry.name), { signal }), undefined, undefined, projectId);
      if (session && `${session.id}.json` === entry.name && Array.isArray(session.messages)) {
        runtimeNames.add(entry.name);
        collectFromSession(session);
      }
    }
  }
  const walkPortable = async (relPrefix: string) => {
    const absDir = path.join(projectRoot, relPrefix);
    if (!existsSync(absDir)) return;
    for (const entry of await readdir(absDir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walkPortable(rel);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        if (relPrefix === PORTABLE_SESSIONS && runtimeNames.has(entry.name)) continue;
        const session = sessionDocument(await readFile(path.join(projectRoot, rel), { signal }), undefined, undefined, projectId);
        if (session) collectFromSession(session);
      }
    }
  };
  await walkPortable(PORTABLE_SESSIONS);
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
