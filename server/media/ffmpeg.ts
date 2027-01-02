import { mkdir, mkdtemp, rm, writeFile } from '../projects/project-files.ts';
import { publishStitch, sidecarMetadata, SubtitleRestoreError } from './stitch-output.ts';
import { planSequentialAudioTimings } from './stitch-audio-align.ts';
import { renderCaptions } from './appkit-captions.ts';
import { incomingTransition, transitionDurationSec } from '../../shared/editor-transition.ts';
import type { ShotCaption, SubtitleStyleKind } from '../../shared/editor-subtitle.ts';
import { editorAss } from './editor-captions.ts';
import { probeEncoder, videoEncoderArgs } from './h264-encoder.ts';
import { hasCompleteStillImage, writePortrait, type StillImageDemuxer } from './image-integrity.ts';
import { runCommand as execFileAsync } from '../child-processes.ts';
import { existsSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findExecutable, pathCandidates, toolPath } from '../executables.ts';
import { REPO_ROOT } from '../paths.ts';

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.avif',
]);

export interface MediaToolStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface MediaProbeResult {
  durationSec: number;
  /** The container can outlast the picture (for example, a longer audio track). */
  videoDurationSec?: number;
  audioDurationSec?: number;
  videoStartSec?: number; // relative to the start of the file
  audioStartSec?: number;
  rotation?: number;
  width: number;
  height: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec?: string;
  audioCodec?: string;
  fps?: number;
  sizeBytes?: number;
}

export interface StitchClipInput {
  path: string;
  durationSec?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  volume?: number;
  speed?: number;
  muted?: boolean;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  filterPreset?: string;
  transitionIn?: string;
  transitionDurationSec?: number;
}

export interface StitchAudioInput {
  path: string;
  role?: 'voiceover' | 'bgm' | 'sfx';
  startSec?: number;
  clipIndex?: number;
  preferredClipIndex?: number;
  fitBeforeClipIndex?: number;
  packBeforeNextClip?: boolean;
  packIfTruncated?: boolean;
  allowEarlierGap?: boolean;
  standalone?: boolean;
  origIndex?: number;
  volume?: number;
  loop?: boolean;
  trimStartSec?: number;
  durationSec?: number;
  muted?: boolean;
}

export interface SubtitleCue {
  style?: SubtitleStyleKind;
  startSec: number;
  endSec: number;
  text: string;
}

export interface StitchOptions {
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
  clips: StitchClipInput[];
  /** Input probes collected for automatic captions during this stitch only. */
  sourceProbes?: ReadonlyMap<string, MediaProbeResult>;
  audioTracks?: StitchAudioInput[];
  outputPath: string;
  width?: number;
  height?: number;
  fps?: number;
  subtitlesSrt?: string;
  subtitles?: SubtitleCue[];
  /** Render into the video pixels instead of attaching a selectable mov_text track. */
  burnSubtitles?: boolean;
  keepClipAudio?: boolean;
  /** De-click original sound at hard cuts, without overlapping or moving clips. */
  smoothClipAudio?: boolean;
}

export interface StitchResult {
  outputPath: string;
  srtPath?: string;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes: number;
  hasAudio: boolean;
}

function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function buildSrtFromCues(cues: SubtitleCue[]): string {
  return serializeSrt(cues, 0.5);
}

function serializeSrt(cues: SubtitleCue[], minimumSec: number): string {
  return cues
    .filter((c) => c.text && c.text.trim().length > 0)
    .map((cue, idx) => {
      const start = formatSrtTimestamp(cue.startSec);
      const end = formatSrtTimestamp(Math.max(cue.startSec + minimumSec, cue.endSec));
      return `${idx + 1}\n${start} --> ${end}\n${cue.text.trim().split(/\r\n?|\n/).filter((line) => line.trim()).join('\n')}\n`;
    })
    .join('\n');
}

export function buildSrtFromShots(
  shots: Array<ShotCaption & { scene?: string; durationSec?: number; lines?: SubtitleCue[] }>,
  clipDurations: number[] = [],
): string {
  const cues: SubtitleCue[] = [];
  let cursor = 0;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const dur = clipDurations[i] > 0 ? clipDurations[i] : Math.max(0.5, shot.durationSec ?? 5);
    if (shot.lines) {
      for (const line of shot.lines) {
        const startSec = cursor + Math.max(0, line.startSec);
        const endSec = cursor + Math.min(dur, line.endSec);
        if (Math.round(endSec * 1000) > Math.round(startSec * 1000)) cues.push({ startSec, endSec, text: line.text });
      }
      cursor += dur;
      continue;
    }
    const fallback = shot.subtitleSource === 'dialogue' ? '' : shot.scene;
    const text = (shot.dialogue || fallback || '').trim();
    if (text) {
      const endSec = cursor + Math.min(dur, Math.max(0.8, dur - 0.15));
      cues.push({ startSec: cursor, endSec, text });
    }
    cursor += dur;
  }
  // Timed dialogue can be as short as 350 ms. Padding it can cross the next line or cut.
  return serializeSrt(cues, 0);
}

const streamEnd = (d?: number, o?: number, fb = 0) => d && d > 0 ? d + (o ?? 0) : fb;
const optFps = (o?: { fps?: number }) => o?.fps && o.fps > 0 ? o.fps : 24;

function clipSpan(
  c: StitchClipInput, p: MediaProbeResult | undefined, keep: boolean, hasTr: boolean, nonFinal = true, st?: { f: number; t: number },
): [number, number, number | undefined] | undefined {
  const s = c.speed !== undefined && Number.isFinite(c.speed) ? Math.max(0.5, Math.min(2, c.speed)) : 1;
  const ts = c.trimStartSec ?? 0, t0 = Math.max(0, ts);
  const tr = c.trimEndSec !== undefined && c.trimEndSec > 0 ? Math.max(0.2, c.trimEndSec - ts) : undefined;
  const req = tr !== undefined ? tr / s : c.durationSec && c.durationSec > 0 ? c.durationSec : undefined;
  const pic = p && (p.videoDurationSec && p.videoDurationSec > 0 ? p.videoDurationSec : p.durationSec);
  if (!pic || !(pic > 0)) return req !== undefined ? [req, req, undefined] : undefined;
  let v = Math.min(Math.max(0, pic + (p.videoStartSec ?? 0) - t0) / s, req ?? Infinity), a = v, n: number | undefined;
  const ad = streamEnd(p.audioDurationSec, p.audioStartSec, p.durationSec);
  const kt = keep && p.hasAudio && c.muted !== true && !hasTr && (tr !== undefined || nonFinal);
  if (kt && ad > 0) {
    const cd = Math.min(Math.max(0, ad - t0) / s, req ?? Infinity);
    if (tr !== undefined) v = Math.max(v, cd);
    a = Math.max(v, cd);
  }
  // Round cumulative cuts so fractional holds carry over instead of drifting.
  if (st && a > 0 && (tr !== undefined || (kt && a > v + 0.002))) {
    const f0 = Math.round(st.t * st.f);
    st.t += a;
    a = (n = Math.max(1, Math.round(st.t * st.f) - f0)) / st.f;
    if (tr !== undefined) v = a;
  }
  return [v, a, n];
}

export async function buildEditorSrt(
  shots: Parameters<typeof buildSrtFromShots>[0],
  clips: StitchClipInput[],
  signal?: AbortSignal,
  sourceProbes = new Map<string, MediaProbeResult>(),
  options?: { keepClipAudio?: boolean; fps?: number },
): Promise<string> {
  const hasTr = clips.some((c, i) => i > 0 && Boolean(incomingTransition(c.transitionIn)));
  const st = { f: optFps(options), t: 0 };
  const durs: number[] = [];
  for (const [i, c] of clips.entries()) {
    signal?.throwIfAborted();
    if (IMAGE_EXTENSIONS.has(path.extname(c.path).toLowerCase())) { durs.push(Math.max(0.5, c.durationSec && c.durationSec > 0 ? c.durationSec : 3)); continue; }
    const f = path.resolve(c.path);
    let p = sourceProbes.get(f);
    if (!p) {
      try { p = await ffmpegMedia.probeMedia(f, signal); }
      catch { signal?.throwIfAborted(); }
    }
    const d = p && clipSpan(c, p, options?.keepClipAudio === true, hasTr, i + 1 < clips.length, st);
    if (p && d && d[1] > 0) { sourceProbes.set(f, p); durs.push(d[1]); }
    else {
      const fb = c.durationSec && c.durationSec > 0 ? c.durationSec : shots[i]?.durationSec;
      if (!fb || fb <= 0) throw new Error(`Cannot determine duration for subtitle clip ${i + 1}`);
      durs.push(fb);
    }
  }
  return buildSrtFromShots(shots, durs);
}

type MediaBinaries = { ffmpeg?: string; ffprobe?: string };
let cachedBinaryPaths: { key: string; paths: MediaBinaries } | undefined;

export async function resolveMediaBinaries(): Promise<MediaBinaries> {
  const env = process.env;
  const search = toolPath(env);
  const key = JSON.stringify([search, env.FFMPEG_PATH, env.FFPROBE_PATH]);
  if (cachedBinaryPaths?.key === key) return cachedBinaryPaths.paths;
  const windows = process.platform === 'win32';
  const ext = windows ? '.exe' : '';
  const standardDirs = windows ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  const candidates = (name: string, sibling?: string) => [
    ...(import.meta.url.endsWith('.mjs') ? [path.join(REPO_ROOT, 'media', name + ext)] : []),
    sibling,
    ...standardDirs.map(dir => path.join(dir, name)),
    ...pathCandidates([name + ext], search),
  ];
  const ffmpeg = await findExecutable([env.FFMPEG_PATH, ...candidates('ffmpeg')]);
  const sibling = ffmpeg && path.join(path.dirname(ffmpeg), 'ffprobe' + ext);
  const ffprobe = await findExecutable([env.FFPROBE_PATH, ...candidates('ffprobe', sibling)]);
  cachedBinaryPaths = { key, paths: { ffmpeg, ffprobe } };
  return cachedBinaryPaths.paths;
}

export async function getMediaToolStatus(): Promise<MediaToolStatus> {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  return {
    ffmpegAvailable: Boolean(ffmpeg),
    ffprobeAvailable: Boolean(ffprobe),
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
  };
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Number((num / den).toFixed(2));
    }
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function streamDurationSec(s?: { duration?: string; tags?: Record<string, string | undefined> }): number | undefined {
  const n = Number(s?.duration);
  if (n > 0 && Number.isFinite(n)) return n;
  const m = s?.tags && Object.entries(s.tags).find(([k]) => /^duration$/i.test(k))?.[1]?.trim().match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  const d = m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
  return d > 0 && Number.isFinite(d) ? d : undefined;
}

export function parsePacketEnd(csv: string, off = 0): number | undefined {
  const p = (v?: string) => { const t = v?.trim(); return t && Number.isFinite(+t) ? +t : undefined; };
  let m = -Infinity;
  for (const l of csv.split(/\r?\n/)) {
    const [a, b, c] = l.split(','), x = p(a) ?? p(b), d = p(c), e = x !== undefined ? x + (d && d > 0 ? d : 0) : -Infinity;
    if (e > m) m = e;
  }
  const r = m - off;
  return r > 0 && Number.isFinite(r) ? r : undefined;
}

export async function probeMedia(filePath: string, signal?: AbortSignal, allowedFormats?: string, ignoreCoverArt = false): Promise<MediaProbeResult> {
  const { ffprobe } = await resolveMediaBinaries();
  if (!ffprobe) throw new Error('ffprobe binary not found; set FFPROBE_PATH or install ffmpeg');
  const st = await stat(filePath), ext = path.extname(filePath).toLowerCase();
  const demuxer = allowedFormats === remakeFormats.image ? await stillImageDemuxer(filePath) : undefined;
  if (demuxer && !await hasCompleteStillImage(filePath, demuxer, st.size, signal)) throw new Error('Incomplete or truncated image container');
  const tail = [
    ...(allowedFormats ? ['-protocol_whitelist', 'file', '-format_whitelist', allowedFormats] : []),
    ...(demuxer ? ['-f', demuxer] : []),
    filePath,
  ];
  const opts = { signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 };
  const { stdout } = await execFileAsync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', ...tail], opts);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; start_time?: string };
    streams?: Array<{
      codec_type?: string; codec_name?: string; start_time?: string;
      side_data_list?: { rotation?: number }[]; width?: number; height?: number;
      avg_frame_rate?: string; disposition?: { attached_pic?: number }; r_frame_rate?: string;
      duration?: string; tags?: Record<string, string | undefined>;
    }>;
  };
  const streams = parsed.streams ?? [];
  const v = streams.find(s => s.codec_type === 'video' && (!ignoreCoverArt || s.disposition?.attached_pic !== 1));
  const a = streams.find(s => s.codec_type === 'audio');
  const img = IMAGE_EXTENSIONS.has(ext) || Boolean(demuxer);
  const fs0 = Number(parsed.format?.start_time) || 0;
  const stEnd = async (sel: 'v:0' | 'a:0', s: typeof v, allow: boolean, miss: boolean) => {
    if (!s) return undefined;
    const s0 = Number(s.start_time), rawN = Number(s.duration);
    const n = rawN > 0 && Number.isFinite(rawN) ? rawN : undefined;
    const tag = n ? undefined : streamDurationSec(s);
    let pkt: number | undefined;
    if (allow && !n && ((miss && !tag) || (tag && (s0 || fs0)))) {
      try { pkt = parsePacketEnd((await execFileAsync(ffprobe, ['-v', 'quiet', '-select_streams', sel, '-show_entries', 'packet=pts_time,dts_time,duration_time', '-of', 'csv=p=0', ...tail], opts)).stdout, Number.isFinite(s0) ? s0 : fs0); }
      catch { signal?.throwIfAborted(); }
    }
    const d = n ?? pkt ?? tag;
    return d ? { d, o: n || pkt ? (s0 - fs0) || 0 : 0 } : undefined;
  };
  const vp = await stEnd('v:0', v, !img && v?.disposition?.attached_pic !== 1, true);
  const ap = await stEnd('a:0', a, !img, streams.filter(s => s.codec_type === 'audio').length > 1);
  const raw = Number(parsed.format?.duration) || Math.max(vp ? vp.d + vp.o : 0, ap ? ap.d + ap.o : 0);
  const rot = v?.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation;
  return {
    durationSec: !img && Number.isFinite(raw) ? Number(raw.toFixed(3)) : 0,
    ...(vp ? { videoDurationSec: vp.d, videoStartSec: vp.o } : {}),
    ...(ap ? { audioDurationSec: ap.d, audioStartSec: ap.o } : {}),
    ...(rot && { rotation: rot }),
    width: v?.width ?? 0, height: v?.height ?? 0, hasAudio: Boolean(a), hasVideo: Boolean(v),
    videoCodec: v?.codec_name, audioCodec: a?.codec_name,
    fps: parseFrameRate(v?.avg_frame_rate ?? v?.r_frame_rate), sizeBytes: st.size,
  };
}

async function runFfmpeg(ffmpegBin: string, args: string[], timeout = 300_000, signal?: AbortSignal, cwd?: string): Promise<string> {
  signal?.throwIfAborted();
  try {
    const { stdout } = await execFileAsync(ffmpegBin, args, { cwd, timeout, signal, maxBuffer: 16 * 1024 * 1024 });
    signal?.throwIfAborted();
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const err = error as Error & { stderr?: string };
    const stderrTail = err.stderr ? err.stderr.slice(-1200) : err.message;
    throw new Error(`FFmpeg failed: ${stderrTail}`);
  }
}

export { probeEncoder, videoEncoderArgs };

// Older libass builds cannot wrap CJK text without spaces. Balance the
// lines and prefer a natural pause, without modifying the sidecar SRT.
function wrapCaption(line: string, maxU: number) {
  const cs = Array.from(line), us = cs.map(c => /[\x00-\x7f]/.test(c) ? 0.6 : 1), ls: string[] = [];
  let rem = us.reduce((s, n) => s + n, 0), st = 0;
  while (rem > maxU) {
    const tgt = rem / Math.ceil(rem / maxU);
    let end = st + 1, best = Infinity, used = 0;
    for (let i = st; i < cs.length; i++) {
      used += us[i];
      if (used > maxU) break;
      const nx = cs[i + 1] ?? '';
      const bad = (/[a-zA-Z0-9]/.test(cs[i]) && /[a-zA-Z0-9]/.test(nx)) || /^[，。！？、：；”’）,.!?]/.test(nx) || /[“‘（]/.test(cs[i]);
      const sc = Math.abs(used - tgt) + (bad ? maxU : /[，。！？、：；,.!?\s]/.test(cs[i]) ? -2 : 0);
      if (sc < best) { best = sc; end = i + 1; }
    }
    ls.push(cs.slice(st, end).join('').trim());
    while (st < end) rem -= us[st++];
  }
  return [...ls, cs.slice(st).join('').trim()].join('\n');
}

const SRT_TIMING = /^(\d+:\d\d:\d\d[,.]\d+)\s*-->\s*(\d+:\d\d:\d\d[,.]\d+)/;
const millis = (st: string) => { const [h, m, s] = st.replace(',', '.').split(':').map(Number); return Math.round((h * 3600 + m * 60 + s) * 1000); };
const srtBlocks = (srt: string) => srt.trim().replace(/\r\n?/g, '\n').split(/\n(?:[ \t]*\n)+/).map(b => {
  const lines = b.trim().split('\n'), index = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
  return { lines, index, timing: lines[index]?.trim().match(SRT_TIMING) };
});

function limitSrtToVideo(srt: string, dur: number): string {
  const lim = Math.floor(dur * 1000);
  if (!Number.isSafeInteger(lim) || lim <= 0) throw new Error('Cannot determine video duration for subtitles');
  return srtBlocks(srt).flatMap(({ lines, index, timing }) => {
    if (timing) {
      if (millis(timing[1]) >= lim) return [];
      if (millis(timing[2]) > lim) lines[index] = lines[index].replace(timing[2], formatSrtTimestamp(lim / 1000));
    }
    return [lines.join('\n')];
  }).join('\n\n');
}

function captionCues(srt: string, maxU: number, src?: SubtitleCue[]) {
  return srtBlocks(srt).map(({ lines, index, timing }) => {
    const text = lines.slice(index + 1).map(l => wrapCaption(l.replace(/<\/?(?:i|b|u|font)\b[^>]*>/gi, '').trim(), maxU)).join('\n').trim();
    if (!timing || !text) throw new Error('Invalid SRT subtitle cue');
    const start = millis(timing[1]), end = millis(timing[2]);
    if (!Number.isSafeInteger(end) || end <= start) throw new Error('Invalid SRT subtitle time');
    return { start, end, text, style: src?.[Number(lines[0]) - 1]?.style };
  });
}

function subtitleTimeline(cues: ReturnType<typeof captionCues>) {
  const ts = [...new Set([0, ...cues.flatMap(c => [c.start, c.end])])].sort((a, b) => a - b), ids = new Map<string, number>();
  const fs = ts.map((t, i) => {
    const k = JSON.stringify(cues.filter(c => c.start <= t && t < c.end).map(({ text, style }) => ({ text, style })));
    if (!ids.has(k)) ids.set(k, ids.size);
    return `file caption-${ids.get(k)}.png\noption framerate 1000\n${i + 1 < ts.length ? 'duration ' + (ts[i + 1] - t) / 1000 + '\n' : ''}`;
  });
  return { frames: [...ids.keys()].map(k => JSON.parse(k)), concat: fs.join('') };
}

async function burnSubtitleVideo(
  ffmpeg: string, dir: string, input: string, output: string, srt: string,
  w: number, h: number, vArgs: string[], signal?: AbortSignal, src?: SubtitleCue[],
) {
  const flt = await runFfmpeg(ffmpeg, ['-hide_banner', '-filters'], 15_000, signal);
  const size = Math.max(14, Math.round(Math.min(w, h) * 0.055));
  const cues = captionCues(srt, Math.max(1, Math.floor(w * 0.85 / size)), src?.filter(c => c.text?.trim()));
  const args = ['-y', '-i', input];
  const font = process.platform === 'darwin' ? 'PingFang SC' : process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
  const la = /\bsubtitles\s+V->V/.test(flt);
  if (la && cues.some(c => c.style)) {
    await writeFile(path.join(dir, 'editor.ass'), editorAss(cues, w, h, size, font));
    args.push('-vf', 'subtitles=filename=editor.ass', '-map', '0:v:0');
  } else if (la) {
    await writeFile(path.join(dir, 'burn.srt'), cues.map(({ start, end, text }, i) => `${i + 1}\n${formatSrtTimestamp(start / 1000)} --> ${formatSrtTimestamp(end / 1000)}\n${text}\n`).join('\n'));
    const sty = `FontName=${font},FontSize=${(size * 1.3 * 288 / h).toFixed(2)},Bold=1,Alignment=2,MarginV=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=${(size * 0.055 * 288 / h).toFixed(2)},Shadow=0`;
    args.push('-vf', `subtitles=filename=burn.srt:force_style='${sty}'`, '-map', '0:v:0');
  } else if (process.platform === 'darwin') {
    const { frames, concat } = subtitleTimeline(cues);
    await Promise.all([
      writeFile(path.join(dir, 'captions.json'), JSON.stringify({ width: w, height: h, size, frames, arm64: process.arch === 'arm64' })),
      writeFile(path.join(dir, 'captions.txt'), concat),
    ]);
    await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renderCaptions], { cwd: dir, timeout: 60_000, signal });
    args.push('-f', 'concat', '-safe', '0', '-i', 'captions.txt', '-filter_complex', '[0:v][1:v]overlay=x=0:y=H*0.92-h:eof_action=pass[v]', '-map', '[v]');
  } else throw new Error('Burning subtitles requires FFmpeg with the libass subtitles filter.');
  await runFfmpeg(ffmpeg, [...args, '-map', '0:a?', '-c:a', 'copy', ...vArgs, '-pix_fmt', 'yuv420p', output], 300_000, signal, dir);
}

function resolveFilterPreset(preset?: string): string | null {
  switch (preset) {
    case 'noir':
      return 'hue=s=0,eq=contrast=1.15';
    case 'cinema':
      return 'eq=contrast=1.08:saturation=0.92';
    case 'warm':
      return 'colorbalance=rs=.08:gs=.02:bs=-.08';
    case 'cool':
      return 'colorbalance=rs=-.08:gs=.02:bs=.10';
    case 'vivid':
      return 'eq=contrast=1.08:saturation=1.28';
    default:
      return null;
  }
}

function clipVf(clip: StitchClipInput, w: number, h: number, fps: number, spd: number, fr?: number): string {
  const parts = [
    ...(spd !== 1 ? [`setpts=PTS/${spd.toFixed(4)}`] : []),
    `fps=${fps}${fr ? ':start_time=0' : ''}`,
    ...(fr ? ['tpad=stop_mode=clone:stop=-1', `trim=end_frame=${fr}`] : []),
    `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`,
  ];
  const pr = resolveFilterPreset(clip.filterPreset);
  if (pr) parts.push(pr);
  const eq = [
    clip.brightness !== undefined && Number.isFinite(clip.brightness) && clip.brightness !== 0 ? `brightness=${Math.max(-1, Math.min(1, clip.brightness)).toFixed(3)}` : '',
    clip.contrast !== undefined && Number.isFinite(clip.contrast) && clip.contrast !== 1 ? `contrast=${Math.max(0, Math.min(3, clip.contrast)).toFixed(3)}` : '',
    clip.saturation !== undefined && Number.isFinite(clip.saturation) && clip.saturation !== 1 ? `saturation=${Math.max(0, Math.min(3, clip.saturation)).toFixed(3)}` : '',
  ].filter(Boolean);
  if (eq.length) parts.push(`eq=${eq.join(':')}`);
  return [...parts, 'format=yuv420p'].join(',');
}

const aacArgs = ['-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2'];

export async function stitchClips(options: StitchOptions): Promise<StitchResult> {
  options.signal?.throwIfAborted();
  if (!options.clips || !options.clips.length) throw new Error('stitchClips requires at least one input clip');
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  const enc = (a: string[]) => runFfmpeg(ffmpeg, a, undefined, options.signal);
  const w = options.width ?? 1080, h = options.height ?? 1920, fps = options.fps ?? 24, keepA = options.keepClipAudio ?? true;
  const trs = options.clips.map((c, i) => i > 0 ? incomingTransition(c.transitionIn) : undefined);
  const hasTr = trs.some(Boolean);
  const fadeOut = (i: number, sec: number) => {
    if (i + 1 >= options.clips.length || !(options.smoothClipAudio || trs[i + 1])) return '';
    const f = Math.min(0.008, sec / 4);
    return f > 0 ? `afade=t=out:st=${(sec - f).toFixed(6)}:d=${f.toFixed(6)}` : '';
  };
  const vArgs = await videoEncoderArgs(ffmpeg, w, h, fps);
  await mkdir(path.dirname(options.outputPath), { recursive: true });
  const tmp = await mkdtemp(path.join(path.dirname(options.outputPath), '.opentv-stitch-'));
  const staged = path.join(tmp, 'final.mp4'), srtPath = path.join(tmp, 'subtitles.srt');
  let keepBk = false;
  try {
    const segs: string[] = [], st = { f: fps, t: 0 };
    for (let i = 0; i < options.clips.length; i++) {
      options.signal?.throwIfAborted();
      options.onProgress?.(30 + Math.floor(45 * i / options.clips.length));
      const clip = options.clips[i], abs = path.resolve(clip.path), seg = path.join(tmp, `seg-${String(i).padStart(3, '0')}.mp4`);
      if (IMAGE_EXTENSIONS.has(path.extname(abs).toLowerCase())) {
        const d = String(Math.max(0.5, clip.durationSec ?? 3));
        await enc(['-y', '-loop', '1', '-t', d, '-i', abs, '-f', 'lavfi', '-t', d, '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-vf', clipVf(clip, w, h, fps, 1), ...vArgs, '-pix_fmt', 'yuv420p', ...aacArgs, '-shortest', seg]);
        segs.push(seg); continue;
      }
      const p = options.sourceProbes?.get(abs) ?? await probeMedia(abs, options.signal);
      if (!p.hasVideo) throw new Error(`Input clip has no video stream: ${abs}`);
      const spd = clip.speed !== undefined && Number.isFinite(clip.speed) ? Math.max(0.5, Math.min(2, clip.speed)) : 1;
      const args = ['-y'];
      if (clip.trimStartSec && clip.trimStartSec > 0) args.push('-ss', String(clip.trimStartSec));
      const trimSrc = clip.trimEndSec !== undefined && clip.trimEndSec > 0 ? Math.max(0.2, clip.trimEndSec - (clip.trimStartSec ?? 0)) : undefined;
      if (trimSrc !== undefined) args.push('-t', String(trimSrc));
      args.push('-i', abs);
      const req = trimSrc !== undefined ? trimSrc / spd : clip.durationSec && clip.durationSec > 0 ? clip.durationSec : undefined;
      const useOrig = keepA && p.hasAudio && clip.muted !== true;
      const [, sec, fr] = clipSpan(clip, p, keepA, hasTr, i + 1 < options.clips.length, st) ?? [0, 0, undefined];
      if (!useOrig) args.push('-f', 'lavfi', '-t', String(fr ? sec : Math.max(0.5, req ?? (p.durationSec || 5) / spd)), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      if (trimSrc === undefined && !fr && req !== undefined) args.push('-t', String(req));
      args.push('-vf', clipVf(clip, w, h, fps, spd, fr));
      if (useOrig) {
        const af = ['aresample=async=1:first_pts=0'];
        if (spd !== 1) af.push(`atempo=${spd.toFixed(4)}`);
        if ((clip.volume ?? 1) !== 1) af.push(`volume=${Math.max(0, clip.volume ?? 1)}`);
        if (i > 0 && (options.smoothClipAudio || trs[i])) { const f = Math.min(0.008, sec / 4); if (f > 0) af.push(`afade=t=in:d=${f.toFixed(6)}`); }
        const fo = hasTr ? '' : fadeOut(i, sec);
        if (fo) af.push(fo);
        af.push(`apad=whole_dur=${sec.toFixed(6)}`);
        if (fr) af.push(`atrim=duration=${sec.toFixed(6)}`);
        args.push('-af', af.join(','), '-map', '0:v:0', '-map', '0:a:0');
      } else { args.push('-map', '0:v:0', '-map', '1:a:0'); if (!fr) args.push('-shortest'); }
      await enc([...args, ...vArgs, '-pix_fmt', 'yuv420p', ...aacArgs, seg]);
      segs.push(seg);
    }
    options.onProgress?.(75);
    const stitched = path.join(tmp, 'stitched-video.mp4');
    let xOk = false;
    if (hasTr) {
      try {
        const xa = ['-y'], steps: string[] = [], vs: string[] = [], as: string[] = [], durs: number[] = [];
        for (const f of segs) { xa.push('-i', f); const p = await probeMedia(f, options.signal); durs.push(p.videoDurationSec ?? p.durationSec); }
        const cuts = trs.map((ty, i) => ty ? transitionDurationSec(durs[i - 1], durs[i], options.clips[i].transitionDurationSec) : 0);
        for (const [i, sec] of durs.entries()) {
          let v = `[${i}:v]`;
          if (cuts[i + 1]) {
            steps.push(`${v}split[base${i}][tail${i}]`, `[tail${i}]trim=start_frame=${Math.max(0, Math.round(sec * fps) - 1)},setpts=PTS-STARTPTS[still${i}]`);
            v = `[base${i}]`;
          }
          const ty = trs[i], cd = cuts[i];
          if (cd) {
            const ef = ty === 'fade' ? 'fadeblack' : ty === 'dissolve' ? 'fade' : ty;
            steps.push(`[still${i - 1}]fps=${fps},tpad=stop_mode=clone:stop=${Math.ceil(cd * fps)}[hold${i}]`, `${v}fps=${fps}[incoming${i}]`, `[hold${i}][incoming${i}]xfade=transition=${ef}:duration=${cd.toFixed(6)}:offset=0[v${i}]`);
            v = `[v${i}]`;
          }
          vs.push(v);
          const fo = fadeOut(i, sec);
          steps.push(`[${i}:a]apad,atrim=duration=${sec.toFixed(6)},asetpts=PTS-STARTPTS${fo ? ',' + fo : ''}[a${i}]`);
          as.push(`[a${i}]`);
        }
        steps.push(`${vs.join('')}concat=n=${vs.length}:v=1:a=0[vout]`, `${as.join('')}concat=n=${as.length}:v=0:a=1[aout]`);
        await enc([...xa, '-filter_complex', steps.join(';'), '-map', '[vout]', '-map', '[aout]', ...vArgs, '-pix_fmt', 'yuv420p', ...aacArgs, '-movflags', '+faststart', stitched]);
        xOk = true;
      } catch { options.signal?.throwIfAborted(); }
    }
    if (!xOk) {
      const lp = path.join(tmp, 'concat.txt');
      await writeFile(lp, segs.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
      await enc(['-y', '-f', 'concat', '-safe', '0', '-i', lp, '-c', 'copy', '-movflags', '+faststart', stitched]);
    }
    const tracks = (options.audioTracks ?? []).filter(a => a.muted !== true && existsSync(a.path));
    const hasAud = tracks.length > 0;
    const reqSrt = options.subtitlesSrt?.trim() || (options.subtitles?.length ? buildSrtFromCues(options.subtitles) : '');
    const sp = reqSrt || hasAud ? await probeMedia(stitched, options.signal) : undefined;
    const resSrt = reqSrt && sp ? limitSrtToVideo(reqSrt, sp.videoDurationSec ?? sp.durationSec) : '';
    let cur = stitched, srtOut: string | undefined;
    if (hasAud) {
      const mix = path.join(tmp, 'mixed.mp4'), tot = Math.max(1, sp?.durationSec || 5), ma = ['-y', '-i', stitched], ps: string[] = [], mi = ['[0:a]'];
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i], ii = i + 1, lbl = `[a${ii}]`;
        if (t.loop) ma.push('-stream_loop', '-1');
        ma.push('-i', path.resolve(t.path));
        const ch = ['aformat=sample_rates=44100:channel_layouts=stereo'];
        const hs = t.trimStartSec !== undefined && t.trimStartSec > 0, hd = t.durationSec !== undefined && t.durationSec > 0;
        if (hs || hd) ch.push(`atrim=${[hs ? `start=${t.trimStartSec}` : '', hd ? `duration=${t.durationSec}` : ''].filter(Boolean).join(':')},asetpts=PTS-STARTPTS`);
        ch.push(`volume=${t.volume ?? (t.role === 'bgm' ? 0.25 : 1)}`);
        const dMs = Math.max(0, Math.round((t.startSec ?? 0) * 1000));
        if (dMs > 0) ch.push(`adelay=${dMs}|${dMs}`);
        if (t.loop) ch.push(`atrim=0:${tot}`);
        ps.push(`[${ii}:a]${ch.join(',')}${lbl}`);
        mi.push(lbl);
      }
      ps.push(`${mi.join('')}amix=inputs=${mi.length}:duration=first:dropout_transition=2:normalize=0,atrim=end=${sp?.videoDurationSec ?? tot}[aout]`);
      await enc([...ma, '-filter_complex', ps.join(';'), '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', ...aacArgs, '-movflags', '+faststart', mix]);
      cur = mix;
    }
    options.signal?.throwIfAborted();
    options.onProgress?.(85);
    if (resSrt) {
      await writeFile(srtPath, resSrt, 'utf8');
      const sc = options.outputPath.replace(/\.mp4$/i, '.srt');
      if (sc !== options.outputPath) srtOut = sc;
      const sub = path.join(tmp, 'subtitled.mp4');
      if (options.burnSubtitles) {
        await burnSubtitleVideo(ffmpeg, tmp, cur, sub, resSrt, w, h, vArgs, options.signal, options.subtitlesSrt?.trim() ? undefined : options.subtitles);
        cur = sub;
      } else {
        try {
          await enc(['-y', '-i', cur, '-i', srtPath, '-map', '0:v:0', '-map', '0:a:0', '-map', '1:0', '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=zho', '-movflags', '+faststart', sub]);
          cur = sub;
        } catch { options.signal?.throwIfAborted(); }
      }
    }
    options.signal?.throwIfAborted();
    options.onProgress?.(95);
    await enc(['-y', '-i', cur, '-map', '0', '-c', 'copy', ...await sidecarMetadata(srtOut ? srtPath : undefined), staged]);
    const fp = await probeMedia(staged, options.signal);
    keepBk = await publishStitch(staged, options.outputPath, srtOut ? srtPath : undefined, ffprobe, options.signal, ffmpeg, s => { fp.sizeBytes = s; }) === 'keep-staging';
    return { outputPath: options.outputPath, ...(srtOut ? { srtPath: srtOut } : {}), durationSec: fp.durationSec, width: fp.width || w, height: fp.height || h, sizeBytes: fp.sizeBytes ?? 0, hasAudio: fp.hasAudio };
  } catch (e) {
    keepBk = e instanceof SubtitleRestoreError;
    throw e;
  } finally {
    if (!keepBk) await rm(tmp, { recursive: true, force: true });
  }
}

export async function alignSequentialAudioTracks(
  clips: StitchClipInput[],
  tracks: StitchAudioInput[],
  signal?: AbortSignal,
  options?: { keepClipAudio?: boolean; fps?: number },
): Promise<StitchAudioInput[]> {
  if (!tracks.length) return [];
  const keep = options?.keepClipAudio ?? true, st = { f: optFps(options), t: 0 };
  const hasTr = clips.some((c, i) => i > 0 && Boolean(incomingTransition(c.transitionIn)));
  const starts: number[] = [];
  let cursor = 0, endPic = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    signal?.throwIfAborted();
    const s = Number(cursor.toFixed(3));
    starts.push(s);
    let vDur: number, adv: number;
    if (IMAGE_EXTENSIONS.has(path.extname(c.path).toLowerCase())) {
      vDur = adv = Math.max(0.5, c.durationSec && c.durationSec > 0 ? c.durationSec : 3);
    } else {
      let p: MediaProbeResult | undefined;
      try { p = await ffmpegMedia.probeMedia(c.path, signal); }
      catch { signal?.throwIfAborted(); }
      [vDur, adv] = clipSpan(c, p, keep, hasTr, i + 1 < clips.length, st) ?? [5, 5];
    }
    endPic = s + vDur;
    cursor += adv;
  }
  const durs = new Map<number, number>();
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (t.startSec !== undefined || t.role === 'bgm' || t.role === 'sfx') continue;
    signal?.throwIfAborted();
    let d = 3;
    try { const p = await ffmpegMedia.probeMedia(t.path, signal); if (p.durationSec > 0) d = p.durationSec; }
    catch { signal?.throwIfAborted(); }
    durs.set(i, d);
  }
  return planSequentialAudioTimings(starts, clips.length ? Number(endPic.toFixed(3)) : 0, tracks, durs);
}

function ensureEvenDimension(n: number): number {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function padShotIndex(idx: number): string {
  return String(idx + 1).padStart(2, '0');
}

export interface DetectedRemakeShot {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface DetectRemakeShotsResult {
  aspectRatio: '9:16' | '16:9' | '1:1';
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  shots: DetectedRemakeShot[];
  /** Scene-change estimates, before synthetic splits and the shot cap. */
  sceneCutsSec: number[];
}

// Reject playlists, concat scripts and network protocols before any untrusted
// file is passed to a decoder. FFprobe sniffs contents independently of the suffix.
export const remakeFormats = {
  image: 'png_pipe,jpeg_pipe,webp_pipe',
  video: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
  audio: 'mp3,wav,ogg,aac,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
};

export async function probeRemakeInput(file: string, kind: keyof typeof remakeFormats) {
  const probe = await probeMedia(file, undefined, remakeFormats[kind]);
  if (kind === 'audio' ? !probe.hasAudio : !probe.hasVideo || !probe.width || !probe.height ||
      probe.width * probe.height > 50_000_000) throw new Error('Invalid media stream');
  if (kind !== 'image' && probe.durationSec <= 0) throw new Error('Invalid media duration');
  return probe;
}

export async function convertRemakePortrait(input: string, output: string) {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  await probeRemakeInput(input, 'image');
  const demuxer = await stillImageDemuxer(input);
  await writePortrait(input, output, demuxer, (file, staged) => execFileAsync(ffmpeg, [
    '-v', 'level+error', '-xerror', '-abort_on', 'empty_output_stream', '-err_detect', 'explode',
    '-protocol_whitelist', 'file', '-format_whitelist', remakeFormats.image,
    ...(demuxer ? ['-f', demuxer] : []),
    '-i', file, '-frames:v', '1', staged,
  ], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }));
}

export async function trimRemakeSource(input: string, output: string, start: number, duration: number) {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  const probe = await probeRemakeInput(input, 'video');
  await runFfmpeg(ffmpeg, [
    '-y', '-ss', String(start), '-i', input, '-t', String(duration), '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    ...await videoEncoderArgs(ffmpeg, probe.width, probe.height, 24),
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', output,
  ]);
}

export async function detectRemakeShots(
  videoPath: string,
  opts?: { maxDurationSec?: number; maxShots?: number },
): Promise<DetectRemakeShotsResult> {
  const absVideo = path.resolve(videoPath);
  const probe = await probeMedia(absVideo);
  if (!probe.hasVideo) {
    throw new Error(`Input file has no video stream: ${absVideo}`);
  }

  const maxDurationSec = Math.max(0.5, Math.min(300, opts?.maxDurationSec ?? 180));
  const maxShots = Math.max(1, Math.min(60, Math.floor(opts?.maxShots ?? 30)));
  const effectiveDur = Number(Math.min(probe.durationSec, maxDurationSec).toFixed(3));
  if (effectiveDur < 0.5) throw new Error('Reference video too short');

  const width = probe.width || 720;
  const height = probe.height || 1280;
  const aspectRatio: '9:16' | '16:9' | '1:1' =
    height > width * 1.15 ? '9:16' : width > height * 1.15 ? '16:9' : '1:1';

  const { ffmpeg } = await resolveMediaBinaries();
  const cutPoints: number[] = [];

  if (ffmpeg) {
    try {
      const { stderr } = await execFileAsync(
        ffmpeg,
        [
          '-hide_banner',
          '-t',
          String(effectiveDur),
          '-i',
          absVideo,
          '-vf',
          "scale=320:-2,select='gt(scene,0.32)',showinfo",
          '-f',
          'null',
          '-',
        ],
        { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      );
      const regex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(stderr)) !== null) {
        const ts = Number.parseFloat(match[1]);
        if (Number.isFinite(ts) && ts >= 1.2 && ts <= effectiveDur - 1.2) {
          cutPoints.push(Number(ts.toFixed(3)));
        }
      }
    } catch {
      // Fall through cleanly to even-interval split if scene detection errors.
    }
  }

  cutPoints.sort((a, b) => a - b);
  const dedupedCuts: number[] = [];
  for (const ts of cutPoints) {
    const prev = dedupedCuts.length > 0 ? dedupedCuts[dedupedCuts.length - 1] : 0;
    if (ts - prev >= 1.2) {
      dedupedCuts.push(ts);
    }
  }

  // Keep cuts when possible. At the shot cap, even spacing minimizes the
  // longest required loop (e.g. 180s cannot fit in 30 shots of 5.5s).
  const boundaries = [0, ...dedupedCuts, effectiveDur];
  const ends: number[] = [];
  const split = (start: number, end: number, count: number) => {
    for (let i = 1; i <= count; i++) {
      ends.push(Number((start + (end - start) * i / count).toFixed(3)));
    }
  };
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1];
    const end = boundaries[i];
    const lengthMs = Math.round((end - start) * 1000);
    split(start, end, Math.ceil(lengthMs / 5500));
  }
  if (ends.length > maxShots) {
    ends.length = 0;
    split(0, effectiveDur, maxShots);
  }
  const shots: DetectedRemakeShot[] = ends.map((endSec, index) => {
    const startSec = ends[index - 1] ?? 0;
    return { index, startSec, endSec, durationSec: Number((endSec - startSec).toFixed(3)) };
  });

  return {
    aspectRatio,
    width,
    height,
    durationSec: effectiveDur,
    hasAudio: probe.hasAudio,
    sceneCutsSec: dedupedCuts,
    shots,
  };
}

export interface ExtractedRemakeShotAsset {
  index: number;
  framePath: string;
  clipPath: string;
  audioPath: string | null;
}

export async function extractShotAssets(
  videoPath: string,
  shots: Array<{ index: number; startSec: number; endSec: number }>,
  outDir: string,
  hasAudio: boolean,
): Promise<{
  fullAudioPath: string | null;
  shots: ExtractedRemakeShotAsset[];
}> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const absVideo = path.resolve(videoPath);
  const absOutDir = path.resolve(outDir);
  await mkdir(absOutDir, { recursive: true });

  const totalEndSec =
    shots.length > 0 ? Math.max(...shots.map((s) => s.endSec)) : 10;

  let fullAudioPath: string | null = null;
  if (hasAudio) {
    const dur = String(Number(totalEndSec.toFixed(3)));
    for (const [ext, codec] of [['mp3', ['-c:a', 'libmp3lame', '-q:a', '4']], ['m4a', ['-c:a', 'aac', '-b:a', '160k']]] as const) {
      const out = path.join(absOutDir, `full-audio.${ext}`);
      try {
        await runFfmpeg(ffmpeg, ['-y', '-i', absVideo, '-t', dur, '-vn', ...codec, out]);
        if (existsSync(out)) { fullAudioPath = out; break; }
      } catch { /* fallback below */ }
    }
  }

  const dims = await probeMedia(absVideo);
  const enc = await videoEncoderArgs(ffmpeg, dims.width, dims.height, dims.fps ?? 24);
  const shotsOut: ExtractedRemakeShotAsset[] = [];
  for (const s of shots) {
    const tag = padShotIndex(s.index), d = Math.max(0.4, Number((s.endSec - s.startSec).toFixed(3)));
    const mid = Number((s.startSec + d * 0.5).toFixed(3)), st0 = String(Math.max(0, s.startSec));
    const fp = path.join(absOutDir, `orig-shot-${tag}.jpg`), cp = path.join(absOutDir, `orig-clip-${tag}.mp4`);
    const grab = (t: string) => runFfmpeg(ffmpeg, ['-y', '-ss', t, '-i', absVideo, '-frames:v', '1', '-q:v', '3', '-vf', "scale='min(1080,iw)':-2", fp]);
    try { await grab(String(mid)); } catch { /* retry at start */ }
    if (!existsSync(fp)) await grab(st0);
    const args = ['-y', '-ss', st0, '-i', absVideo, '-t', String(d), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', ...enc, '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2'] : ['-an']), cp];
    await runFfmpeg(ffmpeg, args);
    let ap: string | null = null;
    if (hasAudio) {
      const mp3 = path.join(absOutDir, `orig-audio-${tag}.mp3`);
      try {
        await runFfmpeg(ffmpeg, ['-y', '-ss', st0, '-i', absVideo, '-t', String(d), '-vn', '-c:a', 'libmp3lame', '-q:a', '4', mp3]);
        if (existsSync(mp3)) ap = mp3;
      } catch { ap = null; }
    }
    shotsOut.push({ index: s.index, framePath: fp, clipPath: cp, audioPath: ap });
  }
  return { fullAudioPath, shots: shotsOut };
}

export async function renderStillKenBurnsClip(
  imagePath: string,
  durationSec: number,
  outPath: string,
  opts?: { width?: number; height?: number; fps?: number },
): Promise<string> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const absImg = path.resolve(imagePath);
  const absOut = path.resolve(outPath);
  await mkdir(path.dirname(absOut), { recursive: true });

  const w = ensureEvenDimension(opts?.width ?? 720), h = ensureEvenDimension(opts?.height ?? 1280);
  const fps = Math.max(12, Math.min(60, Math.round(opts?.fps ?? 24))), d = String(Math.max(1, Number(durationSec.toFixed(3))));
  const n = Math.max(fps, Math.round(Number(d) * fps)), enc = await videoEncoderArgs(ffmpeg, w, h, fps);
  const run = (vf: string) => runFfmpeg(ffmpeg, ['-y', '-loop', '1', '-t', d, '-i', absImg, '-f', 'lavfi', '-t', d, '-i',
    'anullsrc=channel_layout=stereo:sample_rate=44100', '-vf', vf, '-map', '0:v:0', '-map', '1:a:0', ...enc,
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-shortest', '-movflags', '+faststart', absOut]);
  try {
    await run(`scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},zoompan=z='min(1.08,1+0.08*on/${n})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${w}x${h}:fps=${fps},setsar=1,format=yuv420p`);
  } catch {
    await run(`scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`);
  }
  return absOut;
}

// Pin known stills to single-file demuxers. Auto-probing can choose image2
// (and interpret literal %d filenames as sequences), even for ordinary JPEGs.
export async function stillImageDemuxer(file: string): Promise<StillImageDemuxer | undefined> {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead >= 3 && header.readUIntBE(0, 3) === 0xffd8ff) return 'jpeg_pipe';
    if (bytesRead >= 4 && header.readUInt32BE() === 0x89504e47) return 'png_pipe';
    if (bytesRead >= 2 && header.toString('latin1', 0, 2) === 'BM') return 'bmp_pipe';
    if (bytesRead >= 6 && /^GIF8[79]a$/.test(header.toString('latin1', 0, 6))) return 'gif';
    if (bytesRead >= 12 && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8) === 'WEBP') return 'webp_pipe';
  } finally {
    await handle.close();
  }
}

/** Read one local visual stream only. Never follow a playlist disguised as media. */
export async function extractVideoPosterFrame(
  videoPath: string,
  outputPath: string,
  signal?: AbortSignal,
  size = 640,
): Promise<boolean> {
  try {
    const { ffmpeg } = await resolveMediaBinaries();
    if (!ffmpeg || !existsSync(videoPath)) return false;
    const demuxer = await stillImageDemuxer(videoPath);
    await mkdir(path.dirname(outputPath), { recursive: true });
    await execFileAsync(ffmpeg, [
      '-v', 'error', '-nostdin', '-y', '-threads', '1', '-filter_threads', '1',
      '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,png_pipe,jpeg_pipe,bmp_pipe,gif,webp_pipe',
      ...(demuxer ? ['-f', demuxer] : []),
      '-i', videoPath, '-map', '0:v:0', '-frames:v', '1',
      '-vf', `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease`,
      '-threads', '1', '-q:v', '3', '-update', '1', outputPath,
    ], { signal, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
    const info = await stat(outputPath);
    return info.isFile() && info.size > 0;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export { validateMp4Buffer, validateMp4File } from './validate-mp4.ts';

export async function transcodeVideoBufferToMp4(
  inputBuffer: Buffer,
  inputExt = '.webm',
  signal?: AbortSignal,
): Promise<Buffer | null> {
  let tmpDir: string | undefined;
  try {
    const { ffmpeg } = await resolveMediaBinaries();
    if (!ffmpeg) throw new Error('FFmpeg unavailable');
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-transcode-'));
    const safeExt = inputExt.startsWith('.') ? inputExt : `.${inputExt}`;
    const inPath = path.join(tmpDir, `input${safeExt}`);
    const outPath = path.join(tmpDir, 'output.mp4');
    await writeFile(inPath, inputBuffer);
    // Keep FFmpeg-only installs working. Dimensions are a bitrate hint for
    // OpenH264; the filter uses the actual frame after automatic rotation.
    const source = await probeMedia(inPath, signal).catch(() => null);
    signal?.throwIfAborted();
    const width = Math.max(1280, source?.width || 0);
    const height = source?.width && source.height ? Math.ceil(width * source.height / source.width) : 720;
    const encoder = await videoEncoderArgs(ffmpeg, width, height, 24);
    await execFileAsync(
      ffmpeg,
      [
        '-y', '-abort_on', 'empty_output', '-i', inPath,
        '-vf',
        "scale='if(lt(iw,1280),1280,trunc(iw/2)*2)':'if(lt(iw,1280),trunc(ih*1280/iw/2)*2,trunc(ih/2)*2)':flags=lanczos,setsar=1,fps=24,format=yuv420p",
        ...encoder,
        '-movflags', '+faststart', '-an', outPath,
      ],
      { signal, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const output = await readFile(outPath);
    if (!output.length) throw new Error('Empty MP4');
    return output;
  } catch (error) {
    signal?.throwIfAborted();
    // Avoid logging FFmpeg stderr, which can include paths and media metadata.
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    console.warn(`MP4 conversion failed (code ${code}). Keeping the original upload.`);
    return null;
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const ffmpegMedia = {
  resolveMediaBinaries,
  getMediaToolStatus,
  probeMedia,
  extractVideoPosterFrame,
  transcodeVideoBufferToMp4,
  stitchClips,
  alignSequentialAudioTracks,
  buildSrtFromCues,
  buildSrtFromShots,
  detectRemakeShots,
  extractShotAssets,
  renderStillKenBurnsClip,
};
