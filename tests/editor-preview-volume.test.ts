import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createPreviewVolume } from '../web/src/components/workbenches/videoeditor/previewVolume.ts';

test('preview amplifies each playing clip independently and releases removed clips', async t => {
  const origin = 'https://editor.test';
  const media = (src = origin + '/clip') => ({
    src, volume: 1, muted: false, isConnected: true,
  });
  const video = media();
  const music = media();
  const gains = new Map<HTMLMediaElement, { gain: { value: number } }>();
  const contexts: TestContext[] = [];
  let sources = 0;
  let outputs = 0;
  let closed = 0;
  let disconnected = 0;
  let rejectResume = false;
  class TestContext {
    state = 'suspended';
    destination = {};
    constructor() { contexts.push(this); }
    async resume() {
      if (rejectResume) throw new Error('Playback temporarily unavailable');
      await Promise.resolve();
      this.state = 'running';
    }
    async close() { closed++; }
    createGain() {
      return {
        gain: { value: 1 },
        connect: (dest: unknown) => { if (dest === this.destination) outputs++; },
        disconnect: () => { disconnected++; },
      };
    }
    createMediaElementSource(el: HTMLMediaElement) {
      sources++;
      return {
        connect: (node: GainNode) => {
          gains.set(el, node);
          return node;
        },
        disconnect: () => { disconnected++; },
      };
    }
  }
  Object.assign(globalThis, { AudioContext: TestContext, location: { origin } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'AudioContext');
    Reflect.deleteProperty(globalThis, 'location');
  });
  const preview = createPreviewVolume();
  function level(media: typeof video, volume: number, playing = true) {
    const el = media as HTMLMediaElement;
    preview.apply(el, volume, playing);
    assert.ok(el.volume >= 0 && el.volume <= 1);
    return el.volume * (gains.get(el)?.gain.value ?? 1);
  }

  assert.equal(level(video, 1), 1);
  assert.equal(level(music, 2, false), 1);
  assert.equal(level(media('https://external.test/music'), 2), 1);
  music.muted = true;
  assert.equal(level(music, 2), 1);
  music.muted = false;
  assert.equal(contexts.length, 0);
  assert.equal(level(video, 2), 1, 'keep native audio while the context is suspended');
  await nextTurn();
  assert.equal(level(video, 2), 2);
  assert.equal(level(music, 1.5), 1.5);
  assert.equal(contexts.length, 1);
  assert.equal(gains.size, 2);
  for (const volume of [2, 1.5, 1, 0.5, 0, 2]) {
    assert.equal(level(video, volume), volume);
    assert.equal(gains.get(music as HTMLMediaElement)?.gain.value, 1.5);
  }
  video.isConnected = false;
  preview.releaseDetached();
  assert.equal(disconnected, 2);
  assert.equal(level(music, 0.25), 0.25);
  const [context] = contexts;
  context.state = 'interrupted';
  level(music, 0.25);
  await nextTurn();
  assert.equal(context.state, 'running', 'connected clips need Web Audio even below 100%');
  context.state = 'suspended';
  rejectResume = true;
  level(music, 2);
  await nextTurn();
  assert.equal(context.state, 'suspended');
  rejectResume = false;
  level(music, 2);
  await nextTurn();
  assert.equal(context.state, 'running', 'a rejected resume must not disable a connected clip');
  assert.equal(sources, 2);
  assert.equal(outputs, 2);
  preview.dispose();
  assert.equal(closed, 1);
});
