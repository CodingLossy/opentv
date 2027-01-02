import { connectedImageAssets, getOrderedIncomingEntries } from './node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, EditorTimelineState, ScriptShot } from './types.ts';

function visualPath(path: string) {
  return typeof path === 'string' && Boolean(path.trim()) &&
    !/\.(?:mp3|wav|aac|m4a|ogg|oga|flac|opus|wma|aiff)(?:[?#].*)?$/i.test(path.trim());
}

function visualAssets(refs: AssetRef[] | undefined, kind: 'image' | 'video') {
  return (refs ?? []).filter(a => a.kind === kind && visualPath(a.relativePath));
}

export function compareCanvasPosition(a: CanvasNode, b: CanvasNode) {
  const dy = a.position.y - b.position.y;
  return Math.abs(dy) > 20 ? dy : a.position.x - b.position.x;
}

export function matchStitchAssets(
  nodes: CanvasNode[], paths: string[], track: 'visual' | 'audio', omittedAudio?: ReadonlySet<string>,
) {
  type M = Map<string, Map<string, { node: CanvasNode; asset: AssetRef }>>;
  const o: M = new Map(), inp: M = new Map(), om: M = new Map();
  for (const n of nodes) {
    const k = n.type === 'editor' ? 'video' : n.type;
    if (track === 'audio' ? k !== 'audio' : k !== 'video' && k !== 'image') continue;
    for (const [list, cand] of [[n.data.outputAssets, o], [n.data.inputAssets, inp]] as const) {
      const bp = omittedAudio?.has(n.id) ? om : cand;
      for (const a of list ?? []) {
        if (a.kind !== k || !a.relativePath) continue;
        const m = bp.get(a.relativePath) ?? new Map();
        if (!m.has(n.id)) m.set(n.id, { node: n, asset: a });
        bp.set(a.relativePath, m);
      }
    }
  }
  return paths.map(p => {
    const ms = o.get(p) ?? inp.get(p) ?? om.get(p), m = ms?.values().next().value;
    if (m && ms && ms.size > 1) ms.delete(m.node.id);
    return { path: p, node: m?.node, asset: m?.asset };
  });
}

function matchPanels(
  edges: CanvasDocument['edges'], clips: (CanvasNode | undefined)[], slots: (ScriptShot | undefined)[],
  cands: ScriptShot[], byId: Map<string, CanvasNode>,
) {
  const pn = new Map<string, Set<ScriptShot>>(), lk = new Map<string, Set<ScriptShot>>(), tg = new Map<ScriptShot, Set<string>>();
  for (const s of cands) {
    const id = s.imageNodeId;
    if (!id || byId.get(id)?.type !== 'image') continue;
    const ow = pn.get(id) ?? new Set(); ow.add(s); pn.set(id, ow);
  }
  for (const { source, target } of edges) {
    const ow = pn.get(source);
    if (!ow) continue;
    const ms = lk.get(target) ?? new Set();
    for (const s of ow) ms.add(s);
    lk.set(target, ms);
  }
  clips.map((c, i) => {
    if (slots[i] || c?.type !== 'video') return;
    const ms = lk.get(c.id);
    for (const s of ms ?? []) { const v = tg.get(s) ?? new Set(); v.add(c.id); tg.set(s, v); }
    return ms?.size === 1 ? ms.values().next().value : undefined;
  }).forEach((s, i) => { if (s && tg.get(s)?.size === 1) slots[i] = s; });
}

function planShotAudio(
  script: ScriptShot[], firstClip: Map<string, number>, slots: (ScriptShot | undefined)[], overflow: ScriptShot[],
) {
  const pos = new Map<ScriptShot, number>(), om = new Set<string>(), ci = new Map<string, number>(), ef = new Map<string, number>(), ov = new Map<string, number>();
  slots.forEach((s, i) => { if (s && !pos.has(s)) pos.set(s, i); });
  for (const [i, s] of script.entries()) {
    const id = s.audioNodeId;
    if (!id) continue;
    om.add(id);
    const p = pos.get(s);
    if (p !== undefined) ci.set(id, p);
    const orig = firstClip.get(s.videoNodeId ?? '') ?? i;
    if (orig < slots.length) ef.set(id, orig);
  }
  for (const id of ci.keys()) om.delete(id);
  for (const s of overflow) {
    const id = s.audioNodeId;
    if (!id) continue;
    om.delete(id);
    if (!ci.has(id) && !ov.has(id)) ov.set(id, ov.size);
  }
  function audioTrack(n?: CanvasNode, a?: AssetRef) {
    const d = n?.data;
    const role = d?.audioTrackKind ?? (a?.role === 'bgm' || d?.mode === 'text-to-music' ? 'bgm' : a?.role === 'sfx' || d?.mode === 'text-to-sfx' ? 'sfx' : 'voiceover');
    return {
      role,
      omitted: role === 'voiceover' && !!n && om.has(n.id),
      clipIndex: n && (role === 'voiceover' ? ci : ef).get(n.id),
      overflowOrder: role === 'voiceover' && n ? ov.get(n.id) : undefined,
    };
  }
  return { audioNodeIdToClipIndex: ci, omittedAudio: om, audioTrack };
}

export interface StitchOrderableAudioTrack {
  role?: 'voiceover' | 'bgm' | 'sfx';
  clipIndex?: number;
  overflowOrder?: number;
  preferredClipIndex?: number;
  fitBeforeClipIndex?: number;
  packBeforeNextClip?: boolean;
  packIfTruncated?: boolean;
  allowEarlierGap?: boolean;
  standalone?: boolean;
  origIndex?: number;
}

// Sequential alignment advances a shared voice cursor. Sort bound shot dialogue by cut,
// defer earlier scripted overflow after the final bound cut in script order, and keep
// standalone narration, music and sound effects in place (recording a preferred slot when
// deferring earlier overflow opens a gap before a later bound cut, packing deferred
// overflow after bound dialogue without consuming the next clip cut, allowing reordered
// overflow to pack when waiting for the next cut would truncate it, letting deferred
// trailing standalone narration use earlier silent gaps, and preserving fallback sfx
// timing via pre-reorder indices).
export function orderStitchAudioTracks<T extends StitchOrderableAudioTrack>(
  tracks: T[],
): Array<T & {
  preferredClipIndex?: number;
  fitBeforeClipIndex?: number;
  packBeforeNextClip?: boolean;
  packIfTruncated?: boolean;
  allowEarlierGap?: boolean;
  standalone?: boolean;
  origIndex?: number;
}> {
  type IT = T & { origIndex?: number };
  type OT = IT & { preferredClipIndex?: number; fitBeforeClipIndex?: number; packBeforeNextClip?: boolean; packIfTruncated?: boolean; allowEarlierGap?: boolean; standalone?: boolean };
  const isV = (t: IT) => t.role !== 'bgm' && t.role !== 'sfx';
  const idx: IT[] = tracks.some(t => t.role === 'sfx') ? tracks.map((t, origIndex) => ({ ...t, origIndex })) : tracks;
  const vs = idx.filter(isV);
  const bd = vs.filter(t => t.clipIndex !== undefined).sort((a, b) => a.clipIndex! - b.clipIndex!);
  const ov = vs.filter(t => t.clipIndex === undefined && t.overflowOrder !== undefined).sort((a, b) => a.overflowOrder! - b.overflowOrder!);
  let nb = 0, lb = -1, mx = -1, mn = Infinity;
  const al = vs.map(t => t.clipIndex !== undefined ? bd[nb++] : t);
  for (let i = al.length - 1; i >= 0; i--) if (al[i].clipIndex !== undefined) { lb = i; break; }
  const ai = new Map(al.map((t, i) => [t, i])), op = ov.map(t => ai.get(t)!);
  const mb = op.map(p => { const r = mx; if (p > mx) mx = p; return r; });
  const ma = Array<number>(op.length);
  for (let k = op.length - 1; k >= 0; k--) { ma[k] = mn; if (op[k] < mn) mn = op[k]; }
  const ro = (mv: ReadonlySet<number>) => new Set(ov.filter((_, k) => mv.has(op[k]) || mb[k] > op[k] || ma[k] < op[k]));
  let out: OT[], no = 0;
  if (lb === -1 || !ov.length) {
    const r = ro(new Set());
    out = al.map(t => t.clipIndex === undefined && t.overflowOrder !== undefined ? (n => r.has(n) ? { ...n, packIfTruncated: true } : n)(ov[no++]) : t);
  } else {
    out = [];
    const mv = new Set<number>();
    let gap: Array<{ t: IT; s: number }> = [], ge = false, pc = -1, go = 0;
    for (let i = 0; i <= lb; i++) {
      const t = al[i];
      if (t.clipIndex !== undefined) {
        const ss = pc + 1, se = t.clipIndex - 1, can = ge && gap.length > 0 && gap.length <= t.clipIndex - ss;
        let ms = ss;
        for (let j = 0; j < gap.length; j++) {
          const it = gap[j], rem = gap.length - 1 - j;
          if (can) {
            const sl = Math.max(ms, Math.min(it.s, se - rem));
            out.push(sl > ms ? { ...it.t, standalone: true, preferredClipIndex: sl, fitBeforeClipIndex: t.clipIndex - rem } : { ...it.t, standalone: true });
            ms = sl + 1;
          } else out.push({ ...it.t, standalone: true });
        }
        out.push(t); gap = []; ge = false; pc = t.clipIndex; go = 0;
      } else if (t.overflowOrder !== undefined) { mv.add(i); ge = true; go++; }
      else { gap.push({ t, s: pc + 1 + go++ }); }
    }
    const r = ro(mv), hd = r.size > 0;
    for (let i = 0; i < al.length; i++) {
      if (!mv.has(i) && i <= lb) continue;
      const t = al[i];
      if (t.overflowOrder !== undefined) {
        const n = ov[no++], pb = mv.has(i), pt = r.has(n);
        out.push(pb || pt ? { ...n, ...(pb ? { packBeforeNextClip: true } : {}), ...(pt ? { packIfTruncated: true } : {}) } : n);
      } else out.push(hd ? { ...t, standalone: true, allowEarlierGap: true } : t);
    }
  }
  let nv = 0;
  return idx.map(t => isV(t) ? out[nv++] : t);
}

export function resolveStitchShots(nodes: CanvasNode[], paths: string[], edges: CanvasDocument['edges'] = []) {
  const gs = nodes.map(n => n.data.scriptShots ?? []).filter(g => g.length);
  if (!gs.length) return { shots: [], ...planShotAudio([], new Map(), [], []) };
  const clips = matchStitchAssets(nodes, paths, 'visual').map(m => m.node), byId = new Map(nodes.map(n => [n.id, n])), fc = new Map<string, number>();
  clips.forEach((c, i) => { if (c && !fc.has(c.id)) fc.set(c.id, i); });
  const all = gs.flat(), bd = new Map<string, ScriptShot>();
  for (const s of all) { if (s.videoNodeId && fc.has(s.videoNodeId)) bd.set(s.videoNodeId, s); else if (s.imageNodeId) bd.set(s.imageNodeId, s); }
  const sl = clips.map(c => c && bd.get(c.id)), dir = new Set(sl), sel = gs.filter(g => g.some(s => dir.has(s)));
  const pend = (sel.length ? sel : gs).flat().filter(s => {
    if (dir.has(s) || s.visualBindingDetached) return false;
    const v = s.videoNodeId && byId.get(s.videoNodeId);
    return !v || !(visualAssets(v.data.outputAssets, 'video').length || visualAssets(v.data.inputAssets, 'video').length);
  });
  matchPanels(edges, clips, sl, pend, byId);
  const mt = new Set(sl), act = sel.length ? sel : gs.filter(g => g.some(s => mt.has(s))), scr = act.length ? act.flat() : all;
  const rem = new Set(pend.filter(s => !mt.has(s))), fr = sl.flatMap((s, i) => s ? [] : [i]), fb = scr.flatMap((s, p) => rem.has(s) ? [{ s, p }] : []);
  let cur = 0;
  for (const [i, { s, p }] of fb.entries()) {
    if (cur === fr.length) break;
    const lst = fr.length - (fb.length - i);
    while (cur < lst && fr[cur] < p) cur++;
    sl[fr[cur++]] = s;
  }
  const ov = fb.slice(fr.length).map(x => x.s).filter(s => !s.videoNodeId || fr.length > 0);
  const shots = sl.map((s): Partial<ScriptShot> => s?.videoNodeId && !dir.has(s) ? { audioNodeId: s.audioNodeId } : s ?? {});
  return { shots, ...planShotAudio(all, fc, sl, ov) };
}

export function canvasSources(nodes: CanvasNode[], storyboard = false, edges: CanvasDocument['edges'] = []) {
  const ord = storyboard ? nodes : [...nodes].sort(compareCanvasPosition);
  const miss: CanvasNode[] = [], vs: AssetRef[] = [], ims: AssetRef[] = [], ei: CanvasNode[] = [], ans: CanvasNode[] = [];
  for (const n of ord) {
    const r = n.data.outputAssets;
    if (n.type === 'video') { const c = visualAssets(r, 'video'); if (!c.length) miss.push(n); vs.push(...(storyboard ? c.slice(0, 1) : c)); }
    else if (!storyboard && n.type === 'image') { const [im] = visualAssets(r, 'image'); if (im) ims.push(im); else ei.push(n); }
    else if (n.type === 'audio') ans.push(n);
  }
  const src = vs.length ? vs : ims;
  if (!src.length) miss.push(...ei);
  const { audioTrack } = resolveStitchShots(nodes, src.map(a => a.relativePath), edges);
  const audioAssets = ans.flatMap(n => (n.data.outputAssets ?? []).filter(a => a.kind === 'audio' && a.relativePath?.trim() && !audioTrack(n, a).omitted));
  return { sources: src, missingNodes: miss, audioAssets, blocked: !src.length };
}

export function connectedSources(canvas: CanvasDocument | undefined, nodeId: string) {
  const ed = canvas?.nodes.find(n => n.id === nodeId && n.type === 'editor');
  const up = new Set(getOrderedIncomingEntries(canvas, nodeId).map(e => e.source));
  const src: AssetRef[] = [], au: AssetRef[] = [], miss: CanvasNode[] = [], ei: CanvasNode[] = [];
  for (const n of up) {
    const r = n.data.outputAssets?.length ? n.data.outputAssets : n.data.inputAssets;
    if (n.type === 'video' || n.type === 'editor') { const v = visualAssets(r, 'video'); if (!v.length || n.data.status === 'error') miss.push(n); else src.push(...v); }
    else if (n.type === 'image' || n.type === 'stage3d') { const im = visualAssets(connectedImageAssets(n, 'editor'), 'image'); if (!im.length) ei.push(n); src.push(...im); }
    else if (n.type === 'audio') au.push(...(r ?? []).filter(a => a.kind === 'audio' && a.relativePath?.trim()));
  }
  for (const r of ed?.data.inputAssets ?? []) {
    if (r.kind === 'audio') au.push(r);
    else if ((r.kind === 'video' || r.kind === 'image') && visualPath(r.relativePath)) src.push(r);
  }
  if (!src.length) miss.push(...ei);
  return { sources: src, audioAssets: au, missingNodes: miss, blocked: !ed || !src.length || !!miss.length };
}

export function timelineSources(timeline: EditorTimelineState) {
  const track = Array.isArray(timeline.clips) ? timeline.clips.filter(c => c?.track === 'video') : [];
  // Legacy timelines may identify visuals only by track and path.
  const clips = track.filter(c => (c.kind === undefined || c.kind === 'video' || c.kind === 'image') &&
    visualPath(c.assetPath) && (c.durationSec === undefined || (Number.isFinite(c.durationSec) && c.durationSec > 0)));
  return { clips, blocked: !clips.length || clips.length !== track.length };
}

interface StitchRequest {
  timeline?: EditorTimelineState;
  nodeId?: string;
  clipPaths?: string[];
}

export function stitchSources(canvas: CanvasDocument, request: StitchRequest) {
  if (request.timeline) return { scope: 'timeline', ...timelineSources(request.timeline) } as const;
  const paths = request.clipPaths;
  if (paths !== undefined && (!Array.isArray(paths) || !paths.length || !paths.every(visualPath))) {
    return { scope: 'explicit', paths: [], blocked: true } as const;
  }
  if (request.nodeId) return { scope: 'connected', ...connectedSources(canvas, request.nodeId) } as const;
  if (paths) return { scope: 'explicit', paths, blocked: false } as const;
  const plan = canvasSources(canvas.nodes, false, canvas.edges);
  return { scope: 'canvas', paths: plan.sources.map(a => a.relativePath), blocked: plan.blocked } as const;
}
