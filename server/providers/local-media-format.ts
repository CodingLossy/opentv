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

/** Recognizes real video and audio by content, because an error response can carry any label. */
export function isMediaContent(buffer: Buffer) {
  const head = buffer.toString('latin1', 0, 16);
  if (signatures.some(signature => signature.test(head))) return true;
  // Repeated text can put ASCII 'G' at every sync position. Look for binary data
  // in the sampled packets too. M2TS adds four bytes before each TS packet.
  return [[0, 188], [4, 192]].some(([start, size]) => buffer.length >= start + size * 2 &&
    [0, 1, 2, 3].every(index => start + size * index >= buffer.length || buffer[start + size * index] === 0x47) &&
    /[\x00-\x08\x0b\x0e-\x1f\x7f\ufffd]/.test(buffer.toString('utf8', 0, size * 4)));
}

const tensorSidecars = new Set(['.pt', '.pth', '.ckpt', '.pkl']);

/** A completed torch.save zip or binary pickle saved beside video clips. */
export function isTensorSidecar(buffer: Buffer, filename: string) {
  const ext = /\.[^.\\/]+$/.exec(filename.toLowerCase())?.[0] ?? '';
  if (!tensorSidecars.has(ext)) return false;
  if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === 'PK\x03\x04') return true;
  return buffer.length >= 2 && buffer[0] === 0x80 && buffer[1]! >= 2 && buffer[1]! <= 5;
}
