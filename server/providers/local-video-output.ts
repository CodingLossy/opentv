import { localFailure } from './local-diagnostics.ts';

function invalidVideoError(message = 'Local H3 returned an empty video file.') {
  const error = Object.assign(new Error(message), { code: 'LOCAL_OUTPUT_INVALID' });
  return localFailure(error, 'output');
}

export function requireVideoBytes(buffer: Buffer) {
  if (!buffer.length) throw invalidVideoError();
  return buffer;
}

export function isVideoErrorDocument(buffer: Buffer) {
  // A proxy can return a document with HTTP 200 and even a video MIME type.
  // Check only the prefix, without decoding the clip or restricting its container.
  const prefix = buffer.toString('utf8', 0, 512).trimStart();
  return !prefix.includes('\0') && /^(?:\{|\[|<[a-z!?])/i.test(prefix);
}

function videoPayload(buffer: Buffer) {
  if (isVideoErrorDocument(buffer)) {
    throw invalidVideoError('Local H3 returned a document instead of a video.');
  }
  return requireVideoBytes(buffer);
}

export function readVideoItems(data?: Array<{ b64_json?: string; url?: string } | null>) {
  const items: Array<string | { buffer: Buffer; mimeType: string }> = [];
  if (!Array.isArray(data)) return items;
  for (const item of data) {
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      items.push({ buffer: videoPayload(Buffer.from(item.b64_json, 'base64')), mimeType: 'video/mp4' });
    } else if (typeof item?.url === 'string' && item.url.trim()) {
      items.push(item.url);
    }
  }
  // All placeholders can still be waiting for polling or a separate download.
  // Once a result is present, skipping any slot would shift later files.
  if (items.length && items.length !== data.length) throw invalidVideoError();
  return items;
}

export async function readLocalVideoDownload(response: Response, sourceUrl: string) {
  return {
    buffer: videoPayload(Buffer.from(await response.arrayBuffer())),
    mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4',
    sourceUrl,
  };
}
