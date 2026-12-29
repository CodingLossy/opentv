import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ffmpegMedia, type StitchOptions } from '../server/media/ffmpeg.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { computeEstimatedCostUsd } from '../shared/model-presets.ts';
import { createServer } from './fixtures/server.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER, VALID_WAV_BUFFER } from './fixtures/media.ts';

test('Shadow Fare displays the estimated cost of its generation nodes', async () => {
  const file = new URL('../templates/workflows/tpl-shadow-fare-9x16/template.json', import.meta.url);
  const template = JSON.parse(await readFile(file, 'utf8'));
  let cost = 0;
  for (const { data } of template.nodes) {
    if (data.model) cost += computeEstimatedCostUsd(data.model, data);
  }
  assert.equal(template.estCost, `~$${cost.toFixed(2)}`);
});

for (const template of ['tpl-page-light', 'tpl-borrowed-moon']) {
  const ad = template === 'tpl-page-light';
  test(template + ' keeps the reference, cut order and matching audio through import', async t => {
    const root = await mkdtemp(join(tmpdir(), 'opentv-reference-'));
    const server = await createServer({
      projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
      templatesPath: join(root, 'templates.json'), enableWatcher: false,
    });
    t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
    const { project, canvas } = await server.templateStore.instantiateProject(server.store, template);
    const lines = canvas.nodes.find(n => n.type === 'script')!.data.scriptShots!.map(s => s.dialogue);
    assert.equal(lines.length, 3);
    assert.equal(new Set(lines).size, 3);
    assert.ok(lines.every(line => line?.trim()));

    const images: string[] = [];
    const voices = new Map<string, string>();
    const takes: string[] = [];
    let spoken = '';
    let dub = '';
    let stitched = false;
    t.mock.method(ffmpegMedia, 'stitchClips', async (options: StitchOptions) => {
      const { clips, audioTracks, keepClipAudio, subtitlesSrt, outputPath } = options;
      assert.equal(keepClipAudio, ad);
      assert.deepEqual(clips.map(c => c.path), ad ? [takes[0], takes[1], dub] : takes);
      assert.deepEqual(audioTracks?.map(track => voices.get(track.path)), lines.slice(0, ad ? 2 : 3));
      assert.deepEqual(subtitlesSrt?.trim().split(/\r?\n\r?\n/).map(cue => cue.split(/\r?\n/)[2]), lines);
      stitched = true;
      await writeFile(outputPath, VALID_MP4_BUFFER);
      return { outputPath, width: 720, height: 1280, durationSec: 15, hasAudio: true, sizeBytes: VALID_MP4_BUFFER.length };
    });
    const executor = new WorkflowExecutor(server.store, {
      async generateText() { throw new Error('Unexpected text model'); },
      async generateImage(input) {
        assert.deepEqual(input.imagePaths ?? [], images.length ? [images[0]] : []);
        if (!images.length) assert.match(input.prompt, ad ? /book light/i : /front, profile and back/i);
        return { model: 'image', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
      },
      async generateAudio(input) {
        assert.ok(input.text && lines.includes(input.text));
        spoken = input.text;
        return { model: 'tts', outputs: [{ buffer: VALID_WAV_BUFFER, mimeType: 'audio/wav' }] };
      },
      async generateVideo(input) {
        if (input.mode === 'lipsync') {
          assert.ok(ad && input.audioPath);
          assert.equal(input.videoPath, takes[2]);
          assert.equal(voices.get(input.audioPath), lines[2]);
        } else {
          assert.equal(input.durationSec, 5);
          assert.equal(input.aspectRatio, '9:16');
          assert.equal(input.firstFramePath, images[takes.length + (ad ? 0 : 1)]);
        }
        return { model: 'video', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
      },
    });
    for (const type of ['script', 'image', 'audio', 'video', 'editor']) {
      for (const step of canvas.nodes.filter(n => n.type === type)) {
        const { node } = await executor.runNode(project.id, canvas.id, step.id);
        if (type === 'script' || type === 'editor') continue;
        const path = join(project.rootDir, node.data.outputAssets![0].relativePath);
        if (type === 'image') images.push(path);
        if (type === 'audio') voices.set(path, spoken);
        if (type === 'video' && step.data.mode === 'lipsync') dub = path;
        else if (type === 'video') takes.push(path);
      }
    }
    assert.equal(images.length, ad ? 3 : 4);
    assert.equal(takes.length, 3);
    assert.equal(voices.size, 3);
    assert.equal(Boolean(dub), ad);
    assert.ok(stitched);
  });
}
