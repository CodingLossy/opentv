import { isMap, isSeq, parseDocument } from 'yaml';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { hasMediaExtension, isMediaContent, isTensorSidecar } from './local-media-format.ts';
import { isJsonStreamNumber, isStreamCount, isStreamField, isStreamNumber } from './comfy-stream-fields.ts';
import { isHttpErrorDetail, isSerializedTransferFailure, isTransferCode, isTransferFailure } from './comfy-transfer-errors.ts';
import { classifyDroppedFile } from '../../shared/asset-drop.ts';
import { detectOggContainer, hasValidAiffHeader, runFfprobe } from '../media/validate-media.ts';
import { remakeFormats, resolveMediaBinaries } from '../media/ffmpeg.ts';
import { withMediaBuffer } from '../media/media-buffer.ts';
import errors from '../../shared/local-image-errors.json' with { type: 'json' };
import { localImageMime } from './local-image-format.ts';
import { localFailure, localResponseError } from './local-diagnostics.ts';
import { isGenericDownloadType, isVideoErrorDocument, readLocalOutputBytes } from './local-video-output.ts';
import { invalidLocalImage, localOutputImageMime } from './local-image-output.ts';

// Both validation details and execution tracebacks can contain inputs. The canvas saves this message.
function numericNodeId(id: unknown): id is string | number {
  return (typeof id === 'string' || typeof id === 'number') && /^\d{1,9}$/.test(String(id));
}

export interface ComfyPromptResponse {
  prompt_id?: string;
  error?: { extra_info?: { node_id?: unknown } };
  node_errors?: Record<string, unknown>;
}

async function readComfyJson(response: Response) {
  return response.json().catch(error => {
    // A gateway can return HTML with HTTP 200. Keep parser excerpts out of canvas errors.
    if (error instanceof SyntaxError) return null;
    throw error;
  });
}

function isRelativeUploadPath(value: unknown): value is string {
  // Check both absolute path styles on every host. A colon alone is valid in a POSIX filename.
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
    && !path.win32.isAbsolute(value) && !value.split(/[\\/]/).includes('..');
}

export async function readComfyUploadName(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw localResponseError(response.status, `ComfyUI /upload/image failed (HTTP ${response.status})`, 'input');
  }
  const upload = await readComfyJson(response);
  const name: unknown = upload?.name;
  const folder: unknown = upload?.subfolder;
  // Validate without trimming the server-assigned name. A queued graph must use it verbatim.
  if (!isRelativeUploadPath(name) || (folder != null && !isRelativeUploadPath(folder))) return;
  const leaf = name.split(/[\\/]/).at(-1);
  if (!leaf?.trim() || leaf === '.') return;
  return folder ? `${folder}/${name}` : name;
}

export async function readComfyPromptResponse(response: Response): Promise<ComfyPromptResponse> {
  const body = await readComfyJson(response);
  // Keep positive numeric IDs compatible. History needs an encodable, non-empty path segment.
  const id: unknown = body?.prompt_id;
  const value = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : id;
  const prompt_id = typeof value === 'string' && value.trim() && value !== '.' && value !== '..' && value.isWellFormed()
    ? value : undefined;
  return { prompt_id, error: body?.error, node_errors: body?.node_errors };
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
  const image = localImageMime(buffer);
  if (image) return image;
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

function outputLabel(mime: string | undefined, image: boolean) {
  // Animated GIF is also a video output format in ComfyUI.
  return mime === 'image/gif' || !!mime?.startsWith(image ? 'image/' : 'video/');
}

function matchingComfyMime(buffer: Buffer, header: string | null, filename: string, image = false) {
  if (image ? invalidLocalImage(buffer) : isVideoErrorDocument(buffer)) return;
  const mime = comfyOutputMime(buffer, header, filename);
  return outputLabel(mime, image) ? mime : undefined;
}

const extraSidecars = new Set(['.jsonl', '.xml', '.yaml', '.yml', '.log',
  '.latent', '.safetensors', '.npy', '.npz', '.pt', '.pth', '.ckpt', '.pkl', '.zip']);

// ComfyUI can list different media under the same key. Use the history metadata even when /view fails.
function mediaKind({ filename, format }: ComfyHistoryOutputItem) {
  return classifyDroppedFile(filename, typeof format === 'string' ? format : undefined)?.assetKind;
}

function couldBeImage(item: ComfyHistoryOutputItem) {
  const kind = mediaKind(item);
  if (kind) return kind === 'image';
  // Keep unlabelled candidates in the batch so a failed download cannot shift later frames.
  return !extraSidecars.has(path.extname(item.filename).toLowerCase()) && !hasMediaExtension(item.filename);
}

// Video workflows can contain auxiliary files with different extensions.
const videoSidecars = new Set(['.jsonl', '.xml', '.yaml', '.yml', '.log', '.ass', '.ssa', '.npz', '.npy', '.safetensors', '.latent']);

// A video can start with an audio stream. Only skip an Ogg as a sidecar when
// every logical stream starts with a known audio codec and reaches its end.
function isAudioOnlyOgg(buf: Buffer): boolean {
  if (buf.toString('latin1', 0, 4) !== 'OggS') return false;
  const open = new Set<number>();
  for (let start = 0; start < buf.length;) {
    if (start + 27 > buf.length || buf.toString('latin1', start, start + 4) !== 'OggS' || buf[start + 4] !== 0) return false;
    const flags = buf[start + 5]!;
    const serial = buf.readUInt32LE(start + 14);
    const payload = start + 27 + buf[start + 26]!;
    if (payload > buf.length) return false;
    let end = payload;
    for (let i = start + 27; i < payload; i++) end += buf[i]!;
    if (end > buf.length) return false;
    if (flags & 2) {
      if (open.has(serial) || detectOggContainer(buf.subarray(start, end), end - start) !== 'audio') return false;
      open.add(serial);
    } else if (!open.has(serial)) return false;
    if (flags & 4) open.delete(serial);
    start = end;
  }
  return open.size === 0;
}

function isArchiveSidecar(buffer: Buffer, header: string | null, filename: string) {
  const type = header?.split(';')[0].trim().toLowerCase();
  if (buffer.length >= 1024 && buffer.length % 512 === 0 &&
      (type === 'application/x-tar' || type === 'application/tar' || /\.tar$/i.test(filename))) {
    return buffer.toString('latin1', 257, 262) === 'ustar' || buffer.every(byte => byte === 0);
  }
  if (type === 'application/gzip' || type === 'application/x-gzip' || /\.(?:gz|tgz)$/i.test(filename)) {
    return buffer.length >= 18 && buffer[0] === 0x1f && buffer[1] === 0x8b && buffer[2] === 8;
  }
  if (type !== 'application/zip' && type !== 'application/x-zip-compressed' && !/\.zip$/i.test(filename)) return false;
  // A file entry or an empty archive. Never rely on the label alone.
  const signature = buffer.toString('latin1', 0, 4);
  return buffer.length >= 22 && (signature === 'PK\x03\x04' || signature === 'PK\x05\x06');
}

// A MIME type is a hint, not proof. ASF and Matroska can both start with
// an audio stream and still contain a video track.
const probeFormats = remakeFormats.audio + ',avi,asf,aiff,caf,ac3,eac3,amr,ape,au,dts,w64,wv,tta';
async function probeOutputKind(buffer: Buffer, signal?: AbortSignal) {
  // Avoid a temporary file and a process for silent MP4s. A handler box
  // carries its track type after the flags and component type. Any possible
  // sound track still needs FFprobe to distinguish video from cover art.
  if (buffer.toString('latin1', 4, 8) === 'ftyp') {
    if (buffer.readUInt32BE(0) === buffer.length) return; // File type box alone has no tracks.
    const handler = buffer.indexOf('hdlr');
    if (handler >= 0 && buffer.toString('latin1', handler + 12, handler + 16) === 'vide' &&
        !buffer.includes('soun')) return;
  }
  const { ffprobe } = await resolveMediaBinaries();
  if (!ffprobe) return;
  const probe = await withMediaBuffer(buffer, 'audio', file => runFfprobe(ffprobe, file, buffer, signal, probeFormats));
  const streams = probe?.streams ?? [];
  // A cover image is reported as a video stream, even for an audio-only file.
  const video = streams.find(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1);
  if (!video) {
    if (streams.some(stream => stream.codec_type === 'audio' && stream.codec_name && stream.codec_name !== 'none')) return 'audio';
    return;
  }
  // A generic /view header can hide an audio-first movie. Reuse this probe
  // to identify the container rather than dropping the movie with the sidecars.
  if (!video.codec_name || video.codec_name === 'none') return;
  const formats = probe?.format?.format_name?.split(',');
  if (formats?.includes('matroska')) return 'video/x-matroska';
  if (formats?.includes('avi')) return 'video/x-msvideo';
}

const httpErrors = new Set(Object.entries(STATUS_CODES).flatMap(([code, reason]) =>
  Number(code) >= 400 && reason ? [reason.toLowerCase()] : []));

function hasReportedError(value: unknown) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

// Check a bounded prefix, including localized diagnostics from #1017.
// An ANSI sequence can end beyond the prefix, and some tools terminate
// their text with NULs. Interior control bytes still indicate binary data.
function printable(text: string) {
  const plain = stripVTControlCharacters(text).replace(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/, '');
  return !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(plain.replace(/\0+$/, ''));
}

function isText(buffer: Buffer, header: string | null) {
  if (!buffer.length || localImageMime(buffer)) return false;
  const prefix = buffer.toString('latin1', 0, 512);
  // EBML, ISO BMFF and RIFF headers can also look like UTF-16 characters.
  if (prefix.slice(4, 8) === 'ftyp' || /^(?:\x1aE\xdf\xa3|OggS\x00|fLaC|ID3[\x02-\x04])/.test(prefix)) return false;
  if (/^(?:RIFF....(?:AVI |WAVE|WEBP)|FORM....AIF[FC])/s.test(prefix)) return false;
  if (/^(?:\xff\xfe|\xfe\xff)/.test(prefix) || printable(prefix)) return true;
  if (/^text\/[^;]+;.*\bcharset\s*=\s*"?utf-?16(?:le|be)?\b/i.test(header ?? '')) return true;
  if (prefix.length % 2) return false;
  const bytes = buffer.subarray(0, prefix.length);
  for (const encoding of ['utf-16le', 'utf-16be']) {
    const text = new TextDecoder(encoding).decode(bytes);
    if (!printable(text) || text.includes('\ufffd')) continue;
    if (/[\t\n\r -~\xa0-\xff]{2}|^[\t\n\r -~\xa0-\xff]\0*$/.test(text)) return true;
    if (/[^\0\t\n\r -~]/.test(prefix) && /\p{L}{2}/u.test(text)) return true;
  }
  return false;
}

function isMetadata(value: unknown, depth = 0): boolean {
  // A deeply wrapped response cannot safely be skipped as metadata.
  if (depth > 8) return false;
  // Custom nodes export optional settings directly. A bare false differs from {"success":false}.
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !isFailureHeading(String(value));
  return (Array.isArray(value) ? value : [value]).every(entry => {
    if (typeof entry === 'string') return !entry.trim() || isDocumentText(entry.trim());
    if (entry?.success === false || entry?.ok === false) return false;
    // FastAPI uses a list of field diagnostics instead of a single error string.
    if (Array.isArray(entry?.detail) && entry.detail.some((issue: unknown) =>
      issue && typeof issue === 'object' && 'loc' in issue && Array.isArray(issue.loc) &&
      'msg' in issue && typeof issue.msg === 'string')) return false;
    if (hasReportedError(entry?.error) || hasReportedError(entry?.errors)) return false;
    if (isSerializedTransferFailure(entry)) return false;
    const statuses = [entry?.status, entry?.statusCode, entry?.status_code];
    // A custom node may export a code as data. An HTTP code with an error message is a failed response.
    if (entry?.message || entry?.detail) statuses.push(entry.code);
    if (statuses.some(status => status != null && isFailureHeading(String(status).trim(), 'status'))) return false;
    // Follow diagnostic fields only. Prompt settings can contain unrelated status codes.
    return [entry?.message, entry?.detail, entry?.cause, entry?.response].every(field => {
      if (typeof field === 'string') return !isFailureHeading(field.trim());
      return field === undefined || isMetadata(field, depth + 1);
    });
  });
}

// Proxies can send an error as HTTP 200. Check the whole heading before
// treating a status number or the word "Error" at the start of a prompt as a failure.
function isFailureHeading(text: string, field: 'status' | 'prompt' | 'output' = 'output'): boolean {
  // Proxies may quote a reason phrase or append punctuation. Interpret the
  // same response consistently in plain text, messages and status fields.
  text = stripVTControlCharacters(text.split(/[\r\n]/, 1)[0]).trim().replace(/[.!?]+$/, '');
  const line = text.replace(/^(["'])(.*)\1$/, '$2').trim();
  if (isTransferFailure(line)) return true;
  if (/^cannot get \/\S*$/i.test(line)) return true;
  text = line.replace(/^["']+|["'.!?]+$/g, '').trim();
  // Python and Node prefix the same file error differently. Inspect the
  // diagnostic before splitting on the colon that introduces the path.
  if (/^(?:\[errno \d+\]\s+|E[A-Z]+:\s*)(?:no such file or directory|permission denied|not a directory|is a directory)\b/i.test(text)) return true;
  // Only a named prompt may describe a sign starting with an HTTP status.
  // Keep bare codes and protocol status lines strict, and check the full reason below.
  const promptStatus = field === 'prompt' && /^http\s+[45]\d\d\s+\S/i.test(text);
  if (promptStatus) text = text.replace(/^http\s+/i, '');
  else if (/^http(?:\/[\d.]+)?\s+[45]\d\d\b/i.test(text)) return true;
  if (field === 'status' && /^(?:(?:fail(?:ed|ure)?|error|cancelled|canceled|timeout|timed out|aborted)$|[45]\d\d\b)/i.test(text)) return true;
  // Bare dimensions such as 480 and 512 are valid settings. Keep explicit HTTP and error headings below.
  if (/^[45]\d\d$/.test(text)) return Object.hasOwn(STATUS_CODES, text);
  // In a named prompt a dash can introduce a subtitle. Check its full text
  // before splitting on colons so nested transport errors remain visible.
  const title = field === 'prompt' && /^[45]\d\d\s+(\S.*?)\s[-\u2013\u2014]\s(.+)$/.exec(text);
  if (title && httpErrors.has(title[1].trim().toLowerCase())) {
    const detail = title[2].trim();
    return isHttpErrorDetail(detail) || isFailureHeading(detail, 'status');
  }
  const heading = text.split(':', 1)[0].trim().toLowerCase();
  const message = heading.replace(/^error\s+/, '');
  const separated = /^[45]\d\d\s*[-\u2013\u2014]\s*/.exec(message);
  const reason = separated ? message.slice(separated[0].length) : message.replace(/^(?:http\s+)?[45]\d\d(?:\s+|$)/, '');
  if (httpErrors.has(reason) || reason === 'gateway time-out') return true;
  if (/^traceback \(most recent call last\)$/.test(reason)) return true;
  if (/^upstream connect(?:ion)? (?:error|failed|failure|refused|timeout)\b/.test(reason)) return true;
  if (/^(?:the )?requested url(?: \/\S*)? (?:was )?not found(?: on (?:this|the) server)?(?:\.|$)/.test(reason)) return true;
  if (reason === 'missing url' || reason === 'file or directory not found') return true;
  if (/^(?:page not found|no healthy upstream|service temporarily unavailable|no such file or directory|filenotfounderror)$/.test(reason)) return true;
  if (/^(?:permission denied|failed to fetch)(?:[.!]|\s+[-\u2013\u2014]\s+.*)?$/.test(reason)) return true;
  if (/^not found on (?:this|the) server(?:[.!]|$)/.test(reason)) return true;
  if (message !== reason) {
    // A numbered status can carry a detail like "403 Forbidden (expired)".
    // Keep prompt text such as "Error 404 on a neon sign" intact.
    const label = reason.split(/\(|\s[-\u2013\u2014]\s|\s+for url\b/, 1)[0].trim();
    // Requests uses "404 Client Error: ... for url: ..." even for a
    // reason phrase absent from the standard HTTP status table.
    if (!reason || httpErrors.has(label) || /^(?:client|server|http) error$/.test(label)) return true;
    if (separated || promptStatus) {
      // Match the complete diagnostic. "404 - Not Found on a sign" can be a prompt.
      return /^(?:missing(?: file| output)?|file missing|access denied|failed|error)$/.test(label) ||
        isTransferFailure(reason);
    }
  }
  if (/^error(?:$|[.!]|\s+-\s|\s+code(?:\s+\d+)?$)/.test(heading)) return true;
  if (message !== heading) {
    if (/^(?:occurred|while)\b/.test(reason)) return true;
    const action = /^(?:reading|writing|opening|loading|processing|rendering|generating|downloading|saving|fetching)\s+/.exec(reason);
    if (action && /^(?:the )?(?:file|video|image|clip|frame|request|output|data|response)\b/.test(reason.slice(action[0].length))) {
      return true;
    }
  }
  // A caption can begin with a reason phrase. Only a complete heading or
  // a diagnostic separator distinguishes it from "Not Found on a billboard".
  if (/^(?:not found|access denied)(?:$|\s*\(|\s+[-\u2013\u2014]\s+|[.!?]\s|\s+for url\b)/.test(reason)) return true;
  return /^(?:(?:render|generation|request) failed|(?:server|internal|http) error)\b/.test(reason);
}

function isDocumentText(text: string, prompt = false) {
  return !!text && !/^(?:<!doctype|<html\b|<error\b)/i.test(text) && !isFailureHeading(text, prompt ? 'prompt' : 'output');
}

// Without a MIME type, require complete cues before skipping an extensionless download.
function isSubtitleDocument(text: string) {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/);
  const vtt = /^WEBVTT(?:\s|$)/.test(text);
  if (vtt) blocks.shift();
  const timing = vtt
    ? /^(?:\d{2,}:)?\d\d:\d\d\.\d{3}\s+-->\s+(?:\d{2,}:)?\d\d:\d\d\.\d{3}(?:\s+.*)?$/
    : /^\d{2,}:\d\d:\d\d,\d{3}\s+-->\s+\d{2,}:\d\d:\d\d,\d{3}$/;
  let cues = 0;
  for (const block of blocks) {
    if (vtt && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const lines = block.split('\n');
    // WebVTT allows a cue identifier and SRT usually has a sequence number.
    const index = lines[0]!.includes('-->') ? 0 : 1;
    if (!vtt && index && !/^\d+$/.test(lines[0]!)) return false;
    if (lines.length < index + 2 || !timing.test(lines[index]!.trim())) return false;
    cues++;
  }
  return cues > 0;
}

// Accept only a single, balanced metadata tree. A closing root tag alone
// doesn't distinguish a complete document from a broken nested element.
function isXmlMetadata(text: string) {
  const xml = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, data?: string) =>
    data?.replaceAll('<', '&lt;') ?? '').trim().replace(/^<\?xml\s[^>]*\?>\s*/i, '');
  const tag = /<(\/?)([a-z_:][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/iy;
  const stack: string[] = [];
  let start = 0;
  while (start < xml.length) {
    const next = xml.indexOf('<', start);
    if (next < 0 || (!stack.length && next !== 0)) return false;
    const value = xml.slice(start, next).trim();
    const field = stack.at(-1)?.split(':').pop() ?? '';
    if (/^(?:message|detail)$/i.test(field) && isFailureHeading(value)) return false;
    // A provider can return just a status code with HTTP 200. Keep numbers
    // from payload fields such as width and seed out of the status check.
    if (/^(?:status|status_?code|code)$/i.test(field) && isFailureHeading(value, 'status')) return false;
    if (/^(?:success|ok)$/i.test(field) && /^false$/i.test(value)) return false;
    tag.lastIndex = next;
    const match = tag.exec(xml);
    if (!match) return false;
    const [, closing, name, attributes, empty] = match;
    if (closing) {
      if (attributes || empty || stack.pop() !== name) return false;
    } else {
      if (/^(?:html|error|errors)$/i.test(name)) return false;
      if (!empty) stack.push(name);
    }
    start = tag.lastIndex;
  }
  return !!xml && !stack.length;
}

function structuredFormat(type: string) {
  if (/^(?:application|text)\/(?:x-)?ya?ml$/.test(type)) return 'yaml';
  if (/^(?:application|text)\/(?:x-)?(?:ndjson|jsonl|jsonlines)$/.test(type)) return 'lines';
  if (type === 'application/xml' || type === 'text/xml') return 'xml';
}

function isSettingId(text: string) {
  if (!/^\w[\w.+-]*(?:\/\w[\w.+-]*)?$/.test(text) || !/[a-z]/i.test(text)) return false;
  if (isTransferCode(text)) return false;
  const label = text.replace(/[_-]+/g, ' ');
  return !/^(?:missing|unavailable|invalid|denied|offline)$/i.test(label) && !isFailureHeading(label, 'status');
}

// FFmpeg -pix_fmts lists concrete formats, including hardware surfaces.
// Keep formats that require an endian suffix separate. Arbitrary IDs like
// "missing" or a plausible but malformed format cannot establish a sidecar.
const pixelFormats = new Set(`
  yuv410p yuv411p yuv420p yuv422p yuv440p yuv444p yuva420p yuva422p yuva444p
  yuvj411p yuvj420p yuvj422p yuvj440p yuvj444p yuyv422 yvyu422 uyvy422 uyyvyy411
  0bgr 0rgb abgr argb bgr0 bgr24 bgr4 bgr4_byte bgr8 bgra rgb0 rgb24 rgb4 rgb4_byte rgb8 rgba
  gbrap gbrp gray monob monow nv12 nv16 nv21 nv24 nv42 pal8 ayuv uyva vuya vuyx vyu444 ya8
  bayer_bggr8 bayer_gbrg8 bayer_grbg8 bayer_rggb8
  amf cuda d3d11 d3d11va_vld d3d12 drm_prime dxva2_vld mediacodec mmal ohcodec opencl qsv
  vaapi vdpau videotoolbox_vld vulkan xvmc
`.trim().split(/\s+/));
const endianPixelFormats = new Set(`
  yuv420p9 yuv420p10 yuv420p12 yuv420p14 yuv420p16 yuv422p9 yuv422p10 yuv422p12 yuv422p14 yuv422p16
  yuv440p10 yuv440p12 yuv444p9 yuv444p10 yuv444p10msb yuv444p12 yuv444p12msb yuv444p14 yuv444p16
  yuva420p9 yuva420p10 yuva420p16 yuva422p9 yuva422p10 yuva422p12 yuva422p16 yuva444p9 yuva444p10 yuva444p12 yuva444p16
  gbrap10 gbrap12 gbrap14 gbrap16 gbrap32 gbrapf16 gbrapf32 gbrp9 gbrp10 gbrp10msb gbrp12 gbrp12msb gbrp14 gbrp16 gbrpf16 gbrpf32
  gray9 gray10 gray12 gray14 gray16 gray32 grayf16 grayf32 nv20 p010 p012 p016 p210 p212 p216 p410 p412 p416
  bgr444 bgr48 bgr555 bgr565 bgra64 rgb444 rgb48 rgb555 rgb565 rgb96 rgba128 rgba64 rgbaf16 rgbaf32 rgbf16 rgbf32
  v30x x2bgr10 x2rgb10 xv30 xv36 xv48 xyz12 y210 y212 y216 ya16 yaf16 yaf32 ayuv64
  bayer_bggr16 bayer_gbrg16 bayer_grbg16 bayer_rggb16
`.trim().split(/\s+/));

function isPixelFormat(value: string) {
  const format = value.toLowerCase();
  return pixelFormats.has(format) || (/[bl]e$/.test(format) && endianPixelFormats.has(format.slice(0, -2)));
}

// Exporters often add a second label in parentheses. Check both parts
// against the named setting so a free-form failure cannot pass as a suffix.
function isDisplaySetting(name: string, text: string) {
  const match = /^([^()\r\n]+)(?:\(([^()\r\n]+)\))?$/.exec(text);
  if (!match) return false;
  const value = match[1].trim(), detail = match[2]?.trim();
  const ratio = (part: string) => {
    const match = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(part);
    return !!match && match.slice(1).every(value => Number.isFinite(Number(value)) && Number(value) > 0);
  };
  if (/^(?:(?:image|video|frame)[ _-]?)?(?:resolution|size)$/.test(name)) {
    const resolution = (part: string) => {
      if (/^(?:auto|\d+\s*[xX\u00d7]\s*\d+)$/i.test(part)) return true;
      const size = /^(?:\d{1,2}k|\d{3,4}[pi])$/i;
      const quality = /^(?:sd|(?:full|[fuq])?hd)$/i;
      const labels = part.replace(/full\s+hd/i, 'FHD').split(/\s+/);
      if (labels.length === 1) return size.test(labels[0]) || quality.test(labels[0]);
      return labels.length === 2 && labels.some(label => size.test(label)) && labels.some(label => quality.test(label));
    };
    return resolution(value) && (detail === undefined || resolution(detail) || ratio(detail));
  }
  // FFprobe exports individual stream fields as plain values. Keep the
  // field name and grammar paired so a diagnostic cannot fill a clip slot.
  if (name === 'pix_fmt') return detail === undefined && isPixelFormat(value);
  if (name === 'codec_name') return detail === undefined && /^\w+$/.test(value) && isSettingId(value);
  // FFprobe uses different unknown values for rates and aspect ratios.
  if (name === 'r_frame_rate' || name === 'avg_frame_rate') {
    return detail === undefined && (value === '0/0' || /^\d+\/[1-9]\d*$/.test(value));
  }
  if (name === 'sample_aspect_ratio' || name === 'display_aspect_ratio') {
    return detail === undefined && (value === 'N/A' || value === '0:1' || ratio(value));
  }
  if (/^aspect[ _-]?ratio$/.test(name)) {
    const orientation = /^(?:portrait|landscape|vertical|horizontal|square|widescreen)$/i;
    if (detail === undefined) {
      const parts = value.split(/\s+/);
      if (parts.length > 1 && orientation.test(parts[0])) return ratio(parts.slice(1).join(' '));
      if (parts.length > 1 && orientation.test(parts.at(-1)!)) return ratio(parts.slice(0, -1).join(' '));
    }
    if (orientation.test(value)) return detail === undefined || ratio(detail);
    return (ratio(value) || /^auto$/i.test(value)) && (detail === undefined || orientation.test(detail));
  }
  if (detail === undefined && /^output[ _-]?format$/.test(name)) {
    // VHS combines the codec and container in one identifier, e.g. video/h264-mp4.
    const format = value.replace(/^(?:video|image)\//i, '');
    return !format.includes('/') && isSettingId(format);
  }
  if (detail === undefined && /^pixel[ _-]?format$/.test(name)) return isPixelFormat(value);
  if (/^(?:video[ _-]?)?codec$/.test(name)) {
    return isSettingId(value) && (detail === undefined || isSettingId(detail));
  }
  return false;
}

const promptFile = /^(?:(?:negative|positive)[ _-]?)?prompt(?:\.(?:txt|json))?$/i;

// A document returned for a known video is still a failed clip. For untyped
// outputs, check the declared format only after the entire transfer arrives.
function isDocumentSidecar(buffer: Buffer, header: string | null, item: ComfyHistoryOutputItem) {
  const type = header?.split(';')[0].trim().toLowerCase() ?? '';
  // An unlabelled response needs a recognizable setting or a complete document.
  const generic = isGenericDownloadType(type);
  const format = generic && typeof item.format === 'string' ? item.format.split(';')[0].trim().toLowerCase() : type;
  const structured = structuredFormat(format);
  const json = format === 'application/json' || format === 'text/json' || (generic && /\.json$/i.test(item.filename));
  const textFormat = format.startsWith('text/') || format === 'application/x-subrip';
  if (!generic && !structured && !json && !textFormat) return false;
  if (format === 'text/html' || declaresVideo(item) || /\.ogg$/i.test(item.filename) || buffer.includes(0)) return false;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer).trim();
    // A blank prompt needs both a setting name and a text label. An empty
    // unlabelled download could instead be a missing clip.
    const plain = format === 'text/plain';
    const prompt = promptFile.test(item.filename);
    if (!text) return plain && prompt;
    // A structured history format survives a generic download header. Parse
    // it before trying filename guesses or treating a prompt as arbitrary text.
    if (structured === 'xml') return isXmlMetadata(text);
    if (structured === 'yaml') {
      const doc = parseDocument(text, { logLevel: 'silent' });
      if (doc.errors.length || (!isMap(doc.contents) && !isSeq(doc.contents))) return false;
      // Allow ordinary anchors under the parser's bounded alias limit.
      return isMetadata(doc.toJS());
    }
    if (structured === 'lines') return text.split(/\r?\n/).every(line => !line.trim() || isMetadata(JSON.parse(line)));
    const name = item.filename.replace(/\.(?:json|txt)$/i, '').toLowerCase();
    if ((generic && !json) || plain) {
      const numeric = isStreamNumber(name, text);
      if (numeric !== undefined) return numeric;
    }
    if (generic && !json) {
      if (isStreamField(name, text)) return !isFailureHeading(text, 'status');
      if (isDisplaySetting(name, text)) return true;
      if (/^(?:fps|frame[ _-]?rate)$/.test(name) && /^\d+(?:\.\d+|\/[1-9]\d*)?(?:\s*fps)?$/i.test(text)) return true;
      if (/^duration(?:[ _-]?(?:ms|seconds?))?$/.test(name)) {
        if (/^\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?)$/i.test(text)) return true;
        if (/^\d+:(?:[0-5]\d:)?[0-5]\d(?:[.,]\d+)?$/.test(text)) return true;
      }
      if (/^(?:model|checkpoint|ckpt|vae|unet|clip|lora)(?:[ _-]?name)?$/.test(name)) {
        // Both standalone IDs and owner/model IDs can lack an extension.
        if (isSettingId(text)) return true;
        // Model pickers also export display names with a family, version,
        // parameter count and precision, e.g. Wan 2.1 (14B FP16).
        const base = text.replace(/ +\(\d+(?:\.\d+)?[bm] (?:bf|fp|int)\d+\)$/i, '');
        const displayName = /^[\p{L}\p{N}][\p{L}\p{N}_.+-]*(?: +[\p{L}\p{N}_.+-]+)+(?: +\([\w.+-]+\))?$/u;
        const diagnostic = /\b(?:failed|failure|error|missing|unavailable|invalid|denied|not found|timeout|does not exist)\b/i;
        if ((displayName.test(base) || (base !== text && isSettingId(base))) && /\p{L}/u.test(base) &&
            !diagnostic.test(base) && !isFailureHeading(base, 'status')) return true;
        // Checkpoint pickers may append a short hash to the displayed path.
        const model = text.replace(/ +\[[a-f0-9]{6,64}\]$/i, '');
        if (/^(?:[a-z]:[\\/])?[\p{L}\p{N}_. ()[\]+\\/=-]+\.(?:safetensors|ckpt|pt|pth|gguf|bin|onnx)$/iu.test(model)) {
          return isDocumentText(text);
        }
      }
      if (/^(?:sampler|scheduler)(?:[ _-]?name)?$/.test(name) && /^[a-z][\w.+-]*(?: +[\w.+-]+)*$/i.test(text)) {
        return isDocumentText(text);
      }
    }
    // A finite JSON number can be written as 500, 500.0 or 5e2. Only a named
    // setting distinguishes these values from an ambiguous HTTP status.
    if ((generic || json || plain) && /^(?:-?\d[\d.eE+-]*|"[45]\d\d")$/.test(text)) {
      if (/^(?:seed|frame[ _-]?count|duration[ _-]?ms)$/.test(name) ||
          /^(?:(?:image|video|frame)[ _-]?)?(?:width|height|resolution)$/.test(name)) {
        // Text exports may pad integers. JSON numbers cannot have leading zeros.
        if (!json && /^0\d+$/.test(text)) return Number.isFinite(Number(text));
        return text.startsWith('"') || Number.isFinite(JSON.parse(text));
      }
    }
    const validJson = (value: unknown) => {
      if (prompt && typeof value === 'string') return !value.trim() || isDocumentText(value.trim(), true);
      return isJsonStreamNumber(name, value) ?? isMetadata(value);
    };
    if (generic && !json && /^(?:WEBVTT\b|\d+[\r\n]|\d{2,}:)/.test(text) && text.includes('-->')) return isSubtitleDocument(text);
    if (!json && ((prompt && (generic || plain)) || (plain && text.startsWith('[')))) {
      // Quoted dialogue and weighted prompts can start like JSON. Keep actual
      // JSON on the metadata path and never fall back for broken error objects.
      try {
        return validJson(JSON.parse(text));
      } catch (error) {
        if (!(error instanceof SyntaxError)) return false;
        if (/^(?:\{\s*"|\[\s*\{)/.test(text)) {
          // Ignore pipes inside dialogue. A quoted key followed by a colon
          // still denotes a broken JSON object, even inside a weighted prompt.
          const syntax = text.replace(/"(?:[^"\\\r\n]|\\.)*"/g, '""');
          if (/\{\s*""\s*:/.test(syntax) || !/^(?:\[\s*)?\{[^|\r\n]*\|[^\r\n]*\}/.test(syntax)) return false;
        }
        return isDocumentText(text, prompt);
      }
    }
    // Plain text can hold a dynamic prompt like {red|blue} or a JSON array of shots.
    if ((generic && !textFormat) || json || /^(?:\{\s*"|\[\s*\{)/.test(text)) {
      return validJson(JSON.parse(text));
    }
    if (format === 'text/vtt') return /^WEBVTT(?:\s|$)/.test(text);
    if (format === 'application/x-subrip' || format === 'text/srt' || format === 'text/x-srt') {
      return /^(?:\d+\s+)?\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/.test(text);
    }
    return isDocumentText(text);
  } catch (error) {
    // Invalid UTF-8 or structured data cannot establish that the candidate is a document.
    if (error instanceof TypeError || error instanceof SyntaxError || error instanceof ReferenceError) return false;
    throw error;
  }
}

function declaresVideo({ filename, format }: ComfyHistoryOutputItem) {
  const mime = typeof format === 'string' ? format.split(';')[0].trim().toLowerCase() : undefined;
  return /\.gif$/i.test(filename) || outputLabel(mime, false) || classifyDroppedFile(filename)?.assetKind === 'video';
}

function couldBeVideo(item: ComfyHistoryOutputItem) {
  const { filename, format } = item;
  const mime = typeof format === 'string' ? format.split(';')[0]?.trim().toLowerCase() : undefined;
  const ext = path.extname(filename).toLowerCase();
  // ComfyUI also exports animated GIFs as video. An Ogg can hold either
  // audio or video, so keep its slot unless history identifies it as audio.
  if (ext === '.ogg') return !mime?.startsWith('audio/');
  // A custom node can label an MP4 as image/png. Check the filename independently.
  if (declaresVideo(item)) return true;
  // Validate structured history entries even when text/* would classify
  // them as scripts. A malformed document may be a provider failure.
  if (mime && structuredFormat(mime)) return true;
  // Extensionless text and JSON can be an error in a clip's slot. Validate
  // the complete body before accepting the history label as a document.
  if (!ext && (mime?.startsWith('text/') || mime === 'application/json' || mime === 'application/x-subrip')) return true;
  const kind = classifyDroppedFile(filename, mime)?.assetKind;
  // Keep unlabelled candidates so a failed download cannot shift later outputs.
  return kind ? kind === 'video' : !videoSidecars.has(ext);
}

// Preview files can expire independently. Only fall back to them if no saved result succeeded.
export async function collectComfyOutputs(
  items: ComfyHistoryOutputItem[], image: boolean, signal: AbortSignal | undefined,
  download: (item: ComfyHistoryOutputItem) => Promise<{ response: Response; sourceUrl: string }>,
) {
  const saved = items.filter(item => item.type !== 'input' && item.type !== 'temp');
  const previews = items.filter(item => item.type === 'temp');
  let downloadError: Error | undefined, invalidOutput: Error | undefined, previewError: Error | undefined;
  for (const batch of [saved, previews]) {
    const outputs = [];
    let unsupportedVideo: Error | undefined;
    let missingOutput: Error | undefined;
    for (const item of batch) {
      const { filename } = item;
      let checkSlot = image ? couldBeImage(item) : couldBeVideo(item);
      let file;
      try {
        const { response, sourceUrl } = await download(item);
        const header = response.headers.get('content-type');
        // Keep this evidence even if the range check or body read fails.
        const type = header?.split(';')[0].trim().toLowerCase() ?? '';
        checkSlot ||= outputLabel(type, image);
        if (!response.ok) {
          await response.body?.cancel();
          // A named sidecar may expire independently. A video label on
          // either history or the response still takes precedence.
          if (!image && (response.status === 404 || response.status === 410) &&
              /\.(?:zip|tar|tgz|gz|ya?ml|xml|jsonl|ndjson)$/i.test(filename) &&
              !declaresVideo(item) && !outputLabel(type, false)) continue;
          throw localResponseError(response.status, `Failed to download local output (HTTP ${response.status})`, 'output');
        }
        const buffer = await readLocalOutputBytes(response, checkSlot ? undefined : prefix => {
          // Until the bytes identify another media kind, even a sidecar name can hide a lost slot.
          const signature = comfyOutputMime(prefix, null, '');
          checkSlot = !signature || outputLabel(signature, image);
        });
        file = { buffer, header, type, sourceUrl, status: response.status };
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        if (batch === previews) previewError ??= error;
        else downloadError ??= error;
        if (checkSlot) missingOutput ??= error;
        continue;
      }
      const { buffer, header, type, sourceUrl, status } = file;
      const videoLabel = !image && (declaresVideo(item) || outputLabel(type, false));
      // An empty HTTP 200 can be a placeholder. Never substitute a later clip or preview for a 204/205.
      if (videoLabel && (status === 204 || status === 205)) {
        throw Object.assign(new Error('Local generation completed without usable video output'), { code: 'LOCAL_OUTPUT_INVALID' });
      }
      const failedClip = videoLabel && isText(buffer, header);
      let mimeType = image ? localOutputImageMime(buffer) : failedClip ? undefined : matchingComfyMime(buffer, header, filename);
      // Only classify complete bodies. A partial video can start with an audio page.
      if (!image && !failedClip) {
        if (!mimeType && isDocumentSidecar(buffer, header, item)) continue;
        // A .json or .txt suffix cannot excuse a malformed setting or a failed prompt.
        if (!mimeType && !checkSlot) {
          checkSlot = promptFile.test(filename) || isStreamCount(filename.replace(/\.(?:json|txt)$/i, '').toLowerCase());
        }
        if (isAudioOnlyOgg(buffer) || hasValidAiffHeader(buffer, buffer.length) || isArchiveSidecar(buffer, header, filename) || (!mimeType && !videoLabel && isTensorSidecar(buffer, filename))) continue;
        const audioHint = /^audio\//i.test(header?.trim() ?? '') || /^audio\//i.test(item.format ?? '');
        // Containers labelled as video can also carry a standalone soundtrack.
        const ambiguous = mimeType && /^video\/(?:mp4|webm|quicktime|x-matroska|x-msvideo|avi)$/.test(mimeType);
        if ((audioHint || ambiguous || (!mimeType && checkSlot)) && buffer.length && !isVideoErrorDocument(buffer) &&
            buffer.toString('latin1', 0, 4) !== 'OggS') {
          const kind = await probeOutputKind(buffer, signal);
          if (kind === 'audio') continue;
          // Container headers such as application/x-matroska are also
          // usable when FFprobe has confirmed a real video track.
          if (!mimeType && !/^(?:audio|image)\//.test(type)) mimeType = kind;
        }
      }
      if (mimeType) {
        if (unsupportedVideo) missingOutput ??= unsupportedVideo;
        outputs.push({ buffer, mimeType, sourceUrl });
        continue;
      }
      const declared = matchingComfyMime(Buffer.from([0]), null, filename, image)
        || matchingComfyMime(Buffer.from([0]), header, '', image)
        || (image && mediaKind(item) === 'image');
      // A failed frame may have an audio or video label. Only ignore a
      // possible image slot when its bytes identify another media format.
      const imageSlot = image && (checkSlot || couldBeImage({ filename }));
      if (!failedClip && !declared && (imageSlot ? isMediaContent(buffer) : matchingComfyMime(buffer, header, filename, !image))) continue;
      const error = Object.assign(new Error('Local generation completed without usable output'), { code: 'LOCAL_OUTPUT_INVALID' });
      // Keep a usable clip before an unsupported trailing copy. Never shift
      // a later video into an unresolved container's position.
      if (!failedClip && !declared && videoLabel && buffer.length) {
        unsupportedVideo ??= error;
        continue;
      }
      if (batch === saved) invalidOutput ??= error;
      if (imageSlot) missingOutput ??= error;
      // Only an empty leading placeholder can be ignored here. An unrecognized
      // nonempty response still occupies a slot when history omits its type.
      const videoSlot = !image && checkSlot && (outputs.length || buffer.length);
      if (failedClip || videoSlot) missingOutput ??= error;
    }
    if (outputs.length) {
      // The saver numbers files by position. Never compact a partially downloaded batch.
      if (missingOutput) throw missingOutput;
      return outputs;
    }
  }
  if (downloadError) throw downloadError;
  if (invalidOutput) throw invalidOutput;
  if (previewError) throw previewError;
  const kind = image ? 'image' : 'video';
  throw Object.assign(new Error(`Local generation completed without usable ${kind} output`), { code: 'LOCAL_OUTPUT_INVALID' });
}
