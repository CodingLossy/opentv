import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateLocalVideo } from '../server/providers/local-video.ts';
import { ProviderService } from '../server/providers/store.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER } from './fixtures/media.ts';

type File = { filename: string; type?: string | null; format?: string; status?: number; clip?: Buffer; header?: string; complete?: boolean; interrupted?: boolean };
const source = { filename: 'source.mp4', type: 'input' };
const trim = { filename: 'trim.mp4', type: 'temp' };
const crop = { filename: 'crop.mp4', type: 'temp' };
const final = { filename: 'final.mp4', type: 'output' };
const baseUrl = 'http://127.0.0.1:8188';
const request = { model: 'local-h3', prompt: 'cut', baseUrl, notes: 'engine=comfyui' };

function history(t: TestContext, files: File[]) {
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, OPENTV_LOCAL_H3_WORKFLOW: '' };
  const downloads: string[] = [];
  // Native LoadVideo, VideoTrim, VideoCrop and SaveVideo all use the images key.
  const outputs = () => Object.fromEntries(files.map(({ filename, type, format }, i) => [i, { images: [{ filename, type, format }] }]));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/object_info') return Response.json({ FreeVideoGenerate: {}, SaveVideo: {} });
    if (pathname === '/prompt') return Response.json({ prompt_id: 'job' });
    if (pathname === '/history/job') return Response.json({ job: { status: { completed: true }, outputs: outputs() } });
    assert.equal(pathname, '/view');
    const file = files.find(f => f.filename === searchParams.get('filename'));
    assert.ok(file);
    downloads.push(file.filename);
    const bytes = file.clip ?? (file.filename.endsWith('.png') ? VALID_PNG_BUFFER : VALID_MP4_BUFFER);
    if (file.status === 204 || file.status === 205) return new Response(null, { status: file.status });
    if (file.interrupted) {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes.subarray(0, 32)); },
        pull(controller) { controller.error(new Error('interrupted transfer')); },
      }));
    }
    if (file.status === 206 && file.complete) {
      const headers = new Headers({ 'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length });
      if (file.header) headers.set('Content-Type', file.header);
      return new Response(new Uint8Array(bytes), { status: 206, headers });
    }
    if (file.status === 206) {
      return new Response(new Uint8Array(bytes.subarray(0, 32)), {
        status: 206, headers: {
          'Content-Range': 'bytes 0-31/' + bytes.length,
          'Content-Type': file.header ?? 'application/octet-stream',
        },
      });
    }
    return new Response(new Uint8Array(bytes), {
      status: file.status ?? 200, headers: file.header ? { 'Content-Type': file.header } : {},
    });
  });
  return downloads;
}

it('saves only the finished ComfyUI clip to the requested path', async t => {
  const downloads = history(t, [source, trim, crop, final]);
  const dir = await mkdtemp(join(tmpdir(), 'comfy-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = join(dir, 'cut.mp4');
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: request.notes });
  const result = await service.generateVideo({
    model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: saved,
  });
  assert.deepEqual(downloads, ['final.mp4']);
  assert.deepEqual(result.outputs.map(o => o.savedPath), [saved]);
  assert.deepEqual(await readFile(saved), VALID_MP4_BUFFER);
});

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' never shifts later clips into a missing video slot', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-batch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = ['cut.mp4', 'cut-2.mp4', 'cut-3.mp4'].map(name => join(dir, name));
    // Distinct MP4 free boxes make any change to batch order observable.
    const clip = (id: number) => Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]);
    const previous = paths.map((_, i) => clip(i));
    await Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
    const read = () => Promise.all(paths.map(path => readFile(path)));
    const saved = paths.map((_, i) => ({ filename: i + '.mp4', type: 'output', clip: clip(i + 3), status: 200 }));
    const previews = paths.map((_, i) => ({ filename: 'preview-' + i + '.mp4', type: 'temp', clip: clip(i + 6), status: 200 }));
    const downloads = history(t, [...saved, ...previews]);
    const service = new ProviderService(join(dir, 'config.json'));
    const id = 'local-minimax-h3';
    await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=' + engine });
    const run = () => service.generateVideo({
      model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: paths[0],
    });
    const middle = { ...saved[1], format: undefined, header: undefined };
    for (const file of [
      { status: 206 },
      { status: 206, filename: '1.ogg', header: 'video/ogg' },
      { status: 206, filename: '1.ogg', format: 'video/ogg' },
      { status: 206, format: 'image/png' },
      { status: 206, filename: '1.png', format: 'image/png', header: 'VIDEO/MP4; codecs=avc1' },
      { header: 'text/html', clip: Buffer.from('<html>failed</html>') },
      { filename: '1.ogg', header: 'audio/ogg', clip: Buffer.from('OggS') },
    ]) {
      Object.assign(saved[1], middle, file);
      await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await read(), previous);
    }
    Object.assign(saved[1], middle);
    const first = saved[0].clip;
    saved[0].clip = Buffer.from('<html>failed</html>');
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await read(), previous);
    saved[0].clip = first;
    assert.ok(!downloads.some(name => name.startsWith('preview-')));
    saved[1].status = 502;
    await assert.rejects(run(), /HTTP 502/);
    assert.deepEqual(await read(), previous);
    for (const file of saved) file.status = 206;
    previews[1].status = 206;
    await assert.rejects(run(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await read(), previous);
    previews[1].status = 200;
    await run();
    assert.deepEqual(await read(), previews.map(file => file.clip));
    for (const file of saved) file.status = 200;
    await run();
    assert.deepEqual(await read(), saved.map(file => file.clip));
  });
}

for (const filename of ['clip.GIF', 'unlabelled']) {
  it('preserves the video slot for a failed download of ' + filename, async t => {
    history(t, [final, { filename, status: 206 }]);
    await assert.rejects(generateLocalVideo(request), { code: 'LOCAL_OUTPUT_INVALID' });
  });
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' keeps both videos when unrelated sidecar downloads fail', async t => {
    history(t, [final, { filename: 'sound.ogg', format: 'audio/ogg', status: 404 },
      ...['cover.png', 'notes.json', 'audio.wav', 'dialogue.ass', 'data.NPZ', 'state.safetensors', 'frame.latent']
        .map(filename => ({ filename, status: 404 })),
      { filename: 'notes.log', status: 404 }, { filename: 'notes.log', format: 'text/plain' },
      { filename: 'cover', format: 'image/png', status: 404 }, { filename: 'cover', format: 'image/jpeg' },
      { filename: 'second.mp4' }]);
    const result = await generateLocalVideo({ ...request, notes: 'engine=' + engine });
    assert.deepEqual(result.outputs.map(output => new URL(output.sourceUrl!).searchParams.get('filename')), ['final.mp4', 'second.mp4']);
  });
}

it('keeps saved videos in order with interleaved previews and missing output types', async t => {
  const downloads = history(t, [{ filename: 'a.mp4' }, trim, { filename: 'b.mp4', type: null }, crop]);
  const result = await generateLocalVideo({ ...request, notes: 'engine=freevideo' });
  assert.deepEqual(downloads, ['a.mp4', 'b.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('falls back to both previews if no saved video downloads successfully', async t => {
  const downloads = history(t, [trim, { filename: 'frame.png' }, { ...final, status: 502 }, crop, source]);
  const result = await generateLocalVideo(request);
  assert.deepEqual(downloads, ['frame.png', 'final.mp4', 'trim.mp4', 'crop.mp4']);
  assert.equal(result.outputs.length, 2);
});

it('rejects input-only history without downloading the original video', async t => {
  const downloads = history(t, [source]);
  await assert.rejects(generateLocalVideo(request), { code: 'LOCAL_OUTPUT_INVALID' });
  assert.deepEqual(downloads, []);
});

function clip(id: number) {
  return Buffer.concat([VALID_MP4_BUFFER, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, id])]);
}

async function videoBatch(t: TestContext, engine: string) {
  const dir = await mkdtemp(join(tmpdir(), 'comfy-takes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = ['take.mp4', 'take-2.mp4', 'take-3.mp4'].map(name => join(dir, name));
  const previous = [1, 2, 3].map(clip);
  const clips = [4, 5, 6].map(clip);
  const files: File[] = clips.map((clip, i) => ({ filename: i + '.mp4', type: 'output', clip }));
  const downloads = history(t, files);
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'local-minimax-h3';
  await service.upsertProvider({ id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=' + engine });
  const save = () => service.generateVideo({
    model: request.model, prompt: request.prompt, providerId: id, requiredProviderId: id, saveToPath: paths[0],
  });
  const read = () => Promise.all(paths.map(path => readFile(path)));
  const reset = () => Promise.all(paths.map((path, i) => writeFile(path, previous[i])));
  return { dir, files, clips, save, previous, read, reset, downloads };
}

for (const engine of ['comfyui', 'freevideo']) {
  for (const [first, second] of [
    [undefined, 'video/mp4'], ['video/mp4', undefined],
    [undefined, 'audio/mp4'], ['audio/mp4', undefined],
    ['video/mp4', 'audio/mp4'], ['audio/mp4', 'video/mp4'],
    ['image/png', 'audio/mp4'], ['audio/mp4', 'image/png'],
  ]) {
    for (const slot of [0, 1]) {
      it(`${engine} preserves duplicate render at slot ${slot} (${first} then ${second})`, async t => {
        const { files, clips, save, previous, read, reset, downloads } = await videoBatch(t, engine);
        const render = files[slot];
        render.filename = 'render';
        render.format = first;
        const names = files.map(file => file.filename);
        files.push({ filename: 'render', format: second });
        for (const failure of [204, 205, 404, 500, 206, 'interrupted'] as const) {
          await t.test(String(failure), async () => {
            await reset();
            downloads.length = 0;
            render.status = failure === 'interrupted' ? 200 : failure;
            render.interrupted = failure === 'interrupted';
            await assert.rejects(save(), failure === 'interrupted' ? /interrupted transfer/
              : failure >= 400 ? new RegExp('HTTP ' + failure) : { code: 'LOCAL_OUTPUT_INVALID' });
            assert.deepEqual(await read(), previous);
            assert.equal(downloads.filter(name => name === 'render').length, 1);
            assert.equal(new Set(downloads).size, downloads.length);
          });
        }
        render.status = 200;
        render.interrupted = false;
        downloads.length = 0;
        await save();
        assert.deepEqual(downloads, names);
        assert.deepEqual(await read(), clips);
      });
    }
  }
}

// Carry forward the localized warnings and terminal formatting cases from #1017.
function encodedWarnings(): Buffer[] {
  const messages = [
    'Gateway \u2013 unavailable', 'Gateway \u7f51\u5173\u9519\u8bef', '\u7f51\u5173\u9519\u8bef', '\u7f51\u5173\u9519\u8bef\0',
    '\u7f51\u5173\u9519\u8bef\0\0', '\u274c \u7f51\u5173\u9519\u8bef', '\u26a0\ufe0f \u7f51\u5173\u9519\u8bef',
    '\u26a0\ufe0f \u041e\u0448\u0438\u0431\u043a\u0430 \u0448\u043b\u044e\u0437\u0430',
    '\u26a0\ufe0f \uac8c\uc774\ud2b8\uc6e8\uc774 \uc624\ub958', '\u274c \u062e\u0637\u0623 \u0641\u064a \u0627\u0644\u0628\u0648\u0627\u0628\u0629',
  ];
  return [
    ...messages.flatMap(message => [Buffer.from(message, 'utf16le'), Buffer.from(message, 'utf16le').swap16()]),
    Buffer.from('Error reading file\0'), Buffer.from('Bad gateway\0\0'), Buffer.from('\x1b[31mBad gateway\x1b'),
    Buffer.from('\x1b[0m'), Buffer.from('\x1b[31m<html>Unavailable</html>\x1b[0m'),
    ...[502, 503, 504, 505, 506, 507, 508].map(n => Buffer.from('\x1b[31m' + 'x'.repeat(n) + '\x1b[0m')),
  ];
}

for (const engine of ['comfyui', 'freevideo']) {
  it(engine + ' distinguishes an extensionless first clip with null type from an empty placeholder', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    const first = { filename: 'render', type: null };
    for (const status of [200, 206]) {
      await reset();
      files[0] = { ...first, status, complete: true, header: 'text/html', clip: Buffer.from('<html>Bad Gateway</html>') };
      await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
      assert.deepEqual(await read(), previous);

      files[0] = { ...first, status, complete: true, clip: clips[0] };
      await save();
      assert.deepEqual(await read(), clips);
    }
    await reset();
    files[0] = { ...first, clip: Buffer.alloc(0) };
    await save();
    assert.deepEqual(await read(), [clips[1], clips[2], previous[2]]);
  });

  it(engine + ' preserves three takes on encoded warnings and saves complete retries in order', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    for (const status of [200, 206]) {
      for (const file of files) Object.assign(file, { status, complete: true });
      for (const slot of [0, 1]) {
        await reset();
        const original = files[slot];
        for (const body of encodedWarnings()) {
          files[slot] = { ...original, clip: body, header: 'video/mp4' };
          await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        for (const charset of ['utf-16le', 'utf-16be']) {
          const warning = Buffer.from('\u7f51\u5173\u9519\u8bef', 'utf16le');
          files[slot] = { ...original, header: 'text/plain; charset=' + charset,
            clip: charset === 'utf-16le' ? warning : warning.swap16() };
          await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
        }
        files[slot] = original;
        await save();
        assert.deepEqual(await read(), clips);
      }
      await reset();
      files[0] = { ...files[0], clip: Buffer.alloc(0), status: 200 };
      await save();
      assert.deepEqual(await read(), [clips[1], clips[2], previous[2]]);
      files[0].clip = clips[0];
    }
  });

  it(engine + ' preserves real Matroska and AVI tracks without video headers', async t => {
    const { dir, files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    const { ffmpeg } = await resolveMediaBinaries();
    assert.ok(ffmpeg);
    await reset();
    files[1] = { filename: 'broken.mkv', clip: Buffer.from('1a45dfa39f4286810142f78101', 'hex'), header: 'application/octet-stream' };
    await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
    assert.deepEqual(await read(), previous);
    for (const [ext, format] of [['mkv', 'video/x-matroska'], ['avi', 'video/x-msvideo']]) {
      const encode = async (video: boolean) => {
        const path = join(dir, (video ? 'movie.' : 'sound.') + ext);
        const picture = ['-f', 'lavfi', '-i', 'color=blue:s=64x64:r=8:d=0.25', '-map', '0:a', '-map', '1:v', '-c:v', 'mpeg4'];
        execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=0.25',
          ...(video ? picture : []), '-c:a', 'pcm_s16le', path]);
        return readFile(path);
      };
      const movie = await encode(true), track = await encode(false);
      const gif: Buffer = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=32x32:r=8:d=0.25', '-f', 'gif', 'pipe:1']);
      files.splice(0, files.length, { filename: 'animation.gif', clip: gif, header: 'image/gif' },
        { filename: 'frame.png' }, { filename: 'movie.' + ext, clip: movie, header: format },
        { filename: 'audio.' + ext, clip: track }, { filename: 'metadata.json', clip: Buffer.from('{}') },
        { filename: 'last.mp4', clip: clips[2] });
      const mixed = await generateLocalVideo({ ...request, notes: 'engine=' + engine });
      assert.deepEqual(mixed.outputs.map(output => output.buffer), [gif, movie, clips[2]]);
      files.splice(0, files.length, ...clips.map((clip, i) => ({ filename: i + '.mp4', clip })));
      const container = ext === 'mkv' ? 'application/x-matroska' : 'application/x-msvideo';
      for (const header of [undefined, 'application/octet-stream', 'application/x-download', container]) {
        await reset();
        files[1] = { filename: 'take.' + ext, clip: movie, header, format, status: 206 };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
        assert.deepEqual(await read(), previous);
        files[1].complete = true;
        const result = await save();
        assert.equal(result.outputs[1].mimeType, format);
        assert.deepEqual(await read(), [clips[0], movie, clips[2]]);
        files[1] = { filename: 'unlabelled', clip: movie, header };
        await save();
        assert.deepEqual(await read(), [clips[0], movie, clips[2]]);
        await reset();
        files[1].clip = track;
        await save();
        assert.deepEqual(await read(), [clips[0], clips[2], previous[2]]);
      }
    }
  });

  it(engine + ' rejects cancellation and missing-route responses before saving any take', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    const aborted = 'This operation was aborted', timeout = 'The operation was aborted due to timeout';
    for (const slot of [0, 1]) {
      const original = files[slot];
      for (const failure of [
        aborted, 'The operation was aborted', timeout, 'AbortError: ' + aborted, 'TimeoutError: ' + timeout,
        '404 - File or directory not found.', 'Cannot GET /view', 'Cannot GET /view?filename=take.mp4',
        'AbortError [ABORT_ERR]: The operation was aborted', { cause: aborted },
        { message: aborted }, { detail: timeout }, { cause: { message: timeout } }, { cause: { name: 'AbortError' } },
        { message: 'fetch interrupted', cause: { name: 'TimeoutError', message: timeout } },
      ]) {
        await reset();
        const plain = typeof failure === 'string';
        const text = plain ? failure : JSON.stringify(failure);
        files[slot] = { filename: 'render', clip: Buffer.from(text), header: plain ? 'text/plain' : 'application/json' };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, text);
        assert.deepEqual(await read(), previous);
        files[slot] = original;
        await save();
        assert.deepEqual(await read(), clips);
      }
    }
  });

  it(engine + ' accepts individual FFprobe stream fields only outside video slots', async t => {
    const { files, clips, save, read, reset } = await videoBatch(t, engine);
    const { ffprobe } = await resolveMediaBinaries();
    assert.ok(ffprobe);
    const fields = ['codec_long_name', 'profile', 'codec_type', 'codec_tag_string', 'codec_tag',
      'chroma_location', 'field_order', 'id', 'time_base'];
    const metadata = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=' + fields.join(','), '-of', 'json', 'pipe:0'], { input: clips[1], encoding: 'utf8' });
    const [stream] = JSON.parse(metadata).streams;
    await reset();
    // Unlike JSON, FFprobe's default writer emits unavailable values as N/A.
    const unavailable = ['id', 'start_pts', 'start_time', 'duration_ts', 'duration', 'bit_rate', 'max_bit_rate',
      'bits_per_raw_sample', 'nb_frames', 'nb_read_frames', 'nb_read_packets'];
    for (const [filename, value] of [
      ...fields.map(field => [field, stream[field]]),
      ...unavailable.map(field => [field, 'N/A']),
      ...['nb_frames', 'nb_read_frames', 'nb_read_packets', 'duration_ts', 'bit_rate'].map(field => [field, '500']),
      ['start_pts', '404'], ['start_time', '-0.025000'], ['duration', '500.000000'],
      ['channels', '2'], ['sample_rate', '48000'], ['bits_per_sample', '16'],
      ['sample_fmt', 'fltp'], ['sample_fmt', 's16'], ['channel_layout', 'stereo'], ['channel_layout', '5.1(side)'],
      ['codec_tag', '0x0000'], ['color_range', 'tv'], ['color_range', 'pc'], ['color_space', 'bt709'],
      ['color_space', 'bt2020nc'], ['color_transfer', 'smpte2084'], ['color_primaries', 'bt2020'],
      ['color_range', 'unknown'], ['color_space', 'unknown'], ['color_transfer', 'unknown'], ['color_primaries', 'unknown'],
    ]) {
      assert.equal(typeof value, 'string', filename);
      files[1] = { filename, clip: Buffer.from(value), header: 'application/octet-stream' };
      const result = await save();
      assert.equal(result.outputs.length, 2);
      const saved = await read();
      assert.deepEqual(saved.slice(0, 2), [clips[0], clips[2]]);
      files[1].format = 'video/mp4';
      await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, filename);
      assert.deepEqual(await read(), saved);
    }
  });

  it(engine + ' preserves every take on missing file responses before an ordered retry', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    for (const status of [200, 206]) {
      for (const file of files) Object.assign(file, { status, complete: true });
      for (const slot of [0, 1]) {
        await reset();
        const original = files[slot];
        for (const message of [
          '504 Gateway Time-out', 'TimeoutError: The read operation timed out',
          'stream has been aborted', 'AxiosError: stream has been aborted', 'CanceledError: canceled',
          'AxiosError: timeout of 1000ms exceeded', 'timeout of 75ms exceeded',
          'AxiosError: Request failed with status code 404', 'Not Found - missing clip', 'Access denied: expired',
          'Not Found on this server.', 'Not Found (missing clip)', 'Access denied — expired',
          'The operation was canceled.', 'The system cannot find the file specified.',
          'File does not exist', 'Failed to download video', 'Video file not found',
          '404 - File not found', '404 - Missing file', '500 - Internal server error.', '502\u2014Bad Gateway',
          '404 \u2013 File not found', 'Error 504 - Gateway Timeout',
          'The requested file does not exist.', 'Could not retrieve the video file',
          'Failed to download the clip: missing output', 'Output file is missing', 'Video download failed',
          'Failed to download video (HTTP 404)', 'Video download failed [502 Bad Gateway]',
          'Could not retrieve the video file (status code: 410)', 'File "clip.mp4" does not exist',
          "File 'shots/take 2.mp4' was not found", 'Video file "D:\\clips\\take 3.webm" not found',
          'Failed to download video from https://example.invalid/clip.mp4 (HTTP 404)',
          'Failed to fetch https://example.invalid/clip.mp4', 'Cannot open file "clip.mp4"',
          'Failed to download video from URL: https://example.invalid/movie', 'File clip.mp4 not found',
          '"File does not exist."', 'File does not exist."', 'File D:\\clips\\take 3.webm not found',
          '404 Client Error: Not Found for url: https://example.invalid/clip.mp4',
          '503 Server Error: Service Unavailable for url: https://example.invalid/movie',
          '404 Not Found for url: https://example.invalid/clip.mp4', 'HTTP Error 410: Gone',
          '409 Client Error for url: https://example.invalid/clip.mp4', 'Failed to download video (status:404)',
          'Failed to download video (HTTP 404: Not Found)', 'Failed to download video (Error 404)',
          'Failed to download video from https://example.invalid/a (HTTP 404: Not Found)',
          'Could not retrieve file [HTTP 503: Service Unavailable]', 'Connection refused', 'Request cancelled',
          'fetch failed', 'socket hang up', 'TypeError: fetch failed', 'read ECONNRESET', 'network error',
          'Error: socket hang up', 'Connection failed', 'Request aborted', '502 Connection reset by peer',
          'connect ECONNREFUSED 127.0.0.1:8188', 'Error: connect ECONNREFUSED ::1:8188',
          'getaddrinfo ENOTFOUND example.invalid', 'getaddrinfo EAI_AGAIN provider.invalid',
          'connect ETIMEDOUT 192.0.2.10:443', 'connect ENETUNREACH 2001:db8::1:443 - Local (:::0)',
          'IncompleteRead(32 bytes read, 512 more expected)', 'Connection broken: IncompleteRead(32 bytes read)',
          'terminated', 'TypeError: terminated', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
          'Response body length does not match content-length header', 'Response content-length mismatch',
          'Incomplete response', 'Response ended prematurely', 'Response body length mismatch', 'Unexpected EOF',
          'peer closed connection without sending complete message body (incomplete chunked read)',
          "Client error '404 Not Found' for url 'https://example.invalid/clip.mp4'",
          "Server error '503 Service Unavailable' for url 'https://example.invalid/video'\nFor more information check: https://example.invalid/",
          "404, message='Not Found', url='https://example.invalid/clip.mp4'",
          '502, message="Bad Gateway", url=URL(\'https://example.invalid/clip.mp4\')',
        ]) {
          for (const [text, header] of [
            [message, 'text/plain'], [JSON.stringify({ message }), 'application/json'],
            [JSON.stringify({ detail: message }), 'application/octet-stream'],
          ]) {
            files[slot] = { filename: 'render', clip: Buffer.from(text), header, status, complete: true };
            await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
            assert.deepEqual(await read(), previous);
          }
        }
        files[slot] = original;
        await save();
        assert.deepEqual(await read(), clips);
      }
    }
  });

  for (const message of ['AxiosError: maxContentLength size of 32 exceeded',
    'maxContentLength size of 512 exceeded', 'SocketError: other side closed']) {
    it(engine + ' preserves numbered clips and retries after ' + message, async t => {
      const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
      for (const status of [200, 206]) {
        for (const file of files) Object.assign(file, { status, complete: true });
        for (const slot of [0, 1]) {
          const original = files[slot];
          for (const [text, header] of [[message, 'text/plain'], [JSON.stringify(message), 'application/json'],
            [JSON.stringify({ detail: message }), 'application/octet-stream']]) {
            await reset();
            files[slot] = { filename: 'render', clip: Buffer.from(text), header, status, complete: true };
            await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, text);
            assert.deepEqual(await read(), previous);
            files[slot] = original;
            await save();
            assert.deepEqual(await read(), clips);
          }
        }
      }
    });
  }

  it(engine + ' preserves all takes on serialized transfer errors before an ordered retry', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    for (const status of [200, 206]) {
      for (const file of files) Object.assign(file, { status, complete: true });
      for (const slot of [0, 1]) {
        await reset();
        const original = files[slot];
        for (const failure of [
          { code: 'ECONNREFUSED', syscall: 'connect', address: '127.0.0.1', port: 8188 },
          { code: 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH' }, { cause: { code: 'UND_ERR_SOCKET' } },
          { code: 'ERR_STREAM_PREMATURE_CLOSE' }, { message: 'terminated' },
          { code: 'ABORT_ERR' }, { cause: { code: 'ABORT_ERR' } },
          { message: 'canceled', name: 'CanceledError', code: 'ERR_CANCELED' },
          { name: 'AxiosError', message: 'stream has been aborted', code: 'ERR_BAD_RESPONSE', status: 200 },
          { code: 'ERR_BAD_RESPONSE', message: 'stream has been aborted', status: 200 },
          { code: 'ERR_BAD_RESPONSE', message: 'maxContentLength size of 32 exceeded', status: 200 },
          'CanceledError: canceled', 'AxiosError: stream has been aborted',
          'AxiosError: timeout of 250ms exceeded', 'timeout of 30000ms exceeded',
          { name: 'CanceledError' }, { cause: { code: 'ERR_CANCELED' } },
          { response: { status: 404, statusText: 'Not Found' } }, { cause: { response: { status: 502 } } },
          { detail: 404 }, { message: 500 }, { cause: 503 },
          { detail: { status: 404, message: 'Not Found' } }, { cause: { cause: { code: 'ABORT_ERR' } } },
          { detail: [{ cause: { cause: { code: 'ETIMEDOUT' } } }] },
          { cause: { detail: { message: 'The system cannot find the file specified.' } } },
          { code: 'ENOENT', syscall: 'open', path: 'take.mp4' }, { code: 'EIO', syscall: 'read' },
          { cause: { code: 'EACCES', path: 'take.mp4' } }, { cause: { code: 'EISDIR', syscall: 'read' } },
          { detail: 'Response body length does not match content-length header' },
        ]) {
          const clip = Buffer.from(JSON.stringify(failure));
          for (const header of ['application/json', 'application/octet-stream']) {
            files[slot] = { filename: 'render', clip, header, status, complete: true };
            await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, clip.toString());
            assert.deepEqual(await read(), previous);
          }
        }
        files[slot] = original;
        await save();
        assert.deepEqual(await read(), clips);
      }
    }
  });

  it(engine + ' checks extensionless text and JSON history entries before skipping them', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    for (const [format, failure, document] of [
      ['text/plain', 'File does not exist', 'File "clip.mp4" does not exist on a sign'],
      ['text/vtt', 'File does not exist', 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n'],
      ['text/markdown', 'Request canceled', '# Scene 1'],
      ['text/csv', 'Connection refused', 'frame,time\n1,0'],
      ['text/html', 'File does not exist', undefined],
      ['application/json', '{"detail":"Failed to download video (HTTP 404)"}', '{"prompt":"File does not exist"}'],
    ] as const) {
      for (const slot of [0, 1]) {
        const original = files[slot];
        for (const header of [undefined, 'application/octet-stream', format]) {
          await reset();
          files[slot] = { filename: 'render', format, header, status: 206, complete: true, clip: Buffer.from(failure) };
          await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' });
          assert.deepEqual(await read(), previous);
          if (document === undefined) continue;
          files[slot].clip = Buffer.from(document);
          await save();
          assert.deepEqual(await read(), [clips[1 - slot], clips[2], previous[2]]);
        }
        files[slot] = original;
        await save();
        assert.deepEqual(await read(), clips);
      }
    }
  });

  it(engine + ' never compacts a retry around an ambiguous prompt heading', async t => {
    const { files, clips, save, read } = await videoBatch(t, engine);
    await save();
    assert.deepEqual(await read(), clips);
    const retry = files.map((file, i) => ({ ...file, clip: clip(i + 7) }));
    files.splice(0, files.length, ...retry);
    for (const slot of [0, 1, 2]) {
      for (const message of [
        "Gone: The requested item couldn't be found", "Gone: The requested video can't be found.",
        'Gone: The remote host closed the connection.', 'Conflict: An upload already in progress',
        'Gone: The requested video can’t be found', 'Conflict: two batches pending',
        'Gone: the download expired at midnight', 'Conflict: two uploads face a conflict',
        'Gone: a previously unseen condition', 'Conflict: the other job won',
        'Gone: a short film could not be retrieved', 'Conflict: two soldiers face each other\nretry later',
      ]) {
        for (const [filename, header, body] of [
          ['prompt', 'text/plain', message],
          ['negative_prompt.txt', 'application/octet-stream', JSON.stringify(message)],
          ['positive_prompt.json', 'application/json', JSON.stringify(['Gone: a short film', message])],
        ]) {
          files[slot] = { filename, header, status: 200, clip: Buffer.from(body) };
          await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, body);
          assert.deepEqual(await read(), clips);
        }
      }
      files[slot] = { ...retry[slot], status: 502 };
      await assert.rejects(save(), /HTTP 502/);
      assert.deepEqual(await read(), clips);
      files[slot] = retry[slot];
    }
    await save();
    assert.deepEqual(await read(), retry.map(file => file.clip));
  });

  it(engine + ' preserves saved clips on prompt diagnostics during a retry', async t => {
    const { files, clips, save, read } = await videoBatch(t, engine);
    await save();
    assert.deepEqual(await read(), clips);
    const original = files[1];
    files[0] = { ...files[0], clip: clip(7) };
    files[2] = { ...files[2], clip: clip(9) };
    for (const message of [
      'Conflict: file already exists: /clips/take.mp4',
      'Conflict: file already exists at /clips/take.mp4',
      'Gone: resource is no longer available',
      'Gone: missing file: /clips/take.mp4', 'Gone: Missing file "take.mp4"',
      'Conflict: File exists: /clips/take.mp4', 'Conflict: file exists',
      'Gone: missing clip C:\\clips\\take 2.mp4', 'Gone: missing file take.mp4',
      'Conflict: File exists at /clips/take.mp4', 'Gone: missing output: ./take.mp4',
      'Conflict: File "take 2.mp4" already exists', 'Conflict: File\texists: ./take.mp4',
      'Conflict: output file already exists: /clips/take.mp4',
      "Conflict: EEXIST: file already exists, open '/clips/take.mp4'",
      'Conflict: [Errno 17] File exists: /clips/take.mp4',
      'Gone: output file not found at /clips/take.mp4', 'Gone: download URL expired',
      'Gone: link expired', 'Gone: token expired', 'Conflict: remote version changed',
      'Gone: the requested resource is no longer available', 'Gone: the download link expired',
      'Conflict: an output file already exists', 'Conflict: two writes failed',
      'Gone: The operation was aborted', 'Gone: the operation was canceled',
      'Gone: the content has been moved', 'Gone: the requested item could not be found',
      'Gone: the asset is inaccessible',
      'Gone: a short film\nHTTP 503 Backend fetch failed', 'Gone: a short film /clips/take.mp4',
      'Gone: file not found at C:\\clips\\take.mp4',
      'Gone: C:\\clips\\take.mp4', 'Gone: "/clips/take 2.mp4"',
      'Conflict: version mismatch (expected v2)', 'Conflict: version mismatch: expected v2, got v1',
    ]) {
      for (const [filename, header, body] of [
        ['prompt', 'text/plain', message],
        ['negative_prompt.json', 'application/json', JSON.stringify(message)],
        ['prompt.json', 'application/json', JSON.stringify(['Gone: a short film', message])],
      ]) {
        files[1] = { filename, header, status: 200, clip: Buffer.from(body) };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, message);
        assert.deepEqual(await read(), clips);
      }
    }
    for (const entries of [
      ['Gone: a short film', 'HTTP 503 Backend fetch failed'],
      ['HTTP 503 Backend fetch failed'], ['HTTP 500 Something went wrong'],
      ['HTTP 500 Something went wrong', 'Conflict: two soldiers face each other'],
      ['  HTTP 503 Backend fetch failed  ', 'Gone: a short film'],
      ['Gone: a short film', { message: 'HTTP 503 Backend fetch failed' }],
      ['Gone: a short film', ['Conflict: An upload already in progress']], [['HTTP 503 Backend fetch failed']],
      ['Conflict: two soldiers face each other', { response: { detail: 'Gone: a short film' } }],
    ]) {
      const body = JSON.stringify(entries);
      for (const [filename, header] of [['prompt.json', 'application/json'], ['positive_prompt', 'text/plain']]) {
        files[1] = { filename, header, status: 200, clip: Buffer.from(body) };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, body);
        assert.deepEqual(await read(), clips);
      }
    }
    files[1] = { ...original, clip: clip(8) };
    await save();
    assert.deepEqual(await read(), [7, 8, 9].map(clip));
  });

  it(engine + ' keeps scene descriptions and JSON stream counts outside video slots', async t => {
    const { files, clips, save, previous, read, reset } = await videoBatch(t, engine);
    const counts = ['nb_frames', 'nb_read_frames', 'nb_read_packets'];
    const prompts = ['...', 'Not Found on a billboard', 'Access denied on a neon sign',
      'Conflict: two soldiers face each other', 'Gone: a short film',
      'Gone: the resourceful explorer', 'Conflict: "two sides" on a poster',
      'Gone: an empty station at dusk', 'Conflict: three friends face a storm',
      'CanceledError: canceled on a monitor', 'AxiosError: stream has been aborted on a sign',
      'AxiosError: timeout of 1000ms exceeded on a placard', 'HTTP 404 on a billboard',
      'HTTP 404 Not Found on a poster', 'HTTP 500 error on a monitor',
      'HTTP 404 Not Found - File not found on a poster',
      'HTTP 404 Not Found — a short film', 'HTTP 503 Service Unavailable – last train home',
      'HTTP 404 Not Found — Missing the last train', 'HTTP 403 Forbidden - 失落的城市', 'HTTP 500 Internal Server Error — a story in two parts',
      'AxiosError: maxContentLength size of 32 exceeded on a monitor', 'SocketError: other side closed on a sign'];
    for (const [filename, value, header] of [
      ...prompts.flatMap(text => [['prompt', text, 'text/plain'], ['prompt', text, 'application/octet-stream'],
        ['prompt', JSON.stringify(text), 'application/json'], ['negative_prompt', JSON.stringify(text), 'application/octet-stream'],
        ['positive_prompt.json', JSON.stringify(text), 'application/json']]),
      ...counts.flatMap(name => [[name, '500', 'application/json'], [name, '"500"', 'application/json'],
        [name + '.json', '"500"', 'application/octet-stream']]),
      ['nb_frames', '5e2', 'application/json'], ['nb_read_frames', '500.0', 'application/json'],
      ['prompt', '{"code":"ERR_BAD_RESPONSE","seed":500}', 'application/json'],
      ['prompt.json', '["Conflict: two soldiers face each other","Gone: a short film"]', 'application/json'],
      ['prompt.json', '[["Gone: a silent movie"],["Conflict: two rivals meet each other"]]', 'application/json'],
    ]) {
      await reset();
      files[1] = { filename, header, clip: Buffer.from(value) };
      await save();
      const saved = [clips[0], clips[2], previous[2]];
      assert.deepEqual(await read(), saved);
      files[1].format = 'video/mp4';
      await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, value);
      assert.deepEqual(await read(), saved);
    }
    await reset();
    for (const value of ['0500', '+500', '500.', '5e', '500.5', '-1', '1e999', '500 null',
      '"500', '"500" null', '"-1"', '"500.5"', '"1e999"', '"--500"']) {
      for (const filename of ['nb_frames', 'nb_read_packets.json']) {
        files[1] = { filename, header: 'application/json', clip: Buffer.from(value) };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, value);
        assert.deepEqual(await read(), previous);
      }
    }
  });

  it(engine + ' still rejects complete HTTP diagnostics in named prompts', async t => {
    const { files, save, previous, read, reset } = await videoBatch(t, engine);
    await reset();
    for (const text of ['HTTP 404', 'HTTP 404 Not Found', 'HTTP 500 error', 'HTTP 502: failed',
      'Conflict', 'Gone:', '409 Conflict: version mismatch', 'HTTP 410 Gone: a short film',
      'Conflict: request-id: 123', 'Gone: /clips/take.mp4', 'Gone: File not found',
      'Conflict: HTTP 409', 'Gone: Failed to download video',
      'Conflict: version mismatch', 'Conflict: file already exists', 'Gone: resource no longer available',
      'HTTP 404 - File not found', 'HTTP 404 Not Found on this server.', 'HTTP/1.1 503 Service Unavailable',
      'HTTP 500 Internal Server Error (expired)', 'HTTP 404 Not Found - file missing',
      'HTTP 404 Not Found — missing clip', 'HTTP 403 Forbidden – access denied',
      'HTTP 404 Not Found — /clips/take.mp4', 'HTTP 403 Forbidden - expired',
      'HTTP 503 Service Unavailable - retry after 60 seconds', 'HTTP 502 Bad Gateway — SocketError: other side closed',
      'HTTP 500 Internal Server Error — AxiosError: maxContentLength size of 32 exceeded']) {
      for (const [filename, value, header] of [['prompt', text, 'text/plain'], ['prompt.txt', text, 'text/plain'],
        ['prompt', JSON.stringify(text), 'application/json'], ['prompt.json', JSON.stringify(text), 'application/json'],
        ['prompt', JSON.stringify({ message: text }), 'application/json']]) {
        files[1] = { filename, header, clip: Buffer.from(value) };
        await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, value);
        assert.deepEqual(await read(), previous);
      }
    }
  });

  it(engine + ' saves clips around untyped model and display settings', async t => {
    const { files, clips, save, read, reset } = await videoBatch(t, engine);
    for (const [filename, value] of [
      ['resolution', 'HD'], ['resolution', 'Full HD'], ['resolution', '720p (1280x720)'],
      ['resolution', '4K UHD'], ['video_resolution', 'UHD 8K'], ['resolution', 'auto'],
      ['resolution', '1080p HD'], ['size', 'Full HD 1080p'], ['frame_size', '2160p UHD (3840x2160)'],
      ['aspect_ratio', 'Portrait (9:16)'], ['aspect-ratio', 'Landscape (16:9)'], ['aspect_ratio', 'Square (1:1)'],
      ['aspect_ratio', 'Landscape'], ['aspect-ratio', 'Square'], ['aspect ratio', 'Portrait'],
      ['aspect_ratio', 'VERTICAL'], ['aspect_ratio', 'Horizontal'], ['aspect_ratio', 'widescreen'],
      ['aspect_ratio', '16:9 landscape'], ['aspect_ratio', '16/9'], ['aspect_ratio', '9/16 Portrait'],
      ['aspect_ratio', 'Landscape 16:9'], ['aspect_ratio', '1.85:1 widescreen'], ['aspect_ratio', '16 : 9 landscape'],
      ['model', 'Wan 2.1 (14B FP16)'], ['model_name', 'Wan2.1 (14B BF16)'],
      ['output_format', 'video/h264-mp4'], ['output-format', 'video/vp9-webm'],
      ['pix_fmt', 'yuv420p'], ['pix_fmt', 'gbrp10le'], ['codec_name', 'h264'], ['codec_name', 'mpeg4'],
      ['avg_frame_rate', '30000/1001'], ['r_frame_rate', '25/1'],
      ['sample_aspect_ratio', '4:3'], ['display_aspect_ratio', '16:9'],
      ['sample_aspect_ratio', 'N/A'], ['display_aspect_ratio', 'N/A'],
      ['sample_aspect_ratio', '0:1'], ['display_aspect_ratio', '0:1'],
      ['avg_frame_rate', '0/0'], ['r_frame_rate', '0/0'],
      ['prompt', 'Cannot GET /view on a sign'], ['prompt', '404 - File or directory not found on a sign'],
      ['prompt', 'This operation was aborted in the story'], ['prompt', 'TimeoutError: a title on a screen'],
      ['prompt', 'The operation was aborted due to timeout on the display'],
      ['prompt', '404 - File not found on a poster'], ['prompt', '500 - Internal server error on a sign'],
      ['prompt', '404 - Not Found on a shop window'], ['prompt', '{"code":"ENOENT","prompt":"Render this label"}'],
      ['prompt', '{"code":"EDIT","syscall":"read"}'], ['prompt', '{"code":"SCENE","path":"take.mp4"}'], ['prompt', '{"cause":{"code":"EACCES","label":"caption"}}'],
      ['prompt', 'Terminated on a shop sign'], ['prompt', 'Response length mismatch on a billboard'],
      ['prompt', '{"code":500,"seed":42}'], ['prompt', '{"code":"SCENE_404","prompt":"terminated"}'],
      ['pixel_format', 'yuv420p'], ['pixel_format', 'yuv420p10le'], ['pixel_format', 'rgb24'],
      ['output_format', 'image/gif'], ['output-format', 'image/webp'],
      ['pixel_format', 'gray16le'], ['pixel_format', 'gbrp'], ['pixel-format', 'gbrap10le'],
      ['pixel_format', 'cuda'], ['pixel_format', 'grayf32be'], ['pixel_format', 'rgba64le'], ['pixel_format', 'p210le'],
      ['prompt', 'connect ECONNREFUSED appears on a screen'], ['prompt', 'getaddrinfo ENOTFOUND on a sign'],
      ['prompt', '504 Gateway Time-out on a sign'], ['prompt', 'TimeoutError: The read operation timed out on screen'],
      ['prompt', 'The operation was canceled. Fade to black.'], ['prompt', 'The system cannot find the file specified on the poster'],
      ['prompt', '{"detail":{"code":404,"seed":42}}'], ['prompt', '{"settings":{"status":404}}'],
      ['prompt', '{"detail":480,"message":512,"cause":24}'], ['prompt', '{"response":{"status":200,"frames":500}}'],
      ['prompt', '{"settings":{"response":{"status":500}},"width":404,"seed":500}'],
      ['prompt', '{"cause":{"cause":{"message":"The operation was canceled in a story"}}}'],
      ['prompt', 'Incomplete response to an invitation'], ['prompt', 'Response ended prematurely in the story'],
      ['prompt', 'Fetch failed on the scoreboard'], ['prompt', 'Socket hang up appears on the screen'],
      ['prompt', "Client error '404 Not Found' on a shop sign"], ['prompt', '404, a message on a door'],
      ['prompt', '404 Client Error on a neon sign'], ['prompt', 'Request canceled in a speech bubble'],
      ['prompt', 'Failed to download video (HTTP 404: Not Found) appears on the monitor'],
      ['model', 'Wan2.1 T2V 14B'], ['model_name', 'Stable Video Diffusion XT'], ['checkpoint', 'Wan 2.2 I2V A14B (FP8)'],
      ['prompt', 'Failed to download video (HTTP 404) on a poster'], ['prompt', 'File "clip.mp4" does not exist in this story'],
      ['size', '1920x1080 (16:9)'], ['frame_size', '1080p (Full HD)'], ['resolution', '2K (2048x1080)'],
      ['model', 'flux-dev'], ['model', 'wan2.1'], ['model_name', 'sdxl_base_1.0'], ['checkpoint', 'Wan2.2-T2V-A14B'],
      ['video_codec', 'H.265 (HEVC)'], ['codec', 'AVC (H.264)'], ['aspect_ratio', '9:16 (Portrait)'],
      ['aspect_ratio', '16:9 (Landscape)'], ['aspect_ratio', '1:1 (Square)'], ['aspect_ratio', 'auto'],
      ['prompt', 'File does not exist on a sign'], ['prompt', 'Failed to download video appears on a screen'],
      ['model', 'black-forest-labs/FLUX.1-dev'], ['duration', '00:05'], ['video_codec', 'H.264/AVC'],
    ]) {
      for (const header of [undefined, 'application/octet-stream']) {
        await reset();
        files[1] = { filename, clip: Buffer.from(value), header };
        const result = await save();
        assert.equal(result.outputs.length, 2);
        assert.deepEqual((await read()).slice(0, 2), [clips[0], clips[2]]);
      }
    }
    const saved = await read();
    for (const [filename, text, format] of [
      ['model', '{"message":"Video not found"}'], ['model', 'failed'], ['model', 'not-found'],
      ['model', 'missing'], ['video_codec', 'file_not_found'], ['codec', 'AV1 (Failed)'],
      ['model', 'File does not exist'], ['video_codec', 'Error'], ['resolution', '4K (Error)'],
      ['render', 'flux-dev'], ['render', '4K UHD'], ['model', 'flux-dev', 'video/mp4'],
      ['model', 'Failed to download video (HTTP 404)'], ['model', 'Model not found'], ['model', 'Bad Gateway'],
      ['model', 'Model does not exist'], ['prompt', 'Failed to download video from https://example.invalid/movie'],
      ['model', 'Connection refused'], ['model_name', 'Request canceled'], ['model', 'Connection reset by peer'],
      ['model', 'Request timed out'], ['model', 'connection_refused'], ['model', 'request-cancelled'],
      ['model', 'socket hang up'], ['model', 'Wan 2.1 (14B Error)'], ['model', 'Wan 2.1 (fetch failed)'],
      ['codec_long_name', 'File or directory not found'], ['profile', 'Missing'], ['profile', 'High (error)'],
      ['codec_type', 'camera'], ['codec_tag_string', 'fail'], ['codec_tag_string', 'error'], ['codec_tag', '0xZZZZZZZZ'],
      ['color_space', 'failed'], ['color_range', 'tv failed'], ['color_primaries', 'smpte2084'],
      ['color_transfer', 'not found'], ['codec_tag', '0x000'], ['codec_tag', '0x123456789'],
      ['nb_frames', 'N/A failed'], ['color_space', 'N/A'],
      ['nb_frames', '-1'], ['nb_read_packets', '1.5'], ['duration_ts', '500.5'], ['start_time', '1e999'],
      ['nb_read_frames', '500 failed'], ['duration_ts', '404 Not Found'],
      ['sample_fmt', 'fltp failed'], ['channel_layout', 'stereo error'], ['channel_layout', '404'],
      ['chroma_location', 'missing'], ['field_order', 'failed'], ['time_base', '1/0'], ['id', '0x9 failed'],
      ['pix_fmt', 'gray99le'], ['codec_name', 'ECONNREFUSED'], ['codec_name', 'UND_ERR_SOCKET'],
      ['codec_name', 'terminated'], ['avg_frame_rate', '24/0'], ['r_frame_rate', '24/1 failed'],
      ['sample_aspect_ratio', '1:0'], ['display_aspect_ratio', '16:9 (Error)'],
      ['sample_aspect_ratio', 'N/A (error)'], ['display_aspect_ratio', 'N/A failed'],
      ['avg_frame_rate', 'N/A'], ['sample_aspect_ratio', '0/0'], ['r_frame_rate', '0:1'],
      ['render', 'N/A'], ['aspect_ratio', 'N/A'], ['display_aspect_ratio', '0:2'],
      ['sample_aspect_ratio', 'N/A', 'video/mp4'], ['display_aspect_ratio', 'N/A', 'video/mp4'],
      ['r_frame_rate', '0/0', 'video/mp4'], ['sample_aspect_ratio', '0:1', 'video/mp4'],
      ['render', 'h264'], ['render', '30000/1001'], ['render', '1:1'],
      ['pix_fmt', 'yuv420p', 'video/mp4'], ['codec_name', 'h264', 'video/mp4'],
      ['r_frame_rate', '25/1', 'video/mp4'], ['avg_frame_rate', '30000/1001', 'video/mp4'],
      ['sample_aspect_ratio', '4:3', 'video/mp4'], ['display_aspect_ratio', '16:9', 'video/mp4'],
      ['pixel_format', 'fetch failed'], ['output_format', 'video/error'], ['output_format', 'video/not-found'],
      ['output_format', 'video/fetch-failed'], ['output_format', 'socket_hang_up'], ['pixel_format', 'yuv420p error'],
      ['aspect_ratio', '16/0 landscape'], ['aspect_ratio', '16:9 failed'], ['aspect_ratio', '16/9 (Error)'],
      ['render', '16:9 landscape'], ['render', '16/9'], ['render', 'Wan 2.1 (14B FP16)'],
      ['render', 'video/h264-mp4'], ['render', 'yuv420p'], ['aspect_ratio', '16/9', 'video/mp4'],
      ['model', 'Wan 2.1 (14B FP16)', 'video/mp4'], ['pixel_format', 'yuv420p', 'video/mp4'],
      ['output_format', 'video/h264-mp4', 'video/webm'],
      ['output_format', 'image/error'], ['output_format', 'image/not-found'], ['pixel_format', 'gray16le failed'],
      ['pixel_format', 'gray16'], ['pixel_format', 'gbrp99le'], ['pixel_format', 'gbrp/error'], ['pixel_format', 'ECONNREFUSED'], ['pixel_format', 'missing'],
      ['render', 'gray16le'], ['render', 'gbrp'], ['render', 'image/gif'], ['render', 'image/webp'],
      ['output_format', 'image/gif', 'video/mp4'], ['pixel_format', 'gbrp', 'video/webm'],
      ['aspect_ratio', 'Portrait (invalid)'], ['aspect_ratio', 'Landscape (16:0)'], ['aspect_ratio', 'Square (0:1)'],
      ['render', 'Landscape'], ['aspect_ratio', 'Square', 'video/mp4'], ['aspect_ratio', 'Landscape', 'video/webm'],
      ['render', 'Wan2.1 T2V 14B'], ['render', 'Portrait (9:16)'], ['resolution', '1080p Error'],
      ['model', 'Wan2.1 T2V 14B', 'video/mp4'], ['aspect_ratio', 'Portrait (9:16)', 'video/mp4'],
      ['resolution', '1920x1080 (16:9)', 'video/webm'], ['aspect_ratio', '9:16 (Portrait)', 'video/mp4'],
    ]) {
      files[1] = { filename, clip: Buffer.from(text), format };
      await assert.rejects(save(), { code: 'LOCAL_OUTPUT_INVALID' }, text);
      assert.deepEqual(await read(), saved);
    }
  });
}
