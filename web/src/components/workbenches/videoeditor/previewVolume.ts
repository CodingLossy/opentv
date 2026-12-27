import { clampNum } from './timelineUtils.ts';

export function createPreviewVolume() {
  let context: AudioContext | undefined;
  let resuming = false;
  const channels = new Map<HTMLMediaElement, { source: MediaElementAudioSourceNode; boost: GainNode }>();
  const nativeOnly = new WeakSet<HTMLMediaElement>();

  function apply(el: HTMLMediaElement, volume: number | undefined, playing: boolean) {
    const level = clampNum(volume ?? 1, 0, 2);
    const nativeVolume = Math.min(level, 1);
    if (el.volume !== nativeVolume) el.volume = nativeVolume;

    // A media element can only be connected to one source, even after disconnect().
    const channel = channels.get(el);
    if (channel) {
      const gain = Math.max(1, level);
      if (channel.boost.gain.value !== Math.fround(gain)) channel.boost.gain.value = gain;
      if (context?.state === 'running') return;
    } else if (level <= 1 || nativeOnly.has(el)) return;
    if (!playing || el.muted) return;

    try {
      // Web Audio silences cross-origin media loaded without CORS.
      if (!channel && !el.src.startsWith('data:') && URL.parse(el.src)?.origin !== location.origin) {
        nativeOnly.add(el);
        return;
      }
      context ??= new AudioContext();
      if (context.state !== 'running' && !resuming) {
        const attempt = context.resume();
        resuming = true;
        void attempt.catch(() => {
          if (!channels.has(el)) nativeOnly.add(el);
        }).finally(() => { resuming = false; });
      }
      // Keep native playback until the context is ready. The next frame retries.
      if (channel || context.state !== 'running') return;
      const boost = context.createGain();
      boost.gain.value = level;
      const source = context.createMediaElementSource(el);
      source.connect(boost).connect(context.destination);
      channels.set(el, { source, boost });
    } catch {
      // Web Audio may be unavailable or the browser may refuse a new context.
      if (!channel) nativeOnly.add(el);
    }
  }

  function releaseDetached() {
    for (const [el, channel] of channels) {
      if (el.isConnected) continue;
      channel.source.disconnect();
      channel.boost.disconnect();
      channels.delete(el);
    }
  }

  function dispose() {
    channels.clear();
    void context?.close();
    context = undefined;
  }

  return { apply, releaseDetached, dispose };
}
