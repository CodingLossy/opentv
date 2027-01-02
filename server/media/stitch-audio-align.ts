import type { StitchAudioInput } from './ffmpeg.ts';

type S = { start: number; end: number };
type Sc = { fit: boolean; drops: number; aud: number; full: number; saud: number };

function sfxFb(st: readonly number[], tr: readonly StitchAudioInput[], steps: ReadonlyMap<number, number>) {
  const fb = new Map<number, number>();
  if (!tr.some(t => t.role === 'sfx') || !tr.some(t => t.origIndex !== undefined)) return fb;
  const ord = Array.from({ length: tr.length }, (_, i) => i).sort((a, b) => (tr[a].origIndex ?? a) - (tr[b].origIndex ?? b));
  // Match main's pre-reorder bound-voice sort so fallback sfx tracks use the same cursor.
  const bp: number[] = [], bi: number[] = [];
  for (let p = 0; p < ord.length; p++) {
    const t = tr[ord[p]];
    if (t.startSec === undefined && t.role !== 'bgm' && t.role !== 'sfx' && t.clipIndex !== undefined) { bp.push(p); bi.push(ord[p]); }
  }
  bi.sort((a, b) => tr[a].clipIndex! - tr[b].clipIndex!);
  bp.forEach((p, k) => { ord[p] = bi[k]; });
  let vi = 0, vs = 0;
  for (const i of ord) {
    const t = tr[i];
    if (t.startSec !== undefined || t.role === 'bgm') continue;
    if (t.role === 'sfx') { fb.set(i, vs); continue; }
    vs = Math.max(vs, (t.clipIndex !== undefined ? st[t.clipIndex] : undefined) ?? st[vi] ?? vs) + steps.get(i)!;
    vi = t.clipIndex !== undefined ? Math.max(vi, t.clipIndex + 1) : vi + 1;
  }
  return fb;
}

export function planSequentialAudioTimings(
  st: readonly number[],
  tot: number,
  tr: readonly StitchAudioInput[],
  durs: ReadonlyMap<number, number>,
): StitchAudioInput[] {
  const steps = new Map<number, number>();
  for (const [i, d] of durs) steps.set(i, Math.max(0.5, d));
  const fb = sfxFb(st, tr, steps);
  const pk = (from: number, nc: number, pa: number) => {
    let sp = 0, re = 0, rr = false, ir = true, tc = nc, tp = pa, ce = 0, pe = 0, ar = false;
    for (let j = from; j < tr.length; j++) {
      const d = durs.get(j);
      if (d === undefined) continue;
      const step = steps.get(j)!;
      if (j > from && tr[j].clipIndex !== undefined) {
        ir = false;
        const b = st[tr[j].clipIndex!];
        if (b !== undefined) { tc = Math.max(tc, b); tp = Math.max(tp, b); }
      }
      if (tr[j].packIfTruncated) { ar = true; if (ir) rr = true; }
      if (ir) { re = Math.max(re, sp + d); sp += step; }
      ce = Math.max(ce, tc + d); tc += step;
      pe = Math.max(pe, tp + d); tp += step;
    }
    return (rr && nc + re > tot + 1e-6) || (ar && nc > pa + 1e-6 && ce > tot + 1e-6 && pe < ce - 1e-6);
  };
  const rem = (from: number, at: number) => {
    let c = at, mx = 0;
    for (let j = from; j < tr.length; j++) {
      const d = durs.get(j);
      if (d === undefined) continue;
      if (j > from && tr[j].clipIndex !== undefined) { const b = st[tr[j].clipIndex!]; if (b !== undefined) c = Math.max(c, b); }
      mx = Math.max(mx, c + d); c += steps.get(j)!;
    }
    return mx;
  };
  const isSeq = (t: StitchAudioInput) => t.startSec === undefined && t.role !== 'bgm' && t.role !== 'sfx';
  const tailFree = (idx: number) => idx >= 0 && tr.every((t, i) => i <= idx || !isSeq(t) || t.clipIndex === undefined);
  const def0 = tr.findIndex(t => t.packBeforeNextClip && isSeq(t));
  const pk0 = def0 >= 0 ? def0 : tr.findIndex(t => t.packIfTruncated && isSeq(t));
  const pkFree = tailFree(pk0);
  const run = (comp: boolean, ord?: readonly number[], packTail = false) => {
    const occ: S[] = [], out = Array<StitchAudioInput>(tr.length);
    let mg = 0, vi = 0, vs = 0, si = 0;
    const gap = (d: number, bef: number) => {
      let c = mg;
      for (const s of [...occ].sort((a, b) => a.start - b.start)) {
        if (s.start >= bef) break;
        if (s.start > c && c + d <= s.start + 1e-6 && c + d <= tot + 1e-6) return c;
        if (s.end > c) c = s.end;
      }
      return bef > c && c + d <= bef + 1e-6 && c + d <= tot + 1e-6 ? c : undefined;
    };
    for (let k = 0; k < tr.length; k++) {
      const i = ord ? ord[k] : k, t = tr[i];
      if (t.startSec !== undefined) { out[i] = t; continue; }
      if (t.role === 'bgm') { out[i] = { ...t, startSec: 0, volume: t.volume ?? 0.25, loop: t.loop ?? true }; continue; }
      if (t.role === 'sfx') {
        const s = (t.clipIndex !== undefined ? st[t.clipIndex] : undefined) ?? st[si] ?? fb.get(i) ?? vs;
        si = t.clipIndex !== undefined ? Math.max(si, t.clipIndex + 1) : si + 1;
        out[i] = { ...t, startSec: Number(s.toFixed(3)), volume: t.volume ?? 0.8 };
        continue;
      }
      const d = durs.get(i)!, step = steps.get(i)!;
      const cp = comp && Boolean(t.standalone) && !t.allowEarlierGap && t.clipIndex === undefined;
      let ci = t.clipIndex;
      if (ci === undefined && !cp && t.preferredClipIndex !== undefined) {
        const p = st[t.preferredClipIndex], lim = t.fitBeforeClipIndex !== undefined ? st[t.fitBeforeClipIndex] : undefined;
        if (p !== undefined && (lim === undefined || Math.max(vs, p) + step <= lim + 1e-6)) ci = t.preferredClipIndex;
      }
      const pt = packTail && ci === undefined && ((pkFree && i >= pk0 && isSeq(t)) || (Boolean(t.standalone) && Boolean(t.allowEarlierGap)));
      const nx = st[vi], pck = cp || pt || (ci === undefined && nx !== undefined && (Boolean(t.packBeforeNextClip) || (!ord && pk(i, nx, vs))));
      let s = Math.max(vs, pck ? vs : (ci !== undefined ? st[ci] : undefined) ?? nx ?? vs), ea = false;
      if ((cp || (t.allowEarlierGap && (ord ? true : rem(i, s) > tot + 1e-6))) && ci === undefined) {
        const g = gap(d, s);
        if (g !== undefined) { s = g; ea = true; occ.push({ start: g, end: g + step }); mg = g + step; }
      }
      if (!ea) {
        if (ord) {
          for (const sp of [...occ].sort((a, b) => a.start - b.start)) {
            if (sp.end > s + 1e-6 && sp.start < s + step - 1e-6) s = sp.end;
          }
        }
        occ.push({ start: s, end: s + step }); vs = s + step; if (!pck) vi = ci !== undefined ? Math.max(vi, ci + 1) : vi + 1;
      }
      if (t.standalone || t.allowEarlierGap) mg = Math.max(mg, s + step);
      out[i] = { ...t, startSec: Number(s.toFixed(3)), volume: t.volume ?? 1 };
    }
    return out;
  };
  const score = (res: readonly StitchAudioInput[]): Sc => {
    let fit = true, drops = 0, aud = 0, full = 0, saud = 0;
    for (const [i, d] of durs) {
      const s = res[i].startSec ?? 0, e = s + d, p = Math.max(0, Math.min(e, tot) - Math.min(s, tot));
      if (e > tot + 1e-6) fit = false; else full++;
      if (s >= tot - 1e-6) drops++;
      aud += p;
      if (tr[i].allowEarlierGap) saud += p;
    }
    return { fit, drops, aud, full, saud };
  };
  const better = (b: Sc, a: Sc) => b.drops < a.drops
    || (b.drops === a.drops && (b.aud > a.aud + 1e-6 || (Math.abs(b.aud - a.aud) <= 1e-6 && (b.full > a.full || (b.full === a.full && b.saud > a.saud + 1e-6)))));
  let best = run(false), bs = score(best);
  if (bs.fit || !tr.some(t => t.allowEarlierGap || t.packBeforeNextClip)) return best;
  // Try packing trailing narration immediately after ordered overflow before reordering it ahead of scripted lines.
  for (const [cp, pt] of [[false, true], [true, false], [true, true]] as const) {
    const p = run(cp, undefined, pt), sc = score(p);
    if (better(sc, bs)) { best = p; bs = sc; }
    if (bs.fit) return best;
  }
  // Also try placing all overflow after trailing standalone tracks, ignoring non-voice tracks and preserving overflow order.
  const after = tailFree(def0) ? tr.flatMap((t, i) => i >= def0 && isSeq(t) ? [i] : []) : [];
  const ov = after.filter(i => !(tr[i].standalone && tr[i].allowEarlierGap));
  const tail = after.filter(i => Boolean(tr[i].standalone && tr[i].allowEarlierGap));
  if (tail.length) {
    const moved = [...tail, ...ov], ord = tr.map((_, i) => i);
    after.forEach((sl, k) => { ord[sl] = moved[k]; });
    for (const cp of [false, true]) {
      for (const pt of [false, true]) {
        const p = run(cp, ord, pt), sc = score(p);
        if (better(sc, bs)) { best = p; bs = sc; }
        if (bs.fit) return best;
      }
    }
  }
  return best;
}
