import path from 'node:path';
import errors from '../../shared/local-image-errors.json' with { type: 'json' };
import { localFailure, localResponseError } from './local-diagnostics.ts';
import { isVideoErrorDocument } from './local-video-output.ts';

// Both validation details and execution tracebacks can contain inputs. The canvas saves this message.
function numericNodeId(id: unknown): id is string | number {
  return (typeof id === 'string' || typeof id === 'number') && /^\d{1,9}$/.test(String(id));
}

export interface ComfyPromptResponse {
  prompt_id?: string;
  error?: { extra_info?: { node_id?: unknown } };
  node_errors?: Record<string, unknown>;
}

export function comfyPromptNodeLabel(result: ComfyPromptResponse | null) {
  const id = result?.error?.extra_info?.node_id;
  if (numericNodeId(id)) return '#' + id;
  const nodes = result?.node_errors;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return;
  const fallback = Object.keys(nodes).find(numericNodeId);
  if (fallback) return '#' + fallback;
}

export async function readComfyHistoryEntry(response: Response, promptId: string) {
  if (!response.ok) {
    await response.body?.cancel();
    // The polling loop reuses the same credentials for the life of the job.
    if (response.status === 401 || response.status === 403) {
      throw localResponseError(response.status, `Local ComfyUI/FreeVideo /history failed (HTTP ${response.status})`);
    }
    return null;
  }

  // fail-open: retry an incomplete history response on the next poll of the same job.
  const history = (await response.json().catch(() => null)) as Record<string, Record<string, unknown>> | null;
  const entry = history?.[promptId];
  if (!entry || typeof entry !== 'object') return null;

  const status = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
  const state = status?.status_str?.toLowerCase();
  if (state === 'error' || state === 'failed') {
    const messages = Array.isArray(status?.messages) ? status.messages : [];
    const event = messages.find(item => Array.isArray(item) && item[0] === 'execution_error');
    const id = Array.isArray(event) ? event[1]?.node_id : undefined;
    const hint = errors.backend_response['en-US'];
    const error = new Error(numericNodeId(id) ? '#' + id + ' · ' + hint : hint);
    throw localFailure(Object.assign(error, { code: 'comfy_execution_failed' }), 'backend_response');
  }
  return { entry, completed: status?.completed === true || state === 'success' };
}

export interface ComfyHistoryOutputItem {
  filename: string;
  subfolder?: string;
  type?: string;
  format?: string;
}

export function extractComfyOutputs(
  historyEntry: Record<string, unknown>,
  preferImages = false,
): ComfyHistoryOutputItem[] {
  const outputsObj = historyEntry.outputs as Record<string, Record<string, unknown>> | undefined;
  if (!outputsObj || typeof outputsObj !== 'object') return [];

  const keys = preferImages
    ? ['images', 'files', 'gifs', 'videos', 'video']
    : ['videos', 'video', 'gifs', 'files', 'images'];

  const found: ComfyHistoryOutputItem[] = [];
  const seen = new Set<string>();
  for (const nodeOut of Object.values(outputsObj)) {
    if (!nodeOut || typeof nodeOut !== 'object') continue;
    for (const k of keys) {
      const list = nodeOut[k];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item.filename !== 'string') continue;
        const key = `${item.type || 'output'}\0${item.subfolder || ''}\0${item.filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(item);
      }
    }
  }
  return found;
}

function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return '';
}

// Custom nodes can return previews under video keys and MP4 files under gifs.
// Prefer recognizable signatures over labels, without requiring a particular codec.
function comfyOutputMime(buffer: Buffer, header: string | null, filename: string): string {
  if (!buffer.length) return '';
  if (buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png';
  if (buffer.toString('hex', 0, 3) === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(buffer.toString('latin1', 0, 6))) return 'image/gif';
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  const mime = header?.split(';')[0].trim().toLowerCase();
  const label = mime && mime !== 'application/octet-stream' ? mime : inferMimeTypeFromFilename(filename);
  // ISO BMFF also carries AVIF and HEIF. Only treat known movie brands as video.
  if (buffer.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buffer.toString('latin1', 8, 12);
    if (brand === 'qt  ') return 'video/quicktime';
    if (/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(brand)) return label === 'video/quicktime' ? label : 'video/mp4';
  }
  if (buffer.toString('hex', 0, 4) === '1a45dfa3' && buffer.subarray(0, 128).includes('webm')) return 'video/webm';
  return label;
}

export function matchingComfyMime(buffer: Buffer, header: string | null, filename: string, image = false) {
  if (!image && isVideoErrorDocument(buffer)) return;
  const mime = comfyOutputMime(buffer, header, filename);
  // Animated GIF is also a video output format in ComfyUI.
  if (mime === 'image/gif') return mime;
  return mime.startsWith(image ? 'image/' : 'video/') ? mime : undefined;
}
