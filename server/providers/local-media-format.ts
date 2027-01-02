import { remakeFormats, resolveMediaBinaries } from '../media/ffmpeg.ts';
import { withMediaBuffer } from '../media/media-buffer.ts';
import { runFfprobe, validateMediaFile } from '../media/validate-media.ts';

const mediaExtensions = new Set(('3g2 3gp aac ac3 aif aiff amr ape asf au avi caf dts eac3 f4v flac flv h264 h265 hevc ivf m2ts m2v m4a m4b m4v ' +
  'mid midi mka mkv mov mp2 mp3 mp4 mpa mpeg mpg mts mxf oga ogg ogv opus rm rmvb tak tta ts vob w64 wav webm wma wmv wv y4m')
  .split(' ').map(extension => '.' + extension));

const signatures = [
  // Containers: RIFF, AIFF, QuickTime and MP4, Matroska, ASF, Ogg, FLV, MXF, RealMedia, CAF, IVF.
  /^(?:RIFF|RF64|BW64)[\s\S]{4}(?:WAVE|AVI )/, /^riff\x2e\x91\xcf\x11/, /^FORM[\s\S]{4}AIF[FC]/,
  /^\0[\s\S]{3}(?:ftyp|moov|mdat|wide|free|skip)/, /^\x1a\x45\xdf\xa3/, /^\x30\x26\xb2\x75/, /^OggS\0/, /^FLV\x01/,
  /^\x06\x0e\x2b\x34/, /^\.RMF\0/, /^caff\0/, /^DKIF\0/, /^YUV4MPEG2 /,
  // Audio: FLAC, MPEG layers and AAC, AC-3, DTS, AMR, MIDI, AU, WavPack, Monkey's Audio, TTA, TAK.
  /^fLaC[\0\x80]/, /^ID3[\x02-\x04]/, /^\xff[\xe2-\xe7\xf0-\xf7\xf8-\xfd]/, /^\x0b\x77/, /^\x7f\xfe\x80\x01/, /^#!AMR/, /^MThd\0/,
  /^\.snd\0/, /^wvpk[\s\S]{4}[\s\S]\x04/, /^MAC [\s\S]\x0f/, /^TTA[12][\x01-\x03]\0/, /^tBaK[\0-\x07]/,
  // MPEG program and elementary streams, then H.264 and H.265.
  /^\0\0\x01[\xb0\xb3\xba]/, /^\0\0\0?\x01[\x06\x09\x27\x40\x42\x46\x67]/,
];

/** The file name alone identifies video or audio. */
export function hasMediaExtension(filename: string) {
  return mediaExtensions.has(/\.[^.\\/]+$/.exec(filename.toLowerCase())?.[0] ?? '');
}

// Legacy text rules from before Windows-1252, cursor CSI, and embedded NUL handling.
const legacyTerminalStyle = /(?:\x1b\[|\x9b)[\d;:]*(?:[mK]|$)|\x1b$/g;
const legacyLatin1Text = /^[\t\n\f\r -~\xa0-\xff]*\0*$/;

// Terminal control sequences use ESC [ or a single CSI byte. The sample may end mid-sequence.
const terminalStyle = /(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b$/g;

// Printable Windows-1252 bytes exclude C0 controls (except \0 and whitespace) and the five undefined C1 bytes.
const windows1252Text = /^[\0\t\n\f\r -~\x80\x82-\x8c\x8e\x91-\x9c\x9e-\xff]*$/;

function isTextSample(sample: Buffer, encoding: 'utf-8' | 'utf-16le', legacy = false) {
  const style = legacy ? legacyTerminalStyle : terminalStyle;
  try {
    // The last character may straddle the sample boundary. A literal U+FFFD
    // is valid text, so distinguish it from a decoding error.
    const text = new TextDecoder(encoding, { fatal: true }).decode(sample, { stream: true });
    const plain = text.replace(style, '').replace(legacy ? /\0+$/ : /\0+/g, '');
    if (encoding === 'utf-16le' && /[\ufffe\uffff]/.test(plain)) return false;
    return !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(plain);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (encoding !== 'utf-8') return false;
    // A Windows-1252 or Latin-1 diagnostic can contain smart punctuation, accents,
    // embedded NULs, and single-byte terminal controls.
    const latin = sample.toString('latin1').replace(style, '');
    return (legacy ? legacyLatin1Text : windows1252Text).test(latin);
  }
}

// ISO/IEC 13818-1 fills the remainder of an adaptation field with 0xff stuffing.
function hasAdaptationStuffing(sample: Buffer, size: 188 | 192) {
  const prefix = size - 188;
  for (let start = prefix; start + 188 <= sample.length; start += size) {
    const control = sample[start + 3] & 0x30;
    const length = sample[start + 4];
    if ((control !== 0x20 && control !== 0x30) || length < 5 || (sample[start + 5] & 0x1f) !== 0) continue;
    const end = start + 5 + length;
    let stuffed = true;
    for (let index = start + 6; index < end; index++) {
      if (sample[index] !== 0xff) {
        stuffed = false;
        break;
      }
    }
    if (stuffed) return true;
  }
  return false;
}

function isTransportStream(buffer: Buffer, size: 188 | 192) {
  // Require two packet intervals from the first sync byte, after any M2TS timestamp.
  const prefix = size - 188;
  if (buffer.length < prefix + 2 * size) return false;
  const packets = Math.min(4, Math.floor(buffer.length / size));
  let utf16 = true;
  // A partial packet can disprove sync even before its header is complete.
  const end = Math.min(buffer.length, 4 * size);
  for (let start = prefix; start < end; start += size) {
    if (buffer[start] !== 0x47) return false;
    if (start + 3 >= end) break;
    if (buffer[start + 1] !== 0) utf16 = false;
    // A packet must have a payload, an adaptation field, or both.
    const control = buffer[start + 3] & 0x30;
    if (!control) return false;
    if (start + 4 >= end) break;
    if (control === 0x20 && buffer[start + 4] !== 183) return false;
    if (control === 0x30 && buffer[start + 4] > 182) return false;
  }
  // Repeated error text can put ASCII 'G' (or UTF-16LE 'G\0') at every sync position.
  const sample = buffer.subarray(0, packets * size);
  // Preserve existing text rejections before applying the adaptation-stuffing exception,
  // so diagnostics that merely resemble an adaptation field stay rejected.
  if ((utf16 && isTextSample(sample, 'utf-16le', true)) || isTextSample(sample, 'utf-8', true)) return false;
  if (hasAdaptationStuffing(sample, size)) return true;
  return !(utf16 && isTextSample(sample, 'utf-16le')) && !isTextSample(sample, 'utf-8');
}

/** Recognizes real video and audio by content, because an error response can carry any label. */
export function isMediaContent(buffer: Buffer) {
  const head = buffer.toString('latin1', 0, 16);
  if (signatures.some(signature => signature.test(head))) return true;
  return isTransportStream(buffer, 188) || isTransportStream(buffer, 192);
}

/** Image workflows can add a movie named .gif. A label that says picture or GIF means that it replaces one. */
export async function isExtraMovie(
  { filename, format }: { filename: string; format?: unknown }, type: string, buffer: Buffer, signal?: AbortSignal,
) {
  if (!/\.gif$/i.test(filename) || !isMediaContent(buffer) ||
      [type, format].some(label => /^\s*image\/|gif/i.test(String(label)))) return false;
  const binaries = await resolveMediaBinaries();
  // Only a movie that can be decoded to its end is sure not to be a failed picture. Without FFprobe a missing decoder passes.
  return !!binaries.ffmpeg && !!binaries.ffprobe && (await withMediaBuffer(buffer, 'video', file =>
    validateMediaFile(file, 'video', { signal, binaries, selfContained: true }))).ok;
}

// A MIME type is a hint, not proof. ASF and Matroska can both start with
// an audio stream and still contain a video track.
const probeFormats = remakeFormats.audio + ',avi,asf,aiff,caf,ac3,eac3,amr,ape,au,dts,w64,wv,tta';
export async function probeOutputKind(buffer: Buffer, signal?: AbortSignal) {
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

const tensorSidecars = new Set(['.pt', '.pth', '.ckpt', '.pkl']);

/** A completed torch.save zip or binary pickle saved beside video clips. */
export function isTensorSidecar(buffer: Buffer, filename: string) {
  const ext = /\.[^.\\/]+$/.exec(filename.toLowerCase())?.[0] ?? '';
  if (!tensorSidecars.has(ext)) return false;
  if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'PK\x03\x04') return true;
  return buffer.length >= 2 && buffer[0] === 0x80 && buffer[1]! >= 2 && buffer[1]! <= 5;
}
